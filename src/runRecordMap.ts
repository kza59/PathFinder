// --- run & record ---
/**
 * The pure half of Run & Record: turns what python/pathfinder_record/record.py wrote into the same
 * shapes a debug session produces - HistoryStep[] for the replay, and HotCounts + ReturnValues for
 * the heat colouring - so everything downstream (scrubber, variables pane, variable card, timeline,
 * value search) works on a recording unchanged.
 *
 * No `vscode` import: it runs under plain Node in `npm run test:unit`.
 */
import { shortenValue } from './callValues';
import { mapHotCounts, matchFunctionNode, type HotFunction } from './hotPathMap';
import { normalizePath } from './nodeId';
import type { CallArg, GraphData, HistoryStep, HotCounts, ReturnValues, StepValues } from './types';

/** One traced code object, as the recorder lists it. */
export interface RecordedCode {
  file: string;
  qualname: string;
  name: string;
  line: number;     // co_firstlineno
  endLine: number;
  count: number;    // calls
  ret?: string;     // latest return value, formatted without running user code
}

/** [args, locals, localsCount]; a valueless arg is [name]. */
export type RecordedValues = [([string] | [string, string])[], [string, string][], number];

export interface RecordedStep {
  t: number;                       // ms since the program started
  s: [number, number][];           // [code index, line], innermost first (like DAP frames)
  v: Record<string, RecordedValues>; // by code index, innermost distinct few
}

export interface Recording {
  codes: RecordedCode[];
  steps: RecordedStep[];
  truncated: boolean;
  elapsed: number;   // ms
  runtime?: string;  // "Python 3.12.3", "gdb 15.0"
  python?: string;   // older Python recordings: the version alone
  exitCode?: number;
  error?: string;
}

export interface Replay {
  steps: HistoryStep[];
  counts: HotCounts;
  returns: ReturnValues;
  /** Distinct graph functions the run entered. */
  functions: number;
  /** Steps whose values were dropped to stay inside the character budget (the path is kept). */
  valuesDropped: number;
}

/** "a 'b c' d" -> ['a', 'b c', 'd']: enough quoting for a program's arguments. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    out.push(match[1] ?? match[2] ?? match[3]);
  }
  return out;
}

/** The same budget session history keeps for a debug session's per-step values. */
export const MAX_RECORDED_VALUE_CHARS = 4 * 1024 * 1024;
const MAX_LOCAL_ROWS = 5;
const MAX_LOCAL_ROW = 28;

function stepValues([args, locals, count]: RecordedValues): StepValues {
  const arg = ([name, value]: [string] | [string, string]): CallArg => (value === undefined ? { name } : { name, value });
  const rows = locals.slice(0, MAX_LOCAL_ROWS).map(([name, value]) => {
    const row = `${name}=${shortenValue(value, MAX_LOCAL_ROW)}`;
    return row.length > MAX_LOCAL_ROW ? `${row.slice(0, MAX_LOCAL_ROW - 1)}…` : row;
  });
  return {
    args: args.map(arg),
    locals: locals.map(arg),
    ...(rows.length ? { localsRows: rows } : {}),
    localsCount: count,
  };
}

const valueChars = (values: RecordedValues) =>
  values[0].reduce((sum, [name, value]) => sum + name.length + (value?.length ?? 0), 0)
  + values[1].reduce((sum, [name, value]) => sum + name.length + value.length, 0);

/** Maps a recording onto `graph`. Frames outside the graph keep their place as unmatched ids. */
export function replayFromRecording(recording: Recording, graph: GraphData | undefined, session: string): Replay {
  const nodesByFile = new Map<string, GraphData['nodes']>();
  for (const node of graph?.nodes ?? []) {
    const file = normalizePath(node.file);
    nodesByFile.set(file, [...(nodesByFile.get(file) ?? []), node]);
  }
  const nodeOf = recording.codes.map(code => matchFunctionNode(code, nodesByFile.get(normalizePath(code.file)) ?? [])?.id);
  const nodeIds = new Set(graph?.nodes.map(node => node.id));

  let budget = MAX_RECORDED_VALUE_CHARS;
  let valuesDropped = 0;
  // Only lines run INSIDE a graph function are steps: the recorder traces whole files, so a helper
  // in the same file (a loader, the module body) would otherwise fill the replay with frames the
  // graph cannot show.
  const inGraph = recording.steps.filter(step => step.s.length > 0 && nodeOf[step.s[0][0]] !== undefined);
  const steps = inGraph.map((step): HistoryStep => {
    // Outer caller first, like debugPath; an unmatched frame keeps its slot, as resolveDebugPath does.
    // Unmatched frames ABOVE the outermost graph function are dropped: in a recording that is
    // always the module body (and the recorder's own runner), which a debug path would only show
    // as "(outside graph)" at the front of every single step.
    const frames = [...step.s].reverse();
    const firstInGraph = frames.findIndex(([index]) => nodeOf[index] !== undefined);
    const path = frames.slice(Math.max(0, firstInGraph)).map(([index], position) => {
      const id = nodeOf[index];
      if (id) {
        return id;
      }
      let unknown = `pathfinder-unmatched-frame-${position}`;
      while (nodeIds.has(unknown)) {
        unknown = `_${unknown}`;
      }
      return unknown;
    });
    const top = step.s[0];
    const topCode = top ? recording.codes[top[0]] : undefined;
    const values: Record<string, StepValues> = {};
    let cost = 0;
    for (const [index, recorded] of Object.entries(step.v)) {
      const id = nodeOf[Number(index)];
      if (id && path.includes(id)) {
        values[id] = stepValues(recorded);
        cost += valueChars(recorded);
      }
    }
    const keep = Object.keys(values).length > 0 && cost <= budget;
    if (keep) {
      budget -= cost;
    } else if (Object.keys(values).length) {
      valuesDropped++;
    }
    return {
      path,
      reason: 'line',
      time: step.t,
      session,
      ...(top && topCode ? { where: { name: topCode.qualname, file: topCode.file, line: top[1] } } : {}),
      ...(keep ? { values } : {}),
    };
  });

  // Never-called functions are left out: the gdb recorder knows every function up front, the
  // Python one only the ones that ran, and "functions the run entered" must mean the same for both.
  const functions: HotFunction[] = recording.codes.filter(code => code.count > 0).map(code => ({
    file: code.file, qualname: code.qualname, line: code.line, endLine: code.endLine, count: code.count,
    ...(code.ret === undefined ? {} : { ret: code.ret }),
  }));
  const { counts, returns } = mapHotCounts(functions, graph);
  return { steps, counts, returns, functions: Object.keys(counts).length, valuesDropped };
}
// --- end run & record ---
