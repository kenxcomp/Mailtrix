import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHeaders } from '../../src/content/parse-message.ts';
import { readPriority } from '../../src/content/priority.ts';

test('the first header with a known value decides', async () => {
  const read = (headers: Record<string, string[]>) => readPriority((name) => headers[name] ?? []);
  const cases: [Record<string, string[]>, string | null][] = [
    [{}, null], [{ importance: ['High'] }, 'high'], [{ importance: [' low '], 'x-priority': ['1'] }, 'low'], [{ importance: ['very'], 'x-priority': ['2 (High)'] }, 'high'],
    [{ 'x-priority': ['3'] }, 'normal'], [{ 'x-priority': ['5 (Lowest)'], priority: ['urgent'] }, 'low'], [{ 'x-priority': ['10'] }, null], [{ 'x-priority': ['0'], priority: ['Non-Urgent'] }, 'low'],
    [{ priority: ['urgent'] }, 'high'], [{ priority: ['high'] }, null], [{ importance: ['constructor'] }, null],
  ];
  for (const [headers, expected] of cases) assert.equal(read(headers), expected, JSON.stringify(headers));
  assert.equal((await parseHeaders(Buffer.from('Subject: x\r\nX-Priority: 1\r\n (Highest)\r\n\r\nbody'))).priority, 'high');
});
