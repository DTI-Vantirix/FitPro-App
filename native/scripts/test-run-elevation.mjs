import assert from 'node:assert/strict';
import { load, test, done, at, near } from './run-test-kit.mjs';

const el = load('src/run/elevation.ts');
const e = load('src/run/engine.ts');
const p = load('src/run/payload.ts');
const z = load('src/run/zones.ts');

const FT = 3.28084;
const feed = (altitudes, accuracy = 4, from = el.emptyElevation()) => altitudes.reduce((state, a) => el.addAltitude(state, a, accuracy), from);

await test('a steady climb and descent: gain and loss in whole feet', () => {
  const up = [];
  for (let m = 100; m <= 160; m += 1) up.push(m);
  const down = [];
  for (let m = 159; m >= 130; m -= 1) down.push(m);
  const feet = el.elevationFeet(feed([...up, ...down]));
  near(feet.gainFt, 60 * FT, 3.5 * FT);
  near(feet.lossFt, 30 * FT, 3.5 * FT);
  assert.ok(Number.isInteger(feet.gainFt) && Number.isInteger(feet.lossFt));
});
await test('GPS jitter on a flat run adds nothing', () => {
  // Deterministic noise of up to +/-2.5 m around 50 m for ten minutes.
  let seed = 11;
  const noise = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648 - 0.5) * 5; };
  const flat = [50];
  for (let s = 0; s < 600; s += 1) flat.push(50 + noise());
  assert.deepEqual(el.elevationFeet(feed(flat)), { gainFt: 0, lossFt: 0 });
});
await test('a climb only counts once it clears about 3 m, and is then counted in full', () => {
  assert.deepEqual(el.elevationFeet(feed([10, 11, 12, 12.9])), { gainFt: 0, lossFt: 0 });
  assert.deepEqual(el.elevationFeet(feed([10, 11, 12, 13.2])), { gainFt: Math.round(3.2 * FT), lossFt: 0 });
  // Rolling ground: up 4, down 4, up 4.
  assert.deepEqual(el.elevationFeet(feed([10, 14, 10, 14])), { gainFt: Math.round(8 * FT), lossFt: Math.round(4 * FT) });
});
await test('fixes with no altitude or poor vertical accuracy are ignored', () => {
  let state = feed([100, 101]);
  const before = state;
  for (const [altitude, accuracy] of [[null, 4], [undefined, 4], [NaN, 4], [500, 40], [500, null], [500, undefined], [500, -1], [500, 0], [500, NaN], [99999, 4], [-2000, 4]]) {
    state = el.addAltitude(state, altitude, accuracy);
  }
  assert.equal(state, before, 'an ignored fix leaves the state untouched');
  assert.deepEqual(el.elevationFeet(state), { gainFt: 0, lossFt: 0 });
});
await test('no usable altitude at all: no elevation, never zero', () => {
  assert.equal(el.elevationFeet(el.emptyElevation()), null);
  assert.equal(el.elevationFeet(feed([120, 130, 140], 60)), null);
  assert.equal(el.elevationFeet(feed([null, null])), null);
  // One reading alone measures nothing.
  assert.equal(el.elevationFeet(feed([120])), null);
  // State saved by a build from before elevation was recorded.
  assert.equal(el.elevationFeet(undefined), null);
  assert.equal(el.elevationFeet(null), null);
});
await test('a pause is not a climb: the next reading after it starts afresh', () => {
  let state = feed([100, 110]);
  state = el.breakElevation(state);
  // Paused at 110 m, resumed at 150 m (a lift, a drive): nothing is added for the gap.
  state = feed([150, 155], 4, state);
  assert.deepEqual(el.elevationFeet(state), { gainFt: Math.round(15 * FT), lossFt: 0 });
});

// ---- through the engine, the checkpoint and the upload ----

const T0 = Date.parse('2026-12-01T12:00:00Z');
const zone2 = { ...z.zoneTemplate(600)[1], id: 'zone-2' };
const config = { externalId: 'run-elev', mode: 'free', zone: zone2, hrMax: 190, route: null, ownerId: 'user-1' };
/** One fix and one tick a second, 3 m/s north, with the altitude `alt(second)` gives. */
function go(state, fromSec, seconds, alt, accuracy = 4) {
  for (let s = fromSec + 1; s <= fromSec + seconds; s += 1) {
    const t = T0 + s * 1000;
    const altitude = alt(s);
    state = e.onFix(state, { ...at(s * 3, 0), t, accuracy: 5, ...(altitude === undefined ? {} : { altitude, altitudeAccuracy: accuracy }) }).state;
    state = e.onClock(state, t).state;
  }
  return state;
}

await test('a run records its climb, and the summary and upload carry it', () => {
  // 200 s climbing 0.2 m/s, then 100 s coming down at the same rate.
  let state = go(e.startRun(config, T0), 0, 200, (s) => 50 + s * 0.2);
  state = go(state, 200, 100, (s) => 90 - (s - 200) * 0.2);
  const summary = p.summarize(e.finishRun(state, T0 + 300000));
  near(summary.elevationGainFt, 40 * FT, 3.5 * FT);
  near(summary.elevationLossFt, 20 * FT, 3.5 * FT);
  const payload = p.buildRunPayload(summary);
  assert.equal(payload.elevation_gain_ft, summary.elevationGainFt);
  assert.equal(payload.elevation_loss_ft, summary.elevationLossFt);
  assert.ok(Number.isInteger(payload.elevation_gain_ft) && Number.isInteger(payload.elevation_loss_ft));
  // Points stay latitude and longitude only.
  assert.deepEqual(Object.keys(payload.points[0]), ['lat', 'lng']);
  assert.deepEqual(Object.keys(summary.points[0]), ['lat', 'lng']);
});
await test('a run with no altitude has no elevation, and none is sent', () => {
  const state = go(e.startRun(config, T0), 0, 200, () => undefined);
  const summary = p.summarize(e.finishRun(state, T0 + 200000));
  assert.equal(summary.elevationGainFt, null);
  assert.equal(summary.elevationLossFt, null);
  const payload = p.buildRunPayload(summary);
  assert.ok(!('elevation_gain_ft' in payload) && !('elevation_loss_ft' in payload));
  // Poor vertical accuracy throughout is the same as none.
  const poor = p.summarize(e.finishRun(go(e.startRun(config, T0), 0, 200, (s) => 50 + s, 80), T0 + 200000));
  assert.equal(poor.elevationGainFt, null);
});
await test('a flat run with good altitude is a measured zero, and zero is sent', () => {
  const state = go(e.startRun(config, T0), 0, 200, (s) => 50 + (s % 2 ? 0.8 : -0.8));
  const summary = p.summarize(e.finishRun(state, T0 + 200000));
  assert.deepEqual([summary.elevationGainFt, summary.elevationLossFt], [0, 0]);
  const payload = p.buildRunPayload(summary);
  assert.deepEqual([payload.elevation_gain_ft, payload.elevation_loss_ft], [0, 0]);
});
await test('altitude counts while standing still, but not while paused', () => {
  // The same spot each second (the tracker adds no distance), altitude rising: a lift, or a noisy barometer settling.
  let state = e.startRun(config, T0);
  for (let s = 1; s <= 20; s += 1) state = e.onFix(state, { ...at(0, 0), t: T0 + s * 1000, accuracy: 5, altitude: 10 + s, altitudeAccuracy: 3 }).state;
  assert.equal(state.track.meters, 0);
  near(el.elevationFeet(state.elevation).gainFt, 20 * FT, 3.5 * FT);
  const paused = e.pauseRun(state, T0 + 21000);
  let after = paused;
  for (let s = 22; s <= 40; s += 1) after = e.onFix(after, { ...at(0, 0), t: T0 + s * 1000, accuracy: 5, altitude: 200, altitudeAccuracy: 3 }).state;
  assert.equal(after, paused);
  // Resumed 170 m higher: the gap is not a climb, what follows is.
  after = e.resumeRun(after, T0 + 41000);
  for (let s = 42; s <= 52; s += 1) after = e.onFix(after, { ...at(0, 0), t: T0 + s * 1000, accuracy: 5, altitude: 200 + (s - 42), altitudeAccuracy: 3 }).state;
  near(el.elevationFeet(after.elevation).gainFt, 30 * FT, 7 * FT);
});
await test('the checkpoint keeps the climb: a run brought back after the app closed carries on', () => {
  let state = go(e.startRun(config, T0), 0, 100, (s) => 50 + s * 0.3);
  // What recovery does: the state is read back from disk and paused where it stopped.
  let back = e.pauseRun(JSON.parse(JSON.stringify(state)), state.lastClock);
  back = e.resumeRun(back, T0 + 500000);
  for (let s = 501; s <= 600; s += 1) {
    const t = T0 + s * 1000;
    back = e.onFix(back, { ...at(s * 3, 0), t, accuracy: 5, altitude: 80 + (s - 500) * 0.3, altitudeAccuracy: 4 }).state;
    back = e.onClock(back, t).state;
  }
  const summary = p.summarize(e.finishRun(back, T0 + 600000));
  near(summary.elevationGainFt, 60 * FT, 7 * FT);
});
await test('a checkpoint saved before elevation existed still loads, runs and finishes', () => {
  let state = go(e.startRun(config, T0), 0, 60, () => undefined);
  const old = JSON.parse(JSON.stringify(state));
  delete old.elevation;
  // Finished as it is: no elevation, and nothing breaks.
  const plain = p.summarize(e.finishRun(e.pauseRun(old, old.lastClock), T0 + 61000));
  assert.equal(plain.elevationGainFt, null);
  assert.ok(!('elevation_gain_ft' in p.buildRunPayload(plain)));
  // Resumed on the new build: elevation is counted from here on.
  let back = e.resumeRun(e.pauseRun(JSON.parse(JSON.stringify(old)), old.lastClock), T0 + 100000);
  for (let s = 101; s <= 160; s += 1) {
    const t = T0 + s * 1000;
    back = e.onFix(back, { ...at(s * 3, 0), t, accuracy: 5, altitude: 20 + (s - 100) * 0.5, altitudeAccuracy: 4 }).state;
    back = e.onClock(back, t).state;
  }
  near(p.summarize(e.finishRun(back, T0 + 160000)).elevationGainFt, 30 * FT, 3.5 * FT);
});
await test('a stored run from before elevation existed still builds its upload', () => {
  const state = go(e.startRun(config, T0), 0, 200, () => undefined);
  const summary = p.summarize(e.finishRun(state, T0 + 200000));
  const old = JSON.parse(JSON.stringify(summary));
  delete old.elevationGainFt;
  delete old.elevationLossFt;
  const payload = p.buildRunPayload(old);
  assert.ok(payload && !('elevation_gain_ft' in payload) && !('elevation_loss_ft' in payload));
});
await test('elevation that is out of range is not sent', () => {
  const state = go(e.startRun(config, T0), 0, 200, () => undefined);
  const summary = p.summarize(e.finishRun(state, T0 + 200000));
  const payload = p.buildRunPayload({ ...summary, elevationGainFt: 100001, elevationLossFt: -4 });
  assert.ok(!('elevation_gain_ft' in payload) && !('elevation_loss_ft' in payload));
  const part = p.buildRunPayload({ ...summary, elevationGainFt: 120.4, elevationLossFt: null });
  assert.equal(part.elevation_gain_ft, 120);
  assert.ok(!('elevation_loss_ft' in part));
});
done('elevation');
