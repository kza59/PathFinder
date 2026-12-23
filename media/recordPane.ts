// --- run & record ---
import type { RecordEvent, RecordRequest, RecordTarget } from '../src/types';

/**
 * The Run & Record panel on the left of the graph: pick the program, run it without the debugger,
 * watch the recording count up, then jump into the replay.
 *
 * The extension does the running (src/runRecord.ts); this only draws its events. The recording
 * itself arrives separately, as an ordinary ended sessionHistory message, so the scrubber already
 * has it by the time the 'done' event lands here and "Replay" can go straight to step 1.
 */

export type RecordDone = Extract<RecordEvent, { kind: 'done' }>;

const MAX_OUTPUT_CHARS = 20_000;

export function formatElapsed(ms: number): string {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** The one-line headline of a finished run. */
export function doneHeadline(done: RecordDone): string {
  const steps = `${done.steps.toLocaleString('en-US')} ${done.steps === 1 ? 'step' : 'steps'}`;
  const functions = `${done.functions} ${done.functions === 1 ? 'function' : 'functions'}`;
  return `Recorded ${steps} in ${functions}`;
}

/** The smaller line under the headline. */
export function doneMeta(done: RecordDone): string {
  return `Ran ${formatElapsed(done.elapsed)} · exit code ${done.exitCode}${done.runtime ? ` · ${done.runtime}` : ''}`;
}

/** The caveats of a finished run, each one sentence, in the order they matter. */
export function doneNotes(done: RecordDone): string[] {
  const notes: string[] = [];
  if (done.error === 'Stopped.') {
    notes.push('Stopped before the program finished: this is what ran until then.');
  } else if (done.error?.startsWith('Program received signal')) {
    notes.push(`${done.error} The recording runs up to that line.`);
  } else if (done.error?.startsWith('No function of this graph')) {
    notes.push(done.error);
  } else if (done.error) {
    notes.push(`The program raised ${done.error}. The recording runs up to that line.`);
  }
  if (!done.steps) {
    notes.push('No line of the graph\'s functions ran. Is this the right program for this graph?');
  }
  if (done.truncated) {
    notes.push(`Recording stopped at ${done.steps.toLocaleString('en-US')} steps; the program still ran to the end.`);
  }
  if (done.valuesDropped) {
    notes.push(`${done.valuesDropped.toLocaleString('en-US')} later steps kept the path but not the variables, to stay within memory.`);
  }
  return notes;
}

export interface RecordPaneElements {
  file: HTMLSelectElement;
  args: HTMLInputElement;
  build: HTMLInputElement;
  buildRow: HTMLElement;  // the label and input, hidden for Python
  python: HTMLElement;
  start: HTMLButtonElement;
  stop: HTMLButtonElement;
  status: HTMLElement;
  result: HTMLElement;
  output: HTMLElement;
  outputBox: HTMLElement;
}

export interface RecordPaneDeps {
  post(message: RecordRequest): void;
  /** Moves the whole UI to a recorded step (0-based). */
  goToStep(index: number): void;
}

export class RecordPane {
  private running = false;
  private steps = 0;
  private targets: RecordTarget[] = [];
  private python = '';
  private gdb: string | undefined;

  constructor(private readonly el: RecordPaneElements, private readonly deps: RecordPaneDeps) {
    el.start.addEventListener('click', () => this.start());
    el.stop.addEventListener('click', () => deps.post({ type: 'recordStop' }));
    el.file.addEventListener('change', () => this.targetChanged());
    el.args.addEventListener('keydown', event => {
      if ((event as KeyboardEvent).key === 'Enter') {
        this.start();
      }
    });
  }

  private start(): void {
    const file = this.el.file.value;
    if (this.running || !file) {
      return;
    }
    const native = this.target()?.kind === 'native';
    this.deps.post({ type: 'recordStart', file, args: this.el.args.value, ...(native ? { build: this.el.build.value } : {}) });
  }

  private target(): RecordTarget | undefined {
    return this.targets.find(target => target.path === this.el.file.value);
  }

  /** The build field and the runner line follow the picked program's language. */
  private targetChanged(fill = true): void {
    const target = this.target();
    const native = target?.kind === 'native';
    this.el.buildRow.hidden = !native;
    if (fill) {
      this.el.build.value = target?.build ?? '';
      this.el.args.value = target?.args ?? '';
    }
    if (native) {
      this.el.python.textContent = this.gdb ? `C/C++ · recorded with ${this.gdb}` : 'C/C++ · needs gdb, which was not found';
      this.el.python.title = this.gdb ?? '';
      this.el.start.disabled = !this.gdb;
    } else {
      this.el.python.textContent = target ? `Python · ${this.python}` : '';
      this.el.python.title = this.python;
      this.el.start.disabled = !target;
    }
  }

  private setRunning(running: boolean): void {
    this.running = running;
    this.el.start.hidden = running;
    this.el.stop.hidden = !running;
    this.el.file.disabled = running;
    this.el.args.disabled = running;
    this.el.build.disabled = running;
  }

  public receive(event: RecordEvent): void {
    const doc = this.el.result.ownerDocument;
    switch (event.kind) {
      case 'setup': {
        const keep = this.el.file.value;
        this.targets = event.targets;
        this.python = event.python;
        this.gdb = event.gdb;
        this.el.file.replaceChildren(...event.targets.map(target => {
          const option = doc.createElement('option');
          option.value = target.path;
          option.textContent = `${target.label}${target.kind === 'native' ? '  (C/C++)' : ''}`;
          option.title = target.path;
          return option;
        }));
        const paths = event.targets.map(target => target.path);
        const same = paths.includes(keep);
        this.el.file.value = same ? keep : (event.target ?? paths[0] ?? '');
        this.targetChanged(!same);
        this.el.status.textContent = event.targets.length ? ''
          : 'Nothing to run yet: open a graph of Python or C/C++ code first. The program is picked from its files.';
        break;
      }
      case 'building':
        this.setRunning(true);
        this.el.result.hidden = true;
        this.el.result.replaceChildren();
        this.el.output.textContent = '';
        this.el.outputBox.hidden = false;
        this.el.status.textContent = `Building: ${event.command}`;
        break;
      case 'started':
        if (!this.running) {
          this.el.output.textContent = ''; // a build already wrote its own output here
        }
        this.setRunning(true);
        this.steps = 0;
        this.el.result.hidden = true;
        this.el.result.replaceChildren();
        this.el.status.textContent = 'Starting…';
        break;
      case 'progress':
        if (this.running) {
          this.steps = event.steps;
          this.el.status.textContent = `● Recording… ${event.steps.toLocaleString('en-US')} steps · ${formatElapsed(event.elapsed)}`;
        }
        break;
      case 'output': {
        const text = (this.el.output.textContent ?? '') + event.text;
        this.el.output.textContent = text.length > MAX_OUTPUT_CHARS ? `…${text.slice(-MAX_OUTPUT_CHARS)}` : text;
        this.el.outputBox.hidden = false;
        break;
      }
      case 'done':
        this.setRunning(false);
        this.el.status.textContent = '';
        this.drawDone(event, doc);
        break;
      case 'failed':
        this.setRunning(false);
        this.el.status.textContent = event.message;
        break;
    }
  }

  public get isRunning(): boolean {
    return this.running;
  }

  private drawDone(done: RecordDone, doc: Document): void {
    const result = this.el.result;
    result.replaceChildren();
    result.hidden = false;
    const headline = result.appendChild(doc.createElement('p'));
    headline.className = done.error && done.error !== 'Stopped.' ? 'record-headline record-warn' : 'record-headline';
    headline.textContent = doneHeadline(done);
    const meta = result.appendChild(doc.createElement('p'));
    meta.className = 'record-meta';
    meta.textContent = doneMeta(done);
    for (const text of doneNotes(done)) {
      const note = result.appendChild(doc.createElement('p'));
      note.className = 'record-note';
      note.textContent = text;
    }
    if (!done.steps) {
      return;
    }
    const actions = result.appendChild(doc.createElement('div'));
    actions.className = 'record-actions';
    const button = (text: string, index: number, primary = false) => {
      const element = actions.appendChild(doc.createElement('button'));
      element.type = 'button';
      element.className = primary ? 'record-primary' : 'record-secondary';
      element.textContent = text;
      element.addEventListener('click', () => this.deps.goToStep(index));
      return element;
    };
    button('▶ Replay from step 1', 0, true);
    button('Jump to the end', done.steps - 1);
    const tip = result.appendChild(doc.createElement('p'));
    tip.className = 'record-note';
    tip.textContent = 'Then open Variables and right-click a variable to see where it changed and when it was first and last used.';
  }
}
// --- end run & record ---
