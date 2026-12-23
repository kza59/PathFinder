// --- run & record ---
/**
 * Run & Record: runs a program from the PathFinder panel without starting a debug session,
 * recording every line executed inside the graph's functions, then hands the recording to the
 * panel as an ended session history plus hot counts - so the replay, the variables pane and the
 * variable card all work on it, with no launch config and no stepping.
 *
 * Two recorders, one format:
 *   Python - python/pathfinder_record/record.py, in-process (sys.settrace)
 *   C/C++  - gdb/pathfinder_record.py, gdb driving the program line by line with nobody at the keys
 * Both write the same JSON, so everything from replayFromRecording on is shared.
 */
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { MAX_STEPS } from './sessionHistory';
import { replayFromRecording, splitArgs, type Recording } from './runRecordMap';
import type { RecordEvent, RecordRequest, RecordTarget } from './types';
import { PathFindPanel } from './webview/PathFindPanel';

const PROGRESS_MS = 250;
const STOP_GRACE_MS = 3000;
const MAIN_GUARD = /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/m;
const C_LIKE = /\.(c|h|cc|cpp|cxx|hpp|hh|hxx)$/i;

/** The interpreter the Python extension has selected, else the setting, else python3/python. */
async function pythonCommand(folder: vscode.WorkspaceFolder | undefined): Promise<string> {
  try {
    const picked = await vscode.commands.executeCommand<string | undefined>(
      'python.interpreterPath', folder ? { workspaceFolder: folder.uri.fsPath } : undefined);
    if (typeof picked === 'string' && picked.trim()) {
      return picked.trim();
    }
  } catch {
    // the Python extension is not installed or not ready: fall through
  }
  const setting = vscode.workspace.getConfiguration('python', folder?.uri).get<string>('defaultInterpreterPath');
  if (setting && setting !== 'python') {
    return setting;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/** gdb on PATH (or the C/C++ extension's miDebuggerPath), or undefined. */
function gdbCommand(folder: vscode.WorkspaceFolder | undefined): string | undefined {
  const configured = launchConfigs(folder).map(config => config.miDebuggerPath).find(
    (value): value is string => typeof value === 'string' && /gdb[^/\\]*$/i.test(value));
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  const exe = process.platform === 'win32' ? 'gdb.exe' : 'gdb';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, exe);
    if (dir && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

type LaunchConfig = Record<string, unknown> & { type?: string; request?: string; program?: string; args?: unknown; cwd?: string; preLaunchTask?: string; miDebuggerPath?: string };

function launchConfigs(folder: vscode.WorkspaceFolder | undefined): LaunchConfig[] {
  const configs = vscode.workspace.getConfiguration('launch', folder?.uri).get<LaunchConfig[]>('configurations');
  return Array.isArray(configs) ? configs : [];
}

/** ${workspaceFolder} and friends, enough for launch.json's program/cwd. */
function substitute(text: string, folder: vscode.WorkspaceFolder | undefined): string {
  const root = folder?.uri.fsPath ?? '';
  return text
    .replace(/\$\{workspaceFolder(?::[^}]*)?\}/g, root)
    .replace(/\$\{workspaceRoot\}/g, root)
    .replace(/\$\{workspaceFolderBasename\}/g, path.basename(root))
    .replace(/\$\{env:([^}]+)\}/g, (_, name: string) => process.env[name] ?? '');
}

/** The shell command of a tasks.json task, for a launch config's preLaunchTask. */
function taskCommand(folder: vscode.WorkspaceFolder | undefined, label: string): string | undefined {
  const tasks = vscode.workspace.getConfiguration('tasks', folder?.uri).get<Record<string, unknown>[]>('tasks') ?? [];
  const task = tasks.find(candidate => candidate.label === label);
  if (!task || typeof task.command !== 'string') {
    return undefined;
  }
  const args = Array.isArray(task.args) ? ` ${task.args.map(String).join(' ')}` : '';
  return substitute(`${task.command}${args}`, folder);
}

function isNativeExecutable(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform === 'win32') {
      return file.toLowerCase().endsWith('.exe');
    }
    if (!(stat.mode & 0o111)) {
      return false;
    }
    const fd = fs.openSync(file, 'r');
    try {
      const magic = Buffer.alloc(4);
      fs.readSync(fd, magic, 0, 4, 0);
      return magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) // ELF
        || [0xfeedfacf, 0xcffaedfe].includes(magic.readUInt32BE(0)); // Mach-O 64
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** `make` when a Makefile sits beside the program (or in the folder above it). */
function makeCommand(dir: string): string | undefined {
  for (const candidate of [dir, path.dirname(dir)]) {
    if (['Makefile', 'makefile', 'GNUmakefile'].some(name => fs.existsSync(path.join(candidate, name)))) {
      return candidate === dir ? 'make' : `make -C ${JSON.stringify(candidate)}`;
    }
  }
  return undefined;
}

/**
 * What can be run for this graph: its Python files, and for C/C++ graphs the programs from
 * launch.json's gdb configurations plus any executable beside the graph's sources.
 */
function runnableTargets(panel: PathFindPanel): { targets: RecordTarget[]; target?: string } {
  const graphFiles = [...new Set((panel.currentGraph?.nodes ?? []).map(node => node.file))];
  const targets: RecordTarget[] = [];
  const seen = new Set<string>();
  const add = (target: RecordTarget) => {
    if (!seen.has(target.path)) {
      seen.add(target.path);
      targets.push(target);
    }
  };

  // Python
  const pyFiles = graphFiles.filter(file => file.endsWith('.py'));
  const active = vscode.window.activeTextEditor?.document;
  if (active?.languageId === 'python' && active.uri.scheme === 'file' && !pyFiles.includes(active.uri.fsPath)) {
    pyFiles.unshift(active.uri.fsPath);
  }
  const hasGuard = (file: string) => {
    try {
      return MAIN_GUARD.test(fs.readFileSync(file, 'utf8'));
    } catch {
      return false;
    }
  };
  const pyGuarded = pyFiles.filter(hasGuard);
  for (const file of [...pyGuarded, ...pyFiles.filter(file => !pyGuarded.includes(file))]) {
    add({ path: file, kind: 'python', label: path.basename(file) });
  }

  // C/C++
  const cFiles = graphFiles.filter(file => C_LIKE.test(file));
  if (cFiles.length) {
    const folders = [...new Set(cFiles.map(file => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))))];
    for (const folder of folders) {
      for (const config of launchConfigs(folder)) {
        if (config.type !== 'cppdbg' || config.request !== 'launch' || typeof config.program !== 'string') {
          continue;
        }
        const program = path.resolve(folder?.uri.fsPath ?? '', substitute(config.program, folder));
        const build = (typeof config.preLaunchTask === 'string' ? taskCommand(folder, config.preLaunchTask) : undefined)
          ?? makeCommand(path.dirname(program));
        const args = Array.isArray(config.args) ? config.args.map(arg => /\s/.test(String(arg)) ? JSON.stringify(String(arg)) : String(arg)).join(' ') : '';
        add({
          path: program, kind: 'native', label: path.basename(program),
          ...(build ? { build } : {}), ...(args ? { args } : {}),
        });
      }
    }
    for (const dir of new Set(cFiles.map(file => path.dirname(file)))) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        const file = path.join(dir, name);
        if (isNativeExecutable(file)) {
          const build = makeCommand(dir);
          add({ path: file, kind: 'native', label: name, ...(build ? { build } : {}) });
        }
      }
      // Not built yet, but buildable: offer the conventional output name so one click builds and runs it.
      const make = makeCommand(dir);
      if (make && !targets.some(target => target.kind === 'native' && path.dirname(target.path) === dir)) {
        add({ path: path.join(dir, process.platform === 'win32' ? 'main.exe' : 'main'), kind: 'native', label: 'main (build with make)', build: make });
      }
    }
  }

  const native = targets.filter(target => target.kind === 'native');
  const mainNode = panel.currentGraph?.nodes.find(node => node.label === 'main');
  // C/C++ graph: its program. Python graph: the file with a __main__ guard, the open editor first.
  const target = (mainNode && C_LIKE.test(mainNode.file) ? native[0]?.path : undefined)
    ?? (active && pyGuarded.includes(active.uri.fsPath) ? active.uri.fsPath : undefined)
    ?? pyGuarded[0] ?? native[0]?.path ?? targets[0]?.path;
  return { targets, ...(target ? { target } : {}) };
}

export function registerRunRecord(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('PathFinder: Run & Record');
  let running: {
    child?: cp.ChildProcess; panel: PathFindPanel; stopTimer?: NodeJS.Timeout; stopFile?: string; progressFile?: string;
    stopped?: boolean;
  } | undefined;

  const post = (panel: PathFindPanel, event: RecordEvent) => panel.postRecord(event);

  const setup = async (panel: PathFindPanel) => {
    const { targets, target } = runnableTargets(panel);
    const first = target ?? targets[0]?.path;
    const folder = first ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(first)) : vscode.workspace.workspaceFolders?.[0];
    const gdb = gdbCommand(folder);
    post(panel, { kind: 'setup', targets, ...(target ? { target } : {}), python: await pythonCommand(folder), ...(gdb ? { gdb } : {}) });
  };

  /** Runs a build command, streaming its output; resolves to its exit code (or -1 if it could not start). */
  const build = (panel: PathFindPanel, command: string, cwd: string) => new Promise<number>(resolve => {
    output.appendLine(`$ ${command}`);
    post(panel, { kind: 'building', command });
    post(panel, { kind: 'output', text: `$ ${command}\n`, stream: 'out' });
    const child = cp.spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running = { child, panel };
    const forward = (stream: 'out' | 'err') => (chunk: Buffer) => {
      output.append(chunk.toString());
      post(panel, { kind: 'output', text: chunk.toString(), stream });
    };
    child.stdout?.on('data', forward('out'));
    child.stderr?.on('data', forward('err'));
    child.on('error', () => resolve(-1));
    child.on('close', code => resolve(code ?? -1));
  });

  const start = async (panel: PathFindPanel, file: string, args: string, buildCommand: string | undefined) => {
    if (running) {
      return;
    }
    const native = !file.endsWith('.py');
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    const cwd = folder?.uri.fsPath ?? path.dirname(file);
    running = { panel };

    if (native && buildCommand?.trim()) {
      const code = await build(panel, buildCommand.trim(), path.dirname(file));
      if (running?.stopped) {
        running = undefined;
        post(panel, { kind: 'failed', message: 'Stopped during the build.' });
        return;
      }
      if (code !== 0) {
        running = undefined;
        post(panel, { kind: 'failed', message: code === -1 ? `Could not run "${buildCommand}".` : `The build failed (exit code ${code}). See the output below.` });
        return;
      }
    }
    if (!fs.existsSync(file)) {
      running = undefined;
      post(panel, { kind: 'failed', message: native ? `There is no program at ${file}. Build it first (with -g for debug info).` : `Cannot find ${file}.` });
      return;
    }

    const graphFiles = [...new Set((panel.currentGraph?.nodes ?? []).map(node => node.file))];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathfinder-record-'));
    const out = path.join(dir, 'recording.json');
    let runner: string;
    let child: cp.ChildProcess;
    if (native) {
      const gdb = gdbCommand(folder);
      if (!gdb) {
        running = undefined;
        post(panel, { kind: 'failed', message: process.platform === 'darwin'
          ? 'Run & Record for C/C++ needs gdb, and macOS ships lldb only. Install gdb (brew install gdb) to record C/C++.'
          : 'Run & Record for C/C++ needs gdb. Install it (e.g. sudo apt install gdb) and try again.' });
        return;
      }
      runner = gdb;
      child = cp.spawn(gdb, ['-q', '-nx', '-batch', '-x', context.asAbsolutePath(path.join('gdb', 'pathfinder_record.py')),
        '--args', file, ...splitArgs(args)], {
        cwd,
        env: { ...process.env, PATHFINDER_RECORD_OUT: out, PATHFINDER_RECORD_FILES: graphFiles.join(path.delimiter), PATHFINDER_RECORD_MAX: String(MAX_STEPS) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      runner = await pythonCommand(folder);
      child = cp.spawn(runner, [context.asAbsolutePath(path.join('python', 'pathfinder_record', 'record.py')), out,
        graphFiles.join(path.delimiter), String(MAX_STEPS), file, ...splitArgs(args)], {
        cwd,
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'], // no stdin: a program that calls input() gets EOFError, not a hang
      });
    }
    const wasStopped = running?.stopped;
    running = { child, panel, stopFile: `${out}.stop`, progressFile: `${out}.progress` };
    if (wasStopped) {
      running.stopped = true;
    }
    const startedAt = Date.now();
    output.appendLine(`$ ${path.basename(runner)} ${path.basename(file)} ${args}`.trimEnd());
    post(panel, { kind: 'started', file, runner });

    const send = (text: string, stream: 'out' | 'err') => {
      output.append(text);
      post(panel, { kind: 'output', text, stream });
    };
    if (native) {
      // gdb's own stdout/stderr are diagnostics; the program writes to <out>.stdout/.stderr.
      child.stdout?.on('data', (chunk: Buffer) => output.append(chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => output.append(chunk.toString()));
    } else {
      child.stdout?.on('data', (chunk: Buffer) => send(chunk.toString(), 'out'));
      child.stderr?.on('data', (chunk: Buffer) => send(chunk.toString(), 'err'));
    }
    const offsets = { out: 0, err: 0 };
    const drain = () => {
      if (!native) {
        return;
      }
      for (const stream of ['out', 'err'] as const) {
        try {
          const text = fs.readFileSync(`${out}.std${stream}`);
          if (text.length > offsets[stream]) {
            send(text.subarray(offsets[stream]).toString(), stream);
            offsets[stream] = text.length;
          }
        } catch {
          // not created yet
        }
      }
    };

    const progress = setInterval(() => {
      drain();
      let steps = 0;
      try {
        steps = (JSON.parse(fs.readFileSync(`${out}.progress`, 'utf8')) as { steps: number }).steps;
      } catch {
        // not written yet
      }
      post(panel, { kind: 'progress', steps, elapsed: Date.now() - startedAt });
    }, PROGRESS_MS);

    let failedToStart = false;
    child.on('error', error => {
      failedToStart = true;
      post(panel, { kind: 'failed', message: native
        ? `Could not start ${runner}: ${error.message}.`
        : `Could not start ${runner}: ${error.message}. Pick an interpreter with "Python: Select Interpreter".` });
    });
    child.on('close', () => {
      clearInterval(progress);
      clearTimeout(running?.stopTimer);
      running = undefined;
      drain();
      try {
        if (failedToStart) {
          return;
        }
        let recording: Recording;
        try {
          recording = JSON.parse(fs.readFileSync(out, 'utf8')) as Recording;
        } catch {
          post(panel, { kind: 'failed', message: 'The program ended before the recorder could save anything. See the output below.' });
          return;
        }
        if (native && !recording.codes.length && !recording.error) {
          recording.error = 'No function of this graph was found in the program. Was it built from these sources, with -g?';
        }
        const replay = replayFromRecording(recording, panel.currentGraph, `Run & Record: ${path.basename(file)}`);
        panel.setSessionHistory({ type: 'sessionHistory', state: 'ended', steps: replay.steps, dropped: 0 });
        panel.setHotCounts(replay.counts, replay.returns);
        const runtime = recording.runtime ?? (recording.python ? `Python ${recording.python}` : undefined);
        post(panel, {
          kind: 'done', steps: replay.steps.length, functions: replay.functions, exitCode: recording.exitCode ?? 0,
          elapsed: recording.elapsed, truncated: recording.truncated, valuesDropped: replay.valuesDropped,
          ...(recording.error ? { error: recording.error } : {}), ...(runtime ? { runtime } : {}),
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  };

  const stop = () => {
    if (!running || running.stopTimer) {
      return;
    }
    running.stopped = true;
    const { child, stopFile, progressFile } = running;
    if (!child) {
      return; // between the build and the run: start() sees `stopped` and gives up
    }
    if (stopFile) {
      try {
        fs.writeFileSync(stopFile, ''); // the gdb recorder checks for it between steps
      } catch {
        // the folder is gone: the run has ended anyway
      }
    }
    // SIGINT the program itself: Python raises KeyboardInterrupt and saves; under gdb it stops the
    // program wherever it is (even sleeping), the recorder sees the stop file and saves.
    let pid: number | undefined;
    try {
      pid = (JSON.parse(fs.readFileSync(progressFile ?? '', 'utf8')) as { pid?: number }).pid || undefined;
    } catch {
      // no progress yet
    }
    try {
      if (pid && pid !== child.pid) {
        process.kill(pid, 'SIGINT');
      } else {
        child.kill('SIGINT');
      }
    } catch {
      child.kill('SIGINT');
    }
    running.stopTimer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
  };

  PathFindPanel.recordHandler = (panel, message: RecordRequest) => {
    if (message.type === 'recordSetup') {
      void setup(panel);
    } else if (message.type === 'recordStart') {
      void start(panel, message.file, message.args, message.build);
    } else {
      stop();
    }
  };
  context.subscriptions.push(output, { dispose: () => { stop(); PathFindPanel.recordHandler = undefined; } });
}
// --- end run & record ---
