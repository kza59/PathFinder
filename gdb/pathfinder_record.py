"""PathFinder Run & Record for C/C++: the gdb counterpart of python/pathfinder_record/record.py.

    gdb -q -nx -batch -x pathfinder_record.py --args ./program [args...]

with the environment carrying the rest:
    PATHFINDER_RECORD_OUT    where to write the recording (JSON); a progress file sits beside it
    PATHFINDER_RECORD_FILES  os.pathsep-separated absolute source paths: only functions defined in
                             these files are recorded (the graph's files)
    PATHFINDER_RECORD_MAX    the step cap

There is no debug session and nobody at the keyboard: gdb runs the program, stops on entry to each
traced function, then steps it line by line, and at every line records the traced part of the call
stack and the arguments and locals of its innermost frames - one step per line, exactly what the
Python recorder writes - so the extension replays both through the same code. Calls into code that
is not traced are stepped over (no debug info) or finished (other workspace files), so they cost
one gdb round trip each rather than one per line.

The program needs debug info (-g); -O0 gives the most faithful lines and values. Its stdout and
stderr are gdb's, i.e. the extension's pipes. Stop: the extension creates <out>.stop and sends
SIGINT to the program; the recording made so far is still written. Everything is wrapped so a
failure in the recorder ends the recording with an error rather than hanging.
"""

import json
import os
import re
import shutil
import time

import gdb

MAX_FRAMES = 100
VALUE_FRAMES = 6
MAX_ARGS = 8
MAX_LOCALS = 12
MAX_VALUE = 80
PROGRESS_INTERVAL = 0.25
_SYSTEM_DIRS = ('/usr/', '/lib/', '/lib32/', '/lib64/', '/libx32/', '/System/')
_FILE_RE = re.compile(r'^File (.+):$')
_FUNCTION_RE = re.compile(r'^(\d+):\s+(.+?);?$')
_POINTER_RE = re.compile(r"^0x[0-9a-fA-F]+ (<.+>|\".*\"|'.*')$", re.S)


def _function_name(signature):
    """'void Dog::speak() const' -> 'Dog::speak'; 'static char *name(int)' -> 'name'."""
    head = signature.split('(', 1)[0].strip()
    return head.split()[-1].lstrip('*&') if head else signature


def clip(text):
    text = ' '.join(text.split())
    return text if len(text) <= MAX_VALUE else text[:MAX_VALUE - 1] + '…'


def fmt_value(value):
    """One value as the card shows it: floats like Python prints them, pointers by what they point at."""
    try:
        kind = value.type.strip_typedefs().code
        if kind == gdb.TYPE_CODE_FLT:
            return clip(repr(float(value)))
        text = str(value)
    except Exception:
        return None
    # `0x55d1e3a4 <carts>` -> `<carts>`, `0x55d1e3a4 "text"` -> `"text"`: the address changes every
    # run and says nothing; what it points at does. A bare pointer keeps its address.
    pointed = _POINTER_RE.match(text)
    return clip(pointed.group(1) if pointed else text)


def norm(path):
    return os.path.normcase(os.path.abspath(path))


class Recorder:
    def __init__(self, out, files, max_steps):
        self.out = out
        self.files = {norm(path) for path in files}
        self.max_steps = max_steps
        self.started = time.perf_counter()
        self.codes = []        # index -> {"file", "qualname", "name", "line", "endLine", "count", "ret"?}
        self.by_key = {}       # (file, line) -> index
        self.by_name = {}      # (file, function name as gdb reports it) -> index
        self.entries = {}      # after-prologue entry pc -> index: one landing per call
        self.steps = []
        self.truncated = False
        self.exit_code = None
        self.signal = None
        self.last_progress = 0.0
        self.breakpoints = []
        self.paths = {}

    # --- finding the traced functions ---

    def resolve(self, name, line):
        if name not in self.paths:
            try:
                sals = gdb.decode_line('%s:%d' % (name, line))[1] or []
                path = sals[0].symtab.fullname() if sals and sals[0].symtab else None
            except gdb.error:
                path = None
            self.paths[name] = norm(path) if path and norm(path) in self.files else None
        return self.paths[name]

    def scan(self, event=None):
        objfile = getattr(event, 'new_objfile', None)
        name = getattr(objfile, 'filename', None) or ''
        if objfile is not None and (name.startswith(_SYSTEM_DIRS) or not os.path.isabs(name)):
            return
        try:
            listing = gdb.execute('info functions -q -n', to_string=True)
        except gdb.error:
            return
        current, skip = None, False
        for raw in listing.splitlines():
            line = raw.rstrip()
            header = _FILE_RE.match(line)
            if header:
                current, skip = header.group(1), self.paths.get(header.group(1), '') is None
                continue
            match = _FUNCTION_RE.match(line.strip())
            if skip or not current or not match:
                continue
            number, signature = int(match.group(1)), match.group(2)
            path = self.resolve(current, number)
            if not path:
                skip = True
                continue
            if (path, number) in self.by_key:
                continue
            qualname = _function_name(signature)
            try:
                try:
                    bp = gdb.Breakpoint(source=path, function=qualname, internal=True)
                except gdb.error:
                    bp = gdb.Breakpoint(source=path, line=number, internal=True)
            except gdb.error:
                continue
            bp.silent = True
            index = len(self.codes)
            self.breakpoints.append((bp, index))
            self.by_key[(path, number)] = index
            self.codes.append({'file': path, 'qualname': qualname, 'name': qualname.split('::')[-1],
                               'line': number, 'endLine': number, 'count': 0})
        self.refresh_entries()

    def refresh_entries(self):
        """Entry addresses from the breakpoints' locations. Read again once the program is loaded:
        a position-independent executable's addresses before `run` are not the ones it runs at."""
        self.entries = {}
        for bp, index in self.breakpoints:
            for location in getattr(bp, 'locations', None) or []:
                if location.address is not None:
                    address = int(location.address)
                    self.entries[address] = index
                    self.codes[index]['endLine'] = max(self.codes[index]['endLine'], self.end_line(address))

    @staticmethod
    def end_line(pc):
        try:
            block = gdb.block_for_pc(pc)
            while block is not None and block.function is None:
                block = block.superblock
            if block is None:
                return 0
            return gdb.find_pc_line(block.end - 1).line or 0
        except Exception:
            return 0

    # --- reading frames ---

    def index_of(self, frame):
        """The traced function a frame is in, or -1."""
        try:
            sal = frame.find_sal()
            if sal.symtab is None:
                return -1
            path = norm(sal.symtab.fullname())
            if path not in self.files:
                return -1
            function = frame.function()
            if function is None:
                return -1
            key = (path, function.name)
            if key not in self.by_name:
                found = self.by_key.get((path, function.line), -1)
                if found < 0:  # matched by name when gdb's symbol line differs from the listing's
                    found = next((i for i, code in enumerate(self.codes)
                                  if code['file'] == path and code['qualname'] == function.name), -1)
                self.by_name[key] = found
            return self.by_name[key]
        except (gdb.error, RuntimeError):
            return -1

    def traced_frames(self):
        out = []
        frame = gdb.newest_frame()
        depth = 0
        while frame is not None and depth < 1000:
            index = self.index_of(frame)
            if index >= 0:
                out.append((frame, index))
                if len(out) >= MAX_FRAMES:
                    break
            frame = frame.older()
            depth += 1
        return out

    @staticmethod
    def read(frame, symbol):
        try:
            return fmt_value(symbol.value(frame))
        except Exception:
            return None

    def variables(self, frame, innermost):
        line = frame.find_sal().line
        args, seen = [], set()
        scopes = []  # one list per block, innermost first; shown outermost first, as the source reads
        try:
            block = frame.block()
        except RuntimeError:
            return [[], [], 0]
        while block is not None:
            local_vars = []
            scopes.append(local_vars)
            for symbol in block:
                if symbol.name in seen or not (symbol.is_argument or symbol.is_variable):
                    continue
                if symbol.addr_class == gdb.SYMBOL_LOC_STATIC and not symbol.is_argument:
                    continue  # function-level statics behave like globals; skip them like Python's
                seen.add(symbol.name)
                if symbol.is_argument:
                    value = self.read(frame, symbol)
                    args.append([symbol.name, value] if value is not None else [symbol.name])
                # Declared by now. In the innermost frame the line has not run yet, so a variable
                # declared ON it is not initialised; an outer frame is part-way through its line.
                elif symbol.line < line or (symbol.line == line and not innermost):
                    value = self.read(frame, symbol)
                    if value is not None:
                        local_vars.append([symbol.name, value])
            if block.function is not None:
                break
            block = block.superblock
        ordered = [entry for scope in reversed(scopes) for entry in scope]
        return [args[:MAX_ARGS], ordered[:MAX_LOCALS], len(ordered)]

    def record(self, frames):
        if len(self.steps) >= self.max_steps:
            self.truncated = True
            return
        stack, values = [], {}
        for frame, index in frames:
            stack.append([index, frame.find_sal().line])
            if len(values) < VALUE_FRAMES and str(index) not in values:
                values[str(index)] = self.variables(frame, frame == frames[0][0])
        self.steps.append({'t': round((time.perf_counter() - self.started) * 1000, 2), 's': stack, 'v': values})

    # --- running ---

    def alive(self):
        inferior = gdb.selected_inferior()
        return inferior is not None and inferior.pid != 0

    def progress(self, force=False):
        now = time.perf_counter()
        if not force and now - self.last_progress < PROGRESS_INTERVAL:
            return
        self.last_progress = now
        pid = gdb.selected_inferior().pid if self.alive() else 0
        self.write(self.out + '.progress', {'steps': len(self.steps), 'truncated': self.truncated, 'pid': pid})

    @staticmethod
    def write(path, data):
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as handle:
            json.dump(data, handle)
        os.replace(tmp, path)

    def stop_requested(self):
        return os.path.exists(self.out + '.stop')

    def on_exit(self, event):
        if hasattr(event, 'exit_code'):
            self.exit_code = event.exit_code

    def on_stop(self, event):
        if isinstance(event, gdb.SignalEvent) and event.stop_signal not in ('SIGTRAP',):
            self.signal = event.stop_signal

    def count_entry(self, frames):
        """A stop exactly at a traced function's entry is one call: count it, catch its return value."""
        if not frames:
            return
        frame, index = frames[0]
        if frame != gdb.newest_frame():
            return
        try:
            pc = int(frame.pc())
        except gdb.error:
            return
        if self.entries.get(pc) != index:
            return
        self.codes[index]['count'] += 1
        try:
            ReturnCatcher(frame, self, index)
        except (ValueError, gdb.error, RuntimeError):
            pass  # main's caller has no symbols on some systems; the count still stands

    def run(self):
        gdb.events.new_objfile.connect(self.scan)
        gdb.events.exited.connect(self.on_exit)
        gdb.events.stop.connect(self.on_stop)
        self.scan()
        error = None
        # The program's stdout and stderr go to their own files (the extension streams them), so
        # nothing gdb prints about stops can ever be mixed into the program's output.
        quote = lambda path: "'" + path.replace("'", "'\\''") + "'"
        args = gdb.parameter('args') or ''
        # A C program's stdout to a file is block-buffered: nothing would appear until it exits.
        # stdbuf makes it line-buffered, so output streams like a Python program's does.
        stdbuf = shutil.which('stdbuf')
        if stdbuf:
            try:
                gdb.execute('set exec-wrapper %s -oL -eL' % stdbuf, to_string=True)
            except gdb.error:
                pass
        gdb.execute('run %s < %s > %s 2> %s' % (args, os.devnull, quote(self.out + '.stdout'), quote(self.out + '.stderr')),
                    to_string=True)
        self.refresh_entries()
        skip_record = False
        while self.alive():
            self.progress()
            if self.stop_requested():
                error = 'Stopped.'
                break
            if self.signal and self.signal != 'SIGINT':
                description = {'SIGSEGV': 'Segmentation fault', 'SIGABRT': 'Aborted', 'SIGFPE': 'Arithmetic exception',
                               'SIGBUS': 'Bus error', 'SIGILL': 'Illegal instruction'}.get(self.signal, '')
                error = 'Program received signal %s%s.' % (self.signal, ', ' + description if description else '')
                break
            self.signal = None
            frames = self.traced_frames()
            if frames and frames[0][0] == gdb.newest_frame():
                self.count_entry(frames)
                if not skip_record:
                    self.record(frames)
                skip_record = False
                if self.truncated:
                    # Over the cap: stop stepping; the program runs to the end at full speed.
                    for bp, _ in self.breakpoints:
                        bp.enabled = False
                    gdb.execute('continue', to_string=True)
                else:
                    gdb.execute('step', to_string=True)
            elif frames:
                # Stepped into code that is not traced but has debug info: come straight back out.
                # `finish` lands mid-line in the caller, which is not a new line, so it is not a step.
                gdb.execute('finish', to_string=True)
                skip_record = True
            else:
                gdb.execute('continue', to_string=True)
        if self.alive():
            gdb.execute('kill', to_string=True)
        exit_code = self.exit_code if self.exit_code is not None else 0
        if error == 'Stopped.':
            exit_code = 130
        elif error:
            exit_code = 128 + {'SIGSEGV': 11, 'SIGABRT': 6, 'SIGFPE': 8, 'SIGBUS': 7, 'SIGILL': 4}.get(self.signal, 0)
        return exit_code, error

    def finish(self, exit_code, error):
        # main's return cannot be caught (its caller is the C runtime, which has no symbols), but
        # main's return value IS the exit code - when it returned normally rather than crashing.
        if not error and self.exit_code is not None:
            for code in self.codes:
                if code['qualname'] == 'main' and code['count'] and 'ret' not in code:
                    code['ret'] = str(self.exit_code)
        result = {
            'codes': self.codes, 'steps': self.steps, 'truncated': self.truncated,
            'elapsed': round((time.perf_counter() - self.started) * 1000, 1),
            'runtime': 'gdb ' + (gdb.VERSION.split()[0] if gdb.VERSION else ''),
            'exitCode': exit_code,
        }
        if error:
            result['error'] = error
        self.write(self.out, result)


class ReturnCatcher(gdb.FinishBreakpoint):
    """Records a traced call's return value as it returns, without stopping the program."""

    def __init__(self, frame, recorder, index):
        super().__init__(frame, internal=True)
        self.silent = True
        self.recorder = recorder
        self.index = index

    def stop(self):
        try:
            value = self.return_value
            if value is not None:
                text = fmt_value(value)
                if text is not None:
                    self.recorder.codes[self.index]['ret'] = text
        except Exception:
            pass
        return False

    def out_of_scope(self):
        pass


def main():
    out = os.environ.get('PATHFINDER_RECORD_OUT')
    files = [path for path in os.environ.get('PATHFINDER_RECORD_FILES', '').split(os.pathsep) if path]
    max_steps = int(os.environ.get('PATHFINDER_RECORD_MAX', '5000'))
    if not out:
        gdb.write('pathfinder-record: PATHFINDER_RECORD_OUT is not set\n')
        return
    for setting in ('pagination off', 'confirm off', 'width 0', 'height 0', 'print pretty off', 'print elements 8',
                    'print repeats 10', 'print frame-arguments none', 'print inferior-events off',
                    'print thread-events off', 'step-mode off', 'disable-randomization off'):
        try:
            gdb.execute('set ' + setting, to_string=True)
        except gdb.error:
            pass
    # gdb's own messages (each stop's source line, "Value returned is ...") go to a log file, not to
    # the program's stdout; the program writes to the real file descriptors and is unaffected.
    for setting in ('logging file ' + os.devnull, 'logging overwrite on', 'logging redirect on', 'logging enabled on'):
        try:
            gdb.execute('set ' + setting, to_string=True)
        except gdb.error:
            pass
    recorder = Recorder(out, files, max_steps)
    try:
        exit_code, error = recorder.run()
    except gdb.error as failure:
        message = str(failure)
        if 'No executable file' in message or 'No such file' in message:
            exit_code, error = 127, 'Could not run the program: %s' % message
        else:
            exit_code = recorder.exit_code if recorder.exit_code is not None else 1
            error = None if recorder.exit_code is not None else 'Recorder error: %s' % message
    except Exception as failure:  # never hang: report what broke, with what was recorded
        exit_code, error = 1, 'Recorder error: %s' % failure
    recorder.finish(exit_code, error)


main()
