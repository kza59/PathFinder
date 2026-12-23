"""PathFinder Run & Record: runs a Python program WITHOUT a debugger and records every line it
executes inside the files of the PathFinder graph.

    python record.py <out.json> <files> <max_steps> <script> [args...]

<files> is os.pathsep-separated absolute paths: only code defined in those files is traced, so
library code and the rest of the program run at close to full speed. Each recorded step is one
line about to run in a traced function, with the traced part of the call stack and the variables
of its innermost frames, which is what one debugger pause gives session history - so the
extension replays a recording exactly like a debug session.

Values are formatted by TYPE and never run user code (no user __repr__): exact builtin scalars
through the builtin repr, short builtin containers element-wise, anything else as <ClassName>.
Recording a program must not change what it does.

The result is written to <out.json> when the program ends - normally, by an exception, by
sys.exit, or by Ctrl+C / the Stop button (SIGINT) - and a small progress file beside it is
refreshed while it runs. Everything here is wrapped so a failure in the recorder is reported
rather than breaking the user's program.
"""

import json
import os
import runpy
import sys
import threading
import time
import traceback

MAX_FRAMES = 100      # traced frames kept per step (the innermost ones)
VALUE_FRAMES = 6      # innermost distinct functions whose variables are kept per step
MAX_ARGS = 8
MAX_LOCALS = 12
MAX_VALUE = 80        # characters per value
MAX_ITEMS = 6         # container elements rendered
MAX_DEPTH = 2         # container nesting rendered element-wise
PROGRESS_INTERVAL = 0.25

_SCALARS = frozenset((type(None), bool, int, float, complex, str, bytes))
_CONTAINERS = (list, tuple, set, frozenset, dict)


def clip(text, limit=MAX_VALUE):
    return text if len(text) <= limit else text[:limit - 1] + '…'


def fmt(value, depth=0):
    """A short, side-effect-free rendering of a value."""
    kind = type(value)
    if kind in _SCALARS:
        if (kind is str or kind is bytes) and len(value) > MAX_VALUE:
            value = value[:MAX_VALUE]
        return clip(repr(value))
    if kind in _CONTAINERS:
        if depth >= MAX_DEPTH:
            return '[…]' if kind is list else '(…)' if kind is tuple else '{…}'
        items = []
        pairs = value.items() if kind is dict else value
        for item in pairs:
            if len(items) >= MAX_ITEMS:
                items.append('…')
                break
            if kind is dict:
                items.append('%s: %s' % (fmt(item[0], depth + 1), fmt(item[1], depth + 1)))
            else:
                items.append(fmt(item, depth + 1))
        body = ', '.join(items)
        if kind is list:
            return clip('[%s]' % body)
        if kind is tuple:
            return clip('(%s,)' % body if len(items) == 1 else '(%s)' % body)
        if kind is dict:
            return clip('{%s}' % body)
        if not items:
            return 'set()' if kind is set else 'frozenset()'
        return clip(('{%s}' if kind is set else 'frozenset({%s})') % body)
    return '<%s>' % getattr(kind, '__name__', 'object')


def end_line(code):
    try:
        return max((line for _, _, line in code.co_lines() if line), default=code.co_firstlineno)
    except AttributeError:  # Python < 3.10
        return code.co_firstlineno


def main(argv):
    if len(argv) < 5:
        sys.stderr.write('usage: record.py <out.json> <files> <max_steps> <script> [args...]\n')
        return 2
    out_path, files_arg, max_steps, script = argv[1], argv[2], int(argv[3]), argv[4]
    progress_path = out_path + '.progress'
    norm = lambda path: os.path.normcase(os.path.abspath(path))
    files = {norm(path) for path in files_arg.split(os.pathsep) if path}
    script = os.path.abspath(script)
    started = time.perf_counter()

    codes = []        # index -> code object
    # id(code) -> (code, index or -1). The code object is kept so its id can never be reused by a
    # later one: caching "not traced" by a bare id once made a user function inherit a freed
    # runpy helper's id and go unrecorded.
    code_index = {}
    calls = []        # index -> call count
    rets = {}         # index -> latest formatted return value
    steps = []
    state = {'truncated': False, 'finished': False}

    def index_of(code):
        key = id(code)
        found = code_index.get(key)
        if found is not None:
            return found[1]
        name = code.co_name
        # Comprehensions, lambdas and genexprs are their own code objects but not graph nodes.
        wanted = (not name.startswith('<') or name == '<module>') and norm(code.co_filename) in files
        if not wanted:
            code_index[key] = (code, -1)
            return -1
        code_index[key] = (code, len(codes))
        codes.append(code)
        calls.append(0)
        return len(codes) - 1

    def variables(frame):
        code = frame.f_code
        count = code.co_argcount + code.co_kwonlyargcount
        names = list(code.co_varnames[:count])
        flags = code.co_flags
        if flags & 0x04:  # CO_VARARGS
            names.append('*' + code.co_varnames[count])
            count += 1
        if flags & 0x08:  # CO_VARKEYWORDS
            names.append('**' + code.co_varnames[count])
        local_vars = frame.f_locals
        args = []
        for name in names[:MAX_ARGS]:
            bare = name.lstrip('*')
            args.append([name, fmt(local_vars[bare])] if bare in local_vars else [name])
        arg_names = {name.lstrip('*') for name in names}
        others = [name for name in local_vars if name not in arg_names and not name.startswith('__')]
        if code.co_name == '<module>':  # module "locals" are its globals: skip functions, classes, modules
            others = [name for name in others if type(local_vars[name]) in _SCALARS or type(local_vars[name]) in _CONTAINERS]
        locs = [[name, fmt(local_vars[name])] for name in others[:MAX_LOCALS]]
        return [args, locs, len(others)]

    def record(frame, line):
        if len(steps) >= max_steps:
            state['truncated'] = True
            return
        stack = []
        values = {}
        current = frame
        while current is not None and len(stack) < MAX_FRAMES:
            index = code_index.get(id(current.f_code), (None, -1))[1]
            if index >= 0:
                stack.append([index, line if current is frame else current.f_lineno])
                if len(values) < VALUE_FRAMES and str(index) not in values:
                    values[str(index)] = variables(current)
            current = current.f_back
        steps.append({'t': round((time.perf_counter() - started) * 1000, 2), 's': stack, 'v': values})

    def local_trace(frame, event, arg):
        try:
            if event == 'line':
                record(frame, frame.f_lineno)
            elif event == 'return':
                index = code_index.get(id(frame.f_code), (None, -1))[1]
                if index >= 0:
                    rets[index] = fmt(arg)
        except Exception:  # a recorder bug must never surface in the user's program
            pass
        return local_trace

    def global_trace(frame, event, arg):
        if event != 'call':
            return None
        index = index_of(frame.f_code)
        if index < 0:
            return None
        calls[index] += 1
        return local_trace

    def payload():
        return {
            'codes': [{
                'file': os.path.abspath(code.co_filename), 'qualname': getattr(code, 'co_qualname', code.co_name),
                'name': code.co_name, 'line': code.co_firstlineno, 'endLine': end_line(code),
                'count': calls[index], **({'ret': rets[index]} if index in rets else {}),
            } for index, code in enumerate(codes)],
            'steps': steps,
            'truncated': state['truncated'],
            'elapsed': round((time.perf_counter() - started) * 1000, 1),
            'runtime': 'Python %d.%d.%d' % sys.version_info[:3],
        }

    def write(path, data):
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as handle:
            json.dump(data, handle)
        os.replace(tmp, path)  # atomic: the extension never reads half a file

    def progress():
        while not state['finished']:
            try:
                write(progress_path, {'steps': len(steps), 'truncated': state['truncated']})
            except Exception:
                pass
            time.sleep(PROGRESS_INTERVAL)

    threading.Thread(target=progress, daemon=True).start()
    sys.argv = [script] + argv[5:]
    sys.path.insert(0, os.path.dirname(script))  # what `python script.py` does; run_path does not
    exit_code = 0
    error = None
    sys.settrace(global_trace)
    threading.settrace(global_trace)
    try:
        runpy.run_path(script, run_name='__main__')
    except SystemExit as stop:
        exit_code = stop.code if isinstance(stop.code, int) else (0 if stop.code is None else 1)
    except KeyboardInterrupt:
        exit_code = 130
        error = 'Stopped.'
    except BaseException as failure:  # the program's own exception: report it like Python would
        exit_code = 1
        error = ''.join(traceback.format_exception_only(type(failure), failure)).strip()
        traceback.print_exc()
    finally:
        sys.settrace(None)
        threading.settrace(None)
        state['finished'] = True
        result = payload()
        result['exitCode'] = exit_code
        if error:
            result['error'] = error
        write(out_path, result)
    return exit_code


if __name__ == '__main__':
    sys.exit(main(sys.argv))
