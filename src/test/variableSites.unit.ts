// Unit tests for the variable card's text search. Plain Node, no VS Code: part of `npm run test:unit`.
import * as assert from 'assert';
import { findOccurrences, isMutation, isWrite, textSites } from '../variableSites';

const lines = (text: string) => text.split('\n');
const writeAt = (text: string, name: string) => isWrite(text, text.search(new RegExp(`\\b${name}\\b`)), name);

const cases: [string, () => void][] = [
  ['writes: assignment forms count, reads and comparisons do not', () => {
    for (const text of ['total = 0', 'total += x', 'total: int = 0', 'total //= 2', 'total <<= 1', 'for total in xs:',
      'for i, total in pairs:', 'with open(p) as total:', 'except E as total:', 'if (total := f()):', 'total++;',
      '--total;', 'int total = 0;', 'del total']) {
      assert.equal(writeAt(text, 'total'), true, text);
    }
    for (const text of ['return total', 'if total == 0:', 'f(total)', 'x = total', 'f(total=1)', 'total[0] = 1',
      'total.count = 1', 'print(total >= 3)', 'total != 4']) {
      assert.equal(writeAt(text, 'total'), false, text);
    }
  }],
  ['writes: tuple targets on either side of the name', () => {
    assert.equal(isWrite('a, total = pair', 3, 'total'), true);
    assert.equal(isWrite('total, b = pair', 0, 'total'), true);
    assert.equal(isWrite('(a, total) = pair', 4, 'total'), true);
    assert.equal(isWrite('f(a, total)', 5, 'total'), false);
  }],
  ['mutations: in-place changes that write highlights never report', () => {
    assert.equal(isMutation('items.append(3)', 0, 'items'), true);
    assert.equal(isMutation('items[0] = 3', 0, 'items'), true);
    assert.equal(isMutation('items.count += 1', 0, 'items'), true);
    assert.equal(isMutation('len(items)', 4, 'items'), false);
    assert.equal(isMutation('items[0] == 3', 0, 'items'), false);
    assert.equal(isMutation('items.copy()', 0, 'items'), false);
  }],
  ['mentions: skip comments, strings and attributes of the same name', () => {
    const source = lines([
      'def f(total):',
      '    self.total = 1  # total here is a comment',
      '    s = "total in a string"',
      '    return total',
    ].join('\n'));
    assert.deepEqual(findOccurrences(source, 'total', 0, 3, true).map(at => [at.line, at.character]), [[0, 6], [3, 11]]);
    // In C, "//" starts a comment; in Python it is floor division.
    assert.equal(findOccurrences(['x = n // 2  # n'], 'n', 0, 0, true).length, 1);
    assert.equal(findOccurrences(['x = 1; // n'], 'n', 0, 0, false).length, 0);
    // A starred parameter is found bare.
    assert.equal(findOccurrences(['def f(*args):', '    print(args)'], '*args', 0, 1, true).length, 2);
  }],
  ['sites: a parameter is defined on the signature, a local at its first write', () => {
    const source = lines([
      'def add(items, total):',  // 0
      '    count = 0',            // 1
      '    for x in items:',      // 2
      '        total += x',       // 3
      '        count = count + 1',// 4
      '    items.append(total)',  // 5
      '    return total',         // 6
    ].join('\n'));
    const param = textSites(source, 'total', 0, 6, true);
    assert.deepEqual(param.defined, { line: 0, character: 15 });
    assert.deepEqual(param.modified.map(at => at.line), [3]);
    const local = textSites(source, 'count', 0, 6, true);
    assert.equal(local.defined?.line, 1);
    assert.deepEqual(local.modified.map(at => at.line), [4]); // one entry per line
    const list = textSites(source, 'items', 0, 6, true);
    assert.deepEqual(list.modified.map(at => at.line), [5]); // the append
    assert.equal(textSites(source, 'nothing', 0, 6, true).defined, undefined);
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
console.log(`\n${cases.length - failed}/${cases.length} variable sites tests passed`);
process.exitCode = failed ? 1 : 0;
