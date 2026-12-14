// --- variable card ---
import type { HistoryStep } from '../src/types';
import { resolveName } from './watchVariable';

/**
 * The variable card's dynamic half: across the recorded run, when one function's variable first
 * held a value, when that value last changed, and when it was last seen.
 *
 * Scoped to ONE graph node. The history and the timeline follow a name wherever it appears; here the
 * user right-clicked a particular function's variable, and `i` in another function is a different
 * variable. Name matching goes through resolveName, so "*args" behaves as it does in the watch.
 */

/** One step of the run, 0-based like every other step index in the pane. */
export interface UsagePoint {
  index: number;
  value: string;
}

export interface UsageModel {
  /** Replaces everything else: no run recorded, or the function never captured anything. */
  message?: string;
  first?: UsagePoint;
  /** Undefined when the value never changed after its first sighting. */
  lastChange?: UsagePoint;
  last?: UsagePoint;
  /** Recorded steps at which this function's variable held a value. */
  seen: number;
  changes: number;
  total: number;
}

export function usageModel(nodeId: string, name: string, steps: readonly HistoryStep[]): UsageModel {
  const total = steps.length;
  if (!total) {
    return {
      seen: 0, changes: 0, total,
      message: 'No recorded run yet. Debug the program and let the session end to see when it is first and last used.',
    };
  }
  let first: UsagePoint | undefined;
  let last: UsagePoint | undefined;
  let lastChange: UsagePoint | undefined;
  let seen = 0;
  let changes = 0;
  let captured = false;
  steps.forEach((step, index) => {
    const values = step.values?.[nodeId];
    if (!values) {
      return;
    }
    captured = true;
    const resolved = resolveName(values, name);
    if (resolved.value === undefined) {
      return;
    }
    seen++;
    const point = { index, value: resolved.value };
    // A first sighting has nothing to differ from, the same rule the timeline uses; an unrecorded
    // gap in between is no evidence of a change either, so only the previous sighting is compared.
    if (last && last.value !== point.value) {
      changes++;
      lastChange = point;
    }
    first ??= point;
    last = point;
  });
  if (!captured) {
    return { seen, changes, total, message: `This function recorded no variables in the ${total}-step run.` };
  }
  return {
    seen, changes, total,
    ...(first ? { first } : {}),
    ...(lastChange ? { lastChange } : {}),
    ...(last ? { last } : {}),
    ...(first ? {} : { message: `${name} never held a value in the ${total}-step run.` }),
  };
}
// --- end variable card ---
