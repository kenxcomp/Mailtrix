import assert from 'node:assert/strict';
import test from 'node:test';
import { compareLines, shortDiff } from '../../src/chat/diff.ts';

const text = (...lines: string[]) => lines.join('\n');
const diff = (before: string, after: string) => shortDiff(compareLines(before, after), 1);

test('a comparison shows what goes and what is new, with the lines around it', () => {
  assert.deepEqual(diff(text('a', 'b', 'c', 'd', 'e'), text('a', 'b', 'x', 'd', 'e')), ['...', '  b', '- c', '+ x', '  d', '...']);
  assert.deepEqual(diff('a', text('a', 'b')), ['  a', '+ b']);
  assert.deepEqual(diff(text('a', 'b', 'c'), text('b', 'c')), ['- a', '  b', '...']);
  assert.deepEqual(diff('', 'a'), ['-', '+ a']);
  assert.deepEqual(diff('same', 'same'), ['...']);
});

test('every line of both texts is there, in order', () => {
  const before = text('one', 'two', 'three', 'two', 'four', '');
  const after = text('two', 'one', 'three', 'four', 'five', 'two');
  const lines = compareLines(before, after);
  assert.equal(lines.filter(({ mark }) => mark !== '+').map((line) => line.text).join('\n'), before);
  assert.equal(lines.filter(({ mark }) => mark !== '-').map((line) => line.text).join('\n'), after);
});

test('very long texts are compared without a table', () => {
  const lines = compareLines(Array.from({ length: 3_000 }, (_, i) => `a${i}`).join('\n'), Array.from({ length: 3_000 }, (_, i) => `b${i}`).join('\n'));
  assert.equal(lines.length, 6_000);
});
