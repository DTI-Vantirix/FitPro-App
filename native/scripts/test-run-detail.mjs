import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const d = load('src/run/detail.ts');

const row = {
  id: 'run-1', created_by_id: 'u1', created_date: '2026-11-21T09:00:00.000Z',
  route_id: 'route-9', route_name: 'River loop', distance_mi: 5.02, duration_sec: 2710, avg_pace_sec: 540,
  started_at: '2026-11-20T07:00:00.000Z', target_zone_name: 'Zone 2', target_fast_sec: 495, target_slow_sec: 540,
  in_zone_pct: 71, hr_in_zone_pct: 64, avg_hr: 141, max_hr: 163, min_hr: 98, hr_target_min: 125, hr_target_max: 145,
  splits: [{ mile: 1, pace_sec: 541 }, { mile: 2, pace_sec: 536 }, { mile: 0, pace_sec: 500 }, { mile: 3 }, 'junk'],
  points: [{ lat: 42.36, lng: -71.06 }, { lat: 42.37, lng: -71.05, t: 5 }, { lat: 999, lng: 0 }, null],
  elevation_gain_ft: 312, elevation_loss_ft: 298, source: 'fitpro', external_id: 'ext-1', notes: 'not shown',
};

await test('a run from the server becomes what the summary screen shows', () => {
  assert.deepEqual(d.detailFromServerRow(row), {
    externalId: 'ext-1',
    startedAt: '2026-11-20T07:00:00.000Z',
    routeName: 'River loop',
    distanceMi: 5.02,
    durationSec: 2710,
    avgPaceSec: 540,
    splits: [{ mile: 1, pace_sec: 541 }, { mile: 2, pace_sec: 536 }],
    hr: { min: 98, max: 163, avg: 141 },
    paceInZonePct: 71,
    hrInZonePct: 64,
    zone: { name: 'Zone 2', fast_sec: 495, slow_sec: 540, hrMin: 125, hrMax: 145 },
    points: [{ lat: 42.36, lng: -71.06 }, { lat: 42.37, lng: -71.05 }],
    elevationGainFt: 312,
    elevationLossFt: 298,
  });
});
await test('what the server does not have is left empty, never made up', () => {
  // An imported run: distance, time and a date, nothing else.
  const detail = d.detailFromServerRow({ id: 'run-2', distance_mi: '3.1', duration_sec: 1800, created_date: '2026-11-21T09:00:00.000Z', source: 'garmin' });
  assert.deepEqual(detail, {
    externalId: null,
    // No start time: dated by when it was created, as the run list does.
    startedAt: '2026-11-21T09:00:00.000Z',
    routeName: 'Free run',
    distanceMi: 3.1,
    durationSec: 1800,
    // The server's own sum when it stored no pace.
    avgPaceSec: Math.round(1800 / 3.1),
    splits: [],
    hr: null,
    paceInZonePct: null,
    hrInZonePct: null,
    zone: { name: null, fast_sec: null, slow_sec: null, hrMin: null, hrMax: null },
    points: [],
    elevationGainFt: null,
    elevationLossFt: null,
  });
});
await test('heart rate: whatever part of it the server has', () => {
  const detail = d.detailFromServerRow({ ...row, min_hr: null, max_hr: undefined });
  assert.deepEqual(detail.hr, { min: null, max: null, avg: 141 });
  assert.equal(d.detailFromServerRow({ ...row, avg_hr: null, max_hr: null, min_hr: null }).hr, null);
  // Zero is "not known" for a heart rate, a pace target or a date; it is a real value for elevation and a share.
  const zeros = d.detailFromServerRow({ ...row, avg_hr: 0, max_hr: 0, min_hr: 0, target_fast_sec: 0, target_slow_sec: 0, in_zone_pct: 0, elevation_gain_ft: 0, elevation_loss_ft: 0 });
  assert.equal(zeros.hr, null);
  assert.deepEqual([zeros.zone.fast_sec, zeros.zone.slow_sec], [null, null]);
  assert.deepEqual([zeros.paceInZonePct, zeros.elevationGainFt, zeros.elevationLossFt], [0, 0, 0]);
});
await test('elevation that cannot be right is not shown', () => {
  const detail = d.detailFromServerRow({ ...row, elevation_gain_ft: -5, elevation_loss_ft: 'lots' });
  assert.deepEqual([detail.elevationGainFt, detail.elevationLossFt], [null, null]);
});
await test('a row that is not a run gives nothing', () => {
  assert.equal(d.detailFromServerRow({ ...row, distance_mi: 0 }), null);
  assert.equal(d.detailFromServerRow({ ...row, duration_sec: null }), null);
  assert.equal(d.detailFromServerRow({ ...row, id: '' }), null);
  assert.equal(d.detailFromServerRow({}), null);
  assert.equal(d.detailFromServerRow(null), null);
});
await test('a run on the phone shows the same way, old stored runs included', () => {
  const summary = {
    externalId: 'ext-2', startedAt: '2026-12-01T12:00:00.000Z', mode: 'free', routeId: null, routeName: 'Free run',
    distanceMi: 1.234, durationSec: 700, avgPaceSec: 567, splits: [{ mile: 1, pace_sec: 560 }],
    hr: { min: 90, max: 150, avg: 130 }, hrDevice: 'Polar H10', paceInZonePct: 80, hrInZonePct: null,
    zone: { name: 'Zone 2', fast_sec: 495, slow_sec: 540, hrMin: null, hrMax: null },
    points: [{ lat: 42.36, lng: -71.06 }, { lat: 42.37, lng: -71.05 }],
    elevationGainFt: 40, elevationLossFt: 0,
  };
  const detail = d.detailFromSummary(summary);
  assert.deepEqual(detail, {
    externalId: 'ext-2', startedAt: '2026-12-01T12:00:00.000Z', routeName: 'Free run', distanceMi: 1.234, durationSec: 700, avgPaceSec: 567,
    splits: [{ mile: 1, pace_sec: 560 }], hr: { min: 90, max: 150, avg: 130 }, paceInZonePct: 80, hrInZonePct: null,
    zone: { name: 'Zone 2', fast_sec: 495, slow_sec: 540, hrMin: null, hrMax: null },
    points: summary.points, elevationGainFt: 40, elevationLossFt: 0,
  });
  // Stored before elevation was recorded.
  const old = { ...summary };
  delete old.elevationGainFt;
  delete old.elevationLossFt;
  const oldDetail = d.detailFromSummary(old);
  assert.deepEqual([oldDetail.elevationGainFt, oldDetail.elevationLossFt], [null, null]);
});
done('run detail');
