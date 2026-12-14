/** How far a run climbed and came down, from the altitude of its location fixes — pure.
 * Phone altitude wanders by a metre or two even on flat ground, so a change only counts
 * once it is clear of that: the reading must move at least HYSTERESIS_M from the last
 * anchor, and then the whole move is counted and the anchor follows. Jitter on a flat run
 * therefore adds nothing. Totals only: no per-point elevation is kept.
 */
export type Elevation = {
  /** The altitude the next change is measured from; null at the start and straight after a pause. */
  anchorM: number | null;
  gainM: number;
  lossM: number;
  /** Usable readings so far. Fewer than two measures nothing. */
  samples: number;
};

export const HYSTERESIS_M = 3;
/** A reading the phone itself places further out than this is not used. */
export const MAX_ALTITUDE_ACCURACY_M = 10;
const MIN_ALTITUDE_M = -500;
const MAX_ALTITUDE_M = 9000;
const FEET_PER_METER = 3.28084;

export function emptyElevation(): Elevation {
  return { anchorM: null, gainM: 0, lossM: 0, samples: 0 };
}

/** Takes one fix's altitude. A fix with no altitude, with no vertical accuracy, or with a
 * poor one, changes nothing (the same object comes back). */
export function addAltitude(state: Elevation, altitude: number | null | undefined, accuracy: number | null | undefined): Elevation {
  if (typeof altitude !== 'number' || !Number.isFinite(altitude) || altitude < MIN_ALTITUDE_M || altitude > MAX_ALTITUDE_M) return state;
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy <= 0 || accuracy > MAX_ALTITUDE_ACCURACY_M) return state;
  const samples = state.samples + 1;
  if (state.anchorM == null) return { ...state, anchorM: altitude, samples };
  const change = altitude - state.anchorM;
  if (Math.abs(change) < HYSTERESIS_M) return { ...state, samples };
  return change > 0
    ? { anchorM: altitude, gainM: state.gainM + change, lossM: state.lossM, samples }
    : { anchorM: altitude, gainM: state.gainM, lossM: state.lossM - change, samples };
}

/** Called when the run is paused: whatever height changes before the next reading is not a climb. */
export function breakElevation(state: Elevation): Elevation {
  return state.anchorM == null ? state : { ...state, anchorM: null };
}

/** Whole feet climbed and descended, or null when the run had no usable altitude. Null is
 * "not measured"; zero is a measured flat run. `state` is missing on a run saved by a
 * build from before elevation was recorded. */
export function elevationFeet(state: Elevation | null | undefined): { gainFt: number; lossFt: number } | null {
  if (!state || !(state.samples >= 2) || !Number.isFinite(state.gainM) || !Number.isFinite(state.lossM)) return null;
  return { gainFt: Math.max(0, Math.round(state.gainM * FEET_PER_METER)), lossFt: Math.max(0, Math.round(state.lossM * FEET_PER_METER)) };
}
