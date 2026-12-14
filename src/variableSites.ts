// --- variable card ---
/**
 * The text half of the variable card's static lookup: finding a variable's mentions inside one
 * function and telling writes from reads, without a language server.
 *
 * Pure (no `vscode` import) so it runs under plain Node in `npm run test:unit`. The language server
 * path lives in variableSitesProvider.ts and falls back to this when the server has nothing to say.
 */

/** A mention of the name: 0-based line and column, like a vscode.Position. */
export interface Occurrence {
  line: number;
  character: number;
}

/** "*args" and "**kwargs" are written bare in the body; the debugger reports them starred. */
export function bareIdentifier(name: string): string {
  return name.replace(/^\*{1,2}/, '');
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where a line's trailing comment starts, or the line length. Quote-aware enough that a "#" inside
 * a string is not a comment; a "//" in Python is floor division, so only "#" counts there.
 */
function codeEnd(text: string, python: boolean): number {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (python ? ch === '#' : (ch === '/' && text[i + 1] === '/')) {
      return i;
    }
  }
  return text.length;
}

/** True when `index` is inside a string literal on that line (same rough scan as codeEnd). */
function inString(text: string, index: number): boolean {
  let quote: string | undefined;
  for (let i = 0; i < index; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote !== undefined;
}

/**
 * Every mention of `name` between two 0-based lines (inclusive), outside comments and strings, and
 * not as an attribute (`self.total` is not `total`).
 */
export function findOccurrences(
  lines: readonly string[], name: string, from: number, to: number, python: boolean,
): Occurrence[] {
  const bare = bareIdentifier(name);
  if (!/^[A-Za-z_]\w*$/.test(bare)) {
    return [];
  }
  const pattern = new RegExp(`(?<![\\w.])${escape(bare)}(?!\\w)`, 'g');
  const found: Occurrence[] = [];
  for (let line = Math.max(0, from); line <= Math.min(to, lines.length - 1); line++) {
    const text = lines[line];
    const end = codeEnd(text, python);
    for (const match of text.slice(0, end).matchAll(pattern)) {
      if (!inString(text, match.index)) {
        found.push({ line, character: match.index });
      }
    }
  }
  return found;
}

// `x = 1`, `x += 1`, `x: int = 1`, `x, y = pair`, `x[0] = 1` is NOT a write of x itself (it mutates).
const ASSIGN_AFTER = /^\s*(?::[^=]*)?(?:\*\*|\/\/|<<|>>|[-+*/%&|^@])?=(?!=)/;
const TUPLE_AFTER = /^\s*(?:,\s*\*?[A-Za-z_]\w*\s*)+\)?\s*=(?!=)/;
const INCREMENT_AFTER = /^\s*(?:\+\+|--)/;
const INCREMENT_BEFORE = /(?:\+\+|--)\s*$/;
// `for x in`, `for i, x in`, `with f() as x`, `except E as x`, `import a as x`, walrus `(x := 1)`.
const BINDING_BEFORE = /(?:\bfor\s+(?:\(?\s*\*?[A-Za-z_]\w*\s*,\s*)*\(?\s*\*?|\bas\s+|\bdel\s+)$/;
const WALRUS_AFTER = /^\s*:=/;
const TUPLE_BEFORE = /^\s*\(?\s*(?:\*?[A-Za-z_]\w*\s*,\s*)+\*?$/;

/**
 * Whether the mention at `at` writes the variable: assignment, augmented assignment, tuple
 * unpacking, a loop or `as` target, a walrus, `del`, or ++/--. A heuristic - it reads one line -
 * used only when the language server cannot classify the mention itself.
 */
export function isWrite(text: string, at: number, name: string): boolean {
  const bare = bareIdentifier(name);
  const before = text.slice(0, at);
  const after = text.slice(at + bare.length);
  if (WALRUS_AFTER.test(after) || INCREMENT_AFTER.test(after) || INCREMENT_BEFORE.test(before)) {
    return true;
  }
  if (BINDING_BEFORE.test(before)) {
    return true;
  }
  if (ASSIGN_AFTER.test(after)) {
    // `f(x=1)` is a keyword argument, `x == 1` is excluded above; a keyword argument sits inside a
    // call's parentheses, which an assignment target does not (barring tuple targets).
    const open = (before.match(/\(/g)?.length ?? 0) - (before.match(/\)/g)?.length ?? 0);
    return open <= 0 || TUPLE_BEFORE.test(before);
  }
  // `a, x = pair`: the mention is in the middle or the end of a tuple target.
  if (TUPLE_AFTER.test(after) || (TUPLE_BEFORE.test(before) && /^\s*\)?\s*=(?!=)/.test(after))) {
    return true;
  }
  return false;
}

// `x[0] = 1`, `x.count += 1`, `x.append(1)`: the binding is unchanged but the object it names is
// not. Write highlights never include these, so they are found by text even with a language server.
const MUTATE_AFTER = /^\s*(?:\[[^\]]*\]|\.[A-Za-z_]\w*)+\s*(?:\*\*|\/\/|<<|>>|[-+*/%&|^@])?=(?!=)/;
const MUTATING_CALL = /^\s*\.(?:append|extend|insert|pop|popitem|remove|clear|update|add|discard|sort|reverse|setdefault|push_back|emplace_back|erase)\s*\(/;

/** Whether the mention at `at` changes the object in place rather than rebinding the name. */
export function isMutation(text: string, at: number, name: string): boolean {
  const after = text.slice(at + bareIdentifier(name).length);
  return MUTATE_AFTER.test(after) || MUTATING_CALL.test(after);
}

/**
 * The text-search answer for one function body: the definition is the parameter list when the name
 * is a parameter (a mention on the signature line), otherwise the first write; every other write or
 * in-place mutation is a modification. 0-based lines throughout.
 */
export function textSites(
  lines: readonly string[], name: string, from: number, to: number, python: boolean,
): { defined?: Occurrence; modified: Occurrence[] } {
  const mentions = findOccurrences(lines, name, from, to, python);
  const writes = mentions.filter(at => isWrite(lines[at.line], at.character, name));
  const parameter = mentions.find(at => at.line === from);
  const defined = parameter ?? writes[0];
  const mutations = mentions.filter(at => isMutation(lines[at.line], at.character, name));
  const modified = [...writes, ...mutations].sort(byPosition).filter(at => !(defined && at.line === defined.line && at.character === defined.character));
  return { ...(defined ? { defined } : {}), modified: uniqueLines(modified) };
}

export const byPosition = (a: Occurrence, b: Occurrence) => a.line - b.line || a.character - b.character;

/** One entry per line, first mention kept: the card lists lines, and `x = x + 1` is one line. */
export function uniqueLines<T extends { line: number }>(sites: readonly T[]): T[] {
  const seen = new Set<number>();
  return sites.filter(site => !seen.has(site.line) && seen.add(site.line));
}
// --- end variable card ---
