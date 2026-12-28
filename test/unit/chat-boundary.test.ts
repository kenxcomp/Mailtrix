import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';

const ROOT = join(import.meta.dirname, '../..');
const inRoot = (path: string): string => relative(ROOT, path);

/** What a file loads when it runs. Types are gone by then. */
function importsOf(file: string): { target: string; names: string[] }[] {
  const source = readFileSync(join(ROOT, file), 'utf8');
  assert.doesNotMatch(source, /\bimport\(|\brequire\(/, `${file} loads something at run time`);
  return [...source.matchAll(/^(?:import|export)\s+(?!type\b)([^;']*?)\s*from\s+'([^']+)'/gm)].flatMap(([, what, from]) => {
    const names = what!.replace(/[{}]/g, ' ').split(',').map((name) => name.trim()).filter((name) => name !== '' && !name.startsWith('type '));
    if (names.length === 0) return [];
    return [{ target: from!.startsWith('.') ? inRoot(join(ROOT, dirname(file), from!)) : from!, names }];
  });
}
const chatFiles = readdirSync(join(ROOT, 'src/chat'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).map((name) => `src/chat/${name}`);

/** Everything that changes a policy, a login, a secret, a channel, a model or a bot, that decides, and that reaches a mail server. */
const FORBIDDEN = [
  /^src\/(?:cli|mcp|notify|channels|macos|kenotex|providers\/(?:imap|gmail|graph|smtp))\//, /^src\/credentials\/(?!redactor)/, /^src\/oauth\/(?!tenant)/,
  /^src\/app\/(?:services|engine|scheduler|approve|confirmed|action-ports|action-worker|write-policy|smtp-settings|special-folders|login|lock|http)\.ts$/, /^src\/app\/(?:account|channel|chat|credential|hub|kenotex|llm|oauth|token|schedule|original|mail|instruction|approval)-(?!state|view)/,
  /^src\/storage\/(?:credential-refs|egress|kenotex-settings|chat-guard|request-writer|schedules)\.ts$/,
];

test('nothing in a chat can reach a policy, a login, a secret, a channel, a model, a bot or the approving function', () => {
  assert.ok(chatFiles.length > 30);
  const cameFrom = new Map<string, string>();
  const queue = chatFiles.map((file) => ({ file, from: 'the start' }));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { file, from } = next;
    if (cameFrom.has(file)) continue;
    cameFrom.set(file, from);
    assert.ok(!FORBIDDEN.some((rule) => rule.test(file)), `${file} is loaded by ${from}`);
    for (const { target } of importsOf(file)) if (target.startsWith('src/')) queue.push({ file: target, from: file });
  }
  // The walk really went further than one step.
  assert.ok(cameFrom.has('src/storage/audit.ts') && cameFrom.has('src/storage/drafts.ts'));
});

test('of the tables with settings a chat only has the functions that read', () => {
  const allowed: Record<string, string[]> = {
    'src/storage/accounts.ts': ['getAccount'], 'src/storage/chat-bots.ts': ['getBot'], 'src/storage/write-settings.ts': ['readWriteSettings'], 'src/app/rulebook-service.ts': ['ACTS_BY_ITSELF'], 'src/app/section-service.ts': ['sectionBasis', 'assignSection'],
  };
  for (const file of chatFiles) {
    for (const { target, names } of importsOf(file)) for (const name of names) if (allowed[target]) assert.ok(allowed[target].includes(name), `${file} has ${name}`);
    // Only the transport may know a secret, and SQL that writes is in `src/storage`.
    const source = readFileSync(join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, /\b(?:INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/, file);
    if (!/^src\/chat\/(?:telegram|feishu)\/|vendor-call|socket/.test(file)) assert.doesNotMatch(source, /\bSecret\b|credentials?\b/, file);
  }
});

test('only the file that guards the ways of a worker can have them open', () => {
  const having = chatFiles.filter((file) => /\b(?:OpenPorts|LlmRunner)\b/.test(readFileSync(join(ROOT, file), 'utf8')));
  assert.deepEqual(having.sort(), ['src/chat/context.ts', 'src/chat/standing.ts']);
});

test('only one file of a worker reads the stored bot and compares it with the one of the worker', () => {
  const readers = [...chatFiles, 'src/app/chat-runner.ts'].filter((file) => importsOf(file).some(({ target, names }) => target === 'src/storage/chat-bots.ts' && names.includes('getBot')));
  assert.deepEqual(readers, ['src/chat/standing.ts']);
});
