/** One run as the summary screen shows it, whether it is read from the phone or from the
 * server — pure. The server holds runs from other places too (the website, imports), so
 * anything here may be missing: a missing value stays null and the screen says so. Nothing
 * is filled in with a guess or a zero.
 */
import { validLatLng, type LatLng } from './geo';
import type { RunSummary } from './payload';
import type { Split } from './tracker';

export type RunDetail = {
  /** The id the phone gave the run, when it recorded it. */
  externalId: string | null;
  startedAt: string | null;
  routeName: string;
  distanceMi: number;
  durationSec: number;
  avgPaceSec: number | null;
  splits: Split[];
  hr: { min: number | null; max: number | null; avg: number | null } | null;
  paceInZonePct: number | null;
  hrInZonePct: number | null;
  zone: { name: string | null; fast_sec: number | null; slow_sec: number | null; hrMin: number | null; hrMax: number | null };
  points: LatLng[];
  elevationGainFt: number | null;
  elevationLossFt: number | null;
};

const record = (value: unknown): Record<string, unknown> =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
/** A number that only means something above zero (a heart rate, a pace). */
const positive = (value: unknown): number | null => {
  const n = num(value);
  return n != null && n > 0 ? n : null;
};
/** A number where zero is a real answer (a share of the run, a climb). */
const zeroUp = (value: unknown, max: number): number | null => {
  const n = num(value);
  return n != null && n >= 0 && n <= max ? n : null;
};

export function detailFromSummary(summary: RunSummary): RunDetail {
  return {
    externalId: summary.externalId,
    startedAt: summary.startedAt,
    routeName: summary.routeName,
    distanceMi: summary.distanceMi,
    durationSec: summary.durationSec,
    avgPaceSec: summary.avgPaceSec,
    splits: summary.splits,
    hr: summary.hr,
    paceInZonePct: summary.paceInZonePct,
    hrInZonePct: summary.hrInZonePct,
    zone: { name: summary.zone.name || null, fast_sec: summary.zone.fast_sec, slow_sec: summary.zone.slow_sec, hrMin: summary.zone.hrMin, hrMax: summary.zone.hrMax },
    points: summary.points,
    elevationGainFt: summary.elevationGainFt ?? null,
    elevationLossFt: summary.elevationLossFt ?? null,
  };
}

/** A run record as the server returns it (field names as in docs/native-contract.md), or null when it is not a run
 * that can be shown: no id, or no distance or time. */
export function detailFromServerRow(value: unknown): RunDetail | null {
  const row = record(value);
  const distanceMi = num(row.distance_mi);
  const durationSec = num(row.duration_sec);
  if (!str(row.id) || distanceMi == null || durationSec == null || distanceMi <= 0 || durationSec <= 0) return null;
  // A run saved without a start time is dated by when it was created, as the run list does.
  const startedAt = [str(row.started_at), str(row.created_date)].find((when) => when && Number.isFinite(Date.parse(when))) ?? null;
  const hr = { min: positive(row.min_hr), max: positive(row.max_hr), avg: positive(row.avg_hr) };
  const splits = (Array.isArray(row.splits) ? row.splits : []).flatMap((item): Split[] => {
    const mile = positive(record(item).mile);
    const pace = positive(record(item).pace_sec);
    return mile != null && pace != null ? [{ mile: Math.round(mile), pace_sec: Math.round(pace) }] : [];
  });
  const points = (Array.isArray(row.points) ? row.points : []).flatMap((p): LatLng[] => {
    const lat = num(record(p).lat);
    const lng = num(record(p).lng);
    return lat != null && lng != null && validLatLng({ lat, lng }) ? [{ lat, lng }] : [];
  });
  return {
    externalId: str(row.external_id),
    startedAt,
    routeName: str(row.route_name) ?? 'Free run',
    distanceMi,
    durationSec,
    avgPaceSec: positive(row.avg_pace_sec) ?? Math.round(durationSec / distanceMi),
    splits,
    hr: hr.min == null && hr.max == null && hr.avg == null ? null : hr,
    paceInZonePct: zeroUp(row.in_zone_pct, 100),
    hrInZonePct: zeroUp(row.hr_in_zone_pct, 100),
    zone: {
      name: str(row.target_zone_name),
      fast_sec: positive(row.target_fast_sec),
      slow_sec: positive(row.target_slow_sec),
      hrMin: positive(row.hr_target_min),
      hrMax: positive(row.hr_target_max),
    },
    points,
    elevationGainFt: zeroUp(row.elevation_gain_ft, 100000),
    elevationLossFt: zeroUp(row.elevation_loss_ft, 100000),
  };
}
