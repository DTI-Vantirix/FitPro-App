import assert from 'node:assert/strict';
import { load, test, done, at, near } from './run-test-kit.mjs';

const geo = load('src/run/geo.ts');
const draft = load('src/run/route-draft.ts');
const MILE = 1609.344;

const inside = (region, p) =>
  Math.abs(p.lat - region.latitude) < region.latitudeDelta / 2 && Math.abs(p.lng - region.longitude) < region.longitudeDelta / 2;

await test('summary region: every point of the route and the track is inside, with a margin', () => {
  // The track ends far from where it began: a window around the last point alone would miss the start.
  const track = [];
  for (let i = 0; i <= 200; i += 1) track.push(at(i * 40, Math.sin(i / 20) * 900));
  const route = [at(-300, -1500), at(8200, 1400)];
  const region = draft.summaryRegion(route, track);
  for (const p of [...route, ...track]) assert.ok(inside(region, p), 'a point is outside the region');
  // Margin: the box is wider than the points on each side.
  const lats = [...route, ...track].map((p) => p.lat);
  const lngs = [...route, ...track].map((p) => p.lng);
  const spanLat = Math.max(...lats) - Math.min(...lats);
  const spanLng = Math.max(...lngs) - Math.min(...lngs);
  assert.ok(region.latitudeDelta >= spanLat * 1.2 && region.longitudeDelta >= spanLng * 1.2);
  near(region.latitude, (Math.max(...lats) + Math.min(...lats)) / 2, 1e-9);
  near(region.longitude, (Math.max(...lngs) + Math.min(...lngs)) / 2, 1e-9);
});
await test('summary region: track only, route only, and nothing', () => {
  const track = [at(0, 0), at(500, 500)];
  assert.ok(inside(draft.summaryRegion([], track), track[1]));
  assert.ok(inside(draft.summaryRegion(track, []), track[0]));
  assert.equal(draft.summaryRegion([], []), null);
});
await test('summary region: unusable points are ignored and a dot still gets a real window', () => {
  const region = draft.summaryRegion([], [at(0, 0), { lat: NaN, lng: 0 }, { lat: 999, lng: 0 }, at(0, 0)]);
  near(region.latitude, at(0, 0).lat, 1e-9);
  assert.ok(region.latitudeDelta >= 0.003 && region.longitudeDelta >= 0.003);
  assert.ok(Number.isFinite(region.latitudeDelta) && Number.isFinite(region.longitudeDelta));
  assert.equal(draft.summaryRegion([], [{ lat: NaN, lng: 0 }]), null);
});

await test('mile markers: one for each whole mile, where it was reached', () => {
  // 3.5 miles due north in 100 m steps.
  const track = [];
  for (let m = 0; m <= 3.5 * MILE; m += 100) track.push(at(m, 0));
  track.push(at(3.5 * MILE, 0));
  const marks = geo.mileMarkers(track, 3.5);
  assert.deepEqual(marks.map((m) => m.mile), [1, 2, 3]);
  for (const mark of marks) {
    // `at` is flat-earth, the distances are not: allow 0.2%.
    near(geo.metersBetween(at(0, 0), mark), mark.mile * MILE, mark.mile * MILE * 0.002);
    near(mark.lng, at(0, 0).lng, 1e-9);
  }
});
await test('mile markers: follow the recorded distance when the thinned line is shorter', () => {
  // The stored line cuts corners: it measures 2 miles, the run recorded 4.
  const track = [at(0, 0), at(MILE, 0), at(MILE, MILE)];
  const marks = geo.mileMarkers(track, 4);
  assert.deepEqual(marks.map((m) => m.mile), [1, 2, 3, 4]);
  near(geo.metersBetween(at(0, 0), marks[0]), MILE / 2, 4);
  near(geo.metersBetween(at(0, 0), marks[1]), MILE, 4);
  near(geo.metersBetween(at(MILE, 0), marks[2]), MILE / 2, 4);
  // The last whole mile is the end of the line.
  near(geo.metersBetween(at(MILE, MILE), marks[3]), 0, 2);
});
await test('mile markers: a line longer than the recorded distance is scaled the other way', () => {
  const track = [at(0, 0), at(3 * MILE, 0)];
  const marks = geo.mileMarkers(track, 1.5);
  assert.deepEqual(marks.map((m) => m.mile), [1]);
  near(geo.metersBetween(at(0, 0), marks[0]), 2 * MILE, 8);
});
await test('mile markers: none under a mile, with no line, or with numbers that make no sense', () => {
  const track = [at(0, 0), at(2 * MILE, 0)];
  assert.deepEqual(geo.mileMarkers(track, 0.99), []);
  assert.deepEqual(geo.mileMarkers([], 5), []);
  assert.deepEqual(geo.mileMarkers([at(0, 0)], 5), []);
  assert.deepEqual(geo.mileMarkers([at(0, 0), at(0, 0)], 5), []);
  assert.deepEqual(geo.mileMarkers(track, NaN), []);
  assert.deepEqual(geo.mileMarkers(track, -3), []);
  // Unusable points are skipped, not drawn through.
  const marks = geo.mileMarkers([at(0, 0), { lat: NaN, lng: 0 }, at(2 * MILE, 0)], 2);
  assert.deepEqual(marks.map((m) => m.mile), [1, 2]);
  near(geo.metersBetween(at(0, 0), marks[0]), MILE, 4);
});
await test('mile markers: a whole number of miles keeps its last marker', () => {
  // 0.1 + 0.2 style rounding must not drop mile 3 of a 3.000 mile run.
  const track = [at(0, 0), at(MILE * 1.1, 0), at(MILE * 3, 0)];
  assert.deepEqual(geo.mileMarkers(track, 3).map((m) => m.mile), [1, 2, 3]);
});
done('summary map');
