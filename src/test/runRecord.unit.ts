// Unit tests for Run & Record: the mapping, and the real recorder run on small programs.
// Plain Node, no VS Code: part of `npm run test:unit`. The recorder cases need python3 on PATH.
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { replayFromRecording, splitArgs, type Recording } from '../runRecordMap';
import type { GraphData } from '../types';

const RECORDER = path.join(__dirname, '../../python/pathfinder_record/record.py');

function graphOf(file: string, nodes: [string, number, number][]): GraphData {
  return {
    nodes: nodes.map(([label, line, endLine]) => ({ id: `${label}`, label, file, line, endLine })),
    edges: [],
  };
}

/** Runs the real recorder on `source` and returns the recording and what the program printed. */
function record(source: string, args: string[] = []): { recording: Recording; file: string; stdout: string; status: number | null } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathfinder-record-test-'));
  const file = path.join(dir, 'prog.py');
  fs.writeFileSync(file, source);
  const out = path.join(dir, 'out.json');
  const run = cp.spawnSync('python3', [RECORDER, out, file, '5000', file, ...args], { cwd: dir, encoding: 'utf8' });
  const recording = JSON.parse(fs.readFileSync(out, 'utf8')) as Recording;
  return { recording, file, stdout: run.stdout, status: run.status };
}

const python = cp.spawnSync('python3', ['--version']).status === 0;
const GDB_RECORDER = path.join(__dirname, '../../gdb/pathfinder_record.py');
const native = process.platform === 'linux'
  && cp.spawnSync('gdb', ['--version']).status === 0 && cp.spawnSync('gcc', ['--version']).status === 0;

/** Compiles `source` with -g -O0 and records it under gdb, like the extension does. */
function recordNative(source: string, args: string[] = [], compiler = 'gcc', ext = 'c'): { recording: Recording; file: string; stdout: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathfinder-record-native-'));
  const file = path.join(dir, `prog.${ext}`);
  fs.writeFileSync(file, source);
  const exe = path.join(dir, 'prog');
  const built = cp.spawnSync(compiler, ['-g', '-O0', '-o', exe, file], { encoding: 'utf8' });
  assert.strictEqual(built.status, 0, built.stderr);
  const out = path.join(dir, 'out.json');
  cp.spawnSync('gdb', ['-q', '-nx', '-batch', '-x', GDB_RECORDER, '--args', exe, ...args], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, PATHFINDER_RECORD_OUT: out, PATHFINDER_RECORD_FILES: file, PATHFINDER_RECORD_MAX: '5000' },
  });
  const recording = JSON.parse(fs.readFileSync(out, 'utf8')) as Recording;
  return { recording, file, stdout: fs.existsSync(`${out}.stdout`) ? fs.readFileSync(`${out}.stdout`, 'utf8') : '' };
}

const cases: [string, () => void][] = [
  ['args: quotes group, spaces split', () => {
    assert.deepStrictEqual(splitArgs(`a 'b c' "d e" f`), ['a', 'b c', 'd e', 'f']);
    assert.deepStrictEqual(splitArgs('   '), []);
  }],
  ['mapping: only graph lines are steps, the module frame is trimmed, values and heat carry over', () => {
    const recording: Recording = {
      codes: [
        { file: '/p.py', qualname: '<module>', name: '<module>', line: 1, endLine: 20, count: 1 },
        { file: '/p.py', qualname: 'main', name: 'main', line: 1, endLine: 3, count: 1, ret: 'None' },
        { file: '/p.py', qualname: 'helper', name: 'helper', line: 5, endLine: 6, count: 2, ret: '4' },
        { file: '/p.py', qualname: 'work', name: 'work', line: 8, endLine: 10, count: 1, ret: '7' },
      ],
      steps: [
        { t: 0, s: [[0, 19]], v: { 0: [[], [], 0] } },                               // module body only
        { t: 1, s: [[1, 2], [0, 19]], v: { 1: [[], [['x', '1']], 1] } },             // in main
        { t: 2, s: [[2, 6], [1, 2], [0, 19]], v: { 2: [[['n', '2']], [], 0] } },     // in helper: not in the graph
        { t: 3, s: [[3, 9], [1, 3], [0, 19]], v: { 3: [[['a', '3'], ['b']], [['acc', '7']], 1], 1: [[], [['x', '1']], 1] } },
      ],
      truncated: false, elapsed: 4, python: '3.12.3', exitCode: 0,
    };
    const graph = graphOf('/p.py', [['main', 1, 3], ['work', 8, 10]]);
    const replay = replayFromRecording(recording, graph, 'Run');
    assert.deepStrictEqual(replay.steps.map(step => step.path), [['main'], ['main', 'work']]);
    const last = replay.steps[1];
    assert.deepStrictEqual(last.where, { name: 'work', file: '/p.py', line: 9 });
    assert.deepStrictEqual(last.values?.work.args, [{ name: 'a', value: '3' }, { name: 'b' }]); // valueless stays valueless
    assert.deepStrictEqual(last.values?.work.localsRows, ['acc=7']);
    assert.deepStrictEqual(Object.keys(last.values ?? {}).sort(), ['main', 'work']);
    assert.deepStrictEqual(replay.counts, { main: 1, work: 1 });
    assert.deepStrictEqual(replay.returns, { main: 'None', work: '7' });
    assert.strictEqual(replay.functions, 2);
  }],
  ['recorder: records every line of a run, with call counts, returns and the output untouched', () => {
    if (!python) return;
    const { recording, file, stdout, status } = record([
      'def add(a, b):',       // 1
      '    total = a + b',    // 2
      '    return total',     // 3
      '',
      'def main():',          // 5
      '    s = 0',            // 6
      '    for i in range(3):',
      '        s = add(s, i)',
      '    print(s)',         // 9
      '',
      'if __name__ == "__main__":',
      '    main()',
    ].join('\n'));
    assert.strictEqual(status, 0);
    assert.strictEqual(stdout.trim(), '3');
    assert.strictEqual(recording.exitCode, 0);
    const replay = replayFromRecording(recording, graphOf(file, [['add', 1, 3], ['main', 5, 9]]), 'Run');
    assert.deepStrictEqual(replay.counts, { add: 3, main: 1 });
    assert.strictEqual(replay.returns.add, '3');
    // main: 6, 7, then per iteration 8 and 7 (loop), add: 2, 3 per call, then 9 - every line, in order.
    const inAdd = replay.steps.filter(step => step.path.at(-1) === 'add');
    assert.strictEqual(inAdd.length, 6);
    assert.deepStrictEqual(inAdd[0].path, ['main', 'add']);
    assert.deepStrictEqual(inAdd[1].values?.add.locals, [{ name: 'total', value: '0' }]); // 0 + 0
    assert.deepStrictEqual(replay.steps.at(-1)?.values?.main.locals, [{ name: 's', value: '3' }, { name: 'i', value: '2' }]);
  }],
  ['recorder: values never run user code, and an uncaught exception is reported with its exit code', () => {
    if (!python) return;
    const { recording, file } = record([
      'class Loud:',
      '    def __repr__(self):',
      '        raise RuntimeError("repr ran")',
      '',
      'def boom(x):',        // 5
      '    obj = Loud()',
      '    return 1 / x',     // 7
      '',
      'boom(0)',
    ].join('\n'));
    assert.strictEqual(recording.exitCode, 1);
    assert.match(recording.error ?? '', /ZeroDivisionError/);
    const replay = replayFromRecording(recording, graphOf(file, [['boom', 5, 7]]), 'Run');
    const at = replay.steps.at(-1)!;
    assert.deepStrictEqual(at.values?.boom.locals, [{ name: 'obj', value: '<Loud>' }]);
  }],
  ['recorder: sys.exit codes and program arguments pass through', () => {
    if (!python) return;
    const { recording, stdout } = record('import sys\nprint(sys.argv[1:])\nsys.exit(3)\n', ['a b', 'c']);
    assert.strictEqual(recording.exitCode, 3);
    assert.strictEqual(stdout.trim(), "['a b', 'c']");
  }],
  ['C under gdb: the same steps, counts, returns and values as the Python recorder gives', () => {
    if (!native) return;
    const { recording, file, stdout } = recordNative([
      '#include <stdio.h>',      // 1
      'int add(int a, int b) {', // 2
      '    int total = a + b;',  // 3
      '    return total;',       // 4
      '}',                       // 5
      'int main(void) {',        // 6
      '    int s = 0;',          // 7
      '    for (int i = 0; i < 3; i++) {',
      '        s = add(s, i);',  // 9
      '    }',
      '    printf("%d\\n", s);', // 11
      '    return 0;',
      '}',
    ].join('\n'));
    assert.strictEqual(recording.exitCode, 0);
    assert.strictEqual(stdout.trim(), '3'); // the program's output, and nothing of gdb's
    assert.match(recording.runtime ?? '', /^gdb /);
    const replay = replayFromRecording(recording, graphOf(file, [['add', 2, 5], ['main', 6, 13]]), 'Run');
    assert.deepStrictEqual(replay.counts, { add: 3, main: 1 });
    assert.strictEqual(replay.returns.add, '3');
    assert.strictEqual(replay.returns.main, '0'); // main's return is the exit code
    const inAdd = replay.steps.filter(step => step.path.at(-1) === 'add');
    assert.ok(inAdd.length >= 6, `every line of each of the 3 calls: got ${inAdd.length}`);
    assert.deepStrictEqual(inAdd[0].path, ['main', 'add']);
    // On the line that declares it, `total` is not set yet, so it is not shown with a garbage value.
    assert.deepStrictEqual(inAdd[0].values?.add.locals, []);
    assert.deepStrictEqual(inAdd[0].values?.add.args, [{ name: 'a', value: '0' }, { name: 'b', value: '0' }]);
    const last = replay.steps.filter(step => step.path.at(-1) === 'main').at(-1)!;
    assert.deepStrictEqual(last.values?.main.locals, [{ name: 's', value: '3' }]);
  }],
  ['C under gdb: a crash is reported with its signal and the run up to it is kept; arguments pass through', () => {
    if (!native) return;
    const { recording, file, stdout } = recordNative([
      '#include <stdio.h>',
      'int deref(int *p) {',    // 2
      '    return *p;',          // 3
      '}',
      'int main(int argc, char **argv) {', // 5
      '    printf("%s\\n", argv[1]);',
      '    fflush(stdout);',
      '    return deref(0);',
      '}',
    ].join('\n'), ['two words']);
    assert.strictEqual(stdout.trim(), 'two words');
    assert.strictEqual(recording.exitCode, 139);
    assert.match(recording.error ?? '', /SIGSEGV/);
    const replay = replayFromRecording(recording, graphOf(file, [['deref', 2, 4], ['main', 5, 9]]), 'Run');
    assert.deepStrictEqual(replay.steps.at(-1)?.path, ['main', 'deref']);
    assert.deepStrictEqual(replay.steps.at(-1)?.values?.deref.args, [{ name: 'p', value: '0x0' }]);
  }],
  ['C++ under gdb: methods map by their qualified names', () => {
    if (!native || cp.spawnSync('g++', ['--version']).status !== 0) return;
    const { recording, file } = recordNative([
      'struct Counter {',        // 1
      '    int n = 0;',
      '    int bump(int by) {',  // 3
      '        n += by;',
      '        return n;',
      '    }',                   // 6
      '};',
      'int main() {',            // 8
      '    Counter c;',
      '    c.bump(2);',
      '    return c.bump(3) == 5 ? 0 : 1;',
      '}',                       // 12
    ].join('\n'), [], 'g++', 'cpp');
    assert.strictEqual(recording.exitCode, 0);
    const replay = replayFromRecording(recording, graphOf(file, [['Counter::bump', 3, 6], ['main', 8, 12]]), 'Run');
    assert.strictEqual(replay.counts['Counter::bump'], 2);
    assert.strictEqual(replay.returns['Counter::bump'], '5');
  }],
];

let failed = 0;
for (const [name, run] of cases) {
  try {
    run();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL  ${name}`, error);
  }
}
console.log(`\n${cases.length - failed}/${cases.length} run & record tests passed${python ? '' : ' (python3 not found: Python recorder cases skipped)'}${native ? '' : ' (gdb/gcc not found: C/C++ cases skipped)'}`);
process.exitCode = failed ? 1 : 0;
