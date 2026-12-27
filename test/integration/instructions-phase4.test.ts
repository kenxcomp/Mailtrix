import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { runCli, tempDir, tempKeychain } from '../support/system.ts';
import { digest, hub } from './hub-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';
import { bounded, sql } from './write-harness.ts';

test('INST-01 first open records the template and subsequent opens respect an empty file and preferences', bounded, async (t) => {
  const r = await hub(t);
  const initial = r.services.instructions.show();
  assert.equal(initial.content, readFileSync(r.instructionFile, 'utf8'));
  assert.match(initial.content, /^#/m);
  assert.equal(initial.sha256, digest(initial.content));
  assert.equal(r.services.instructions.history()[0]?.origin, 'default');
  using db = sql(r.home);
  db.exec("INSERT INTO preferences(text) VALUES ('Use concise language')");
  writeFileSync(r.instructionFile, '');
  const reopened = createServices({ ...r, zone: r.zone.read });
  t.after(() => reopened.close());
  assert.equal(reopened.instructions.show().content, '');
  assert.deepEqual(r.rows('SELECT text FROM preferences'), [{ text: 'Use concise language' }]);
});

const invalidInstructions = [
  ['missing', 'missing', (_file: string, _target: string) => {}],
  ['oversized', 'too_large', (file: string) => writeFileSync(file, 'é'.repeat(8193))],
  ['invalid UTF-8', 'not_utf8', (file: string) => writeFileSync(file, Buffer.from([0xc0, 0xaf]))],
  ['symlink', 'not_regular', (file: string, target: string) => symlinkSync(target, file)],
  ['directory', 'not_regular', (file: string) => mkdirSync(file)],
  ['FIFO', 'not_regular', (file: string) => execFileSync('/usr/bin/mkfifo', [file])],
  ['unreadable', 'unreadable', (file: string) => { writeFileSync(file, 'private'); chmodSync(file, 0); }],
] as const;

for (const [kind, problem, make] of invalidInstructions) {
  test(`INST-02 a ${kind} instruction file leaves the last revision in force and is diagnosed`, bounded, async (t) => {
    const r = await hub(t);
    const instructions = r.services.instructions;
    const saved = instructions.set('Keep this revision');
    assert.equal(statSync(r.instructionFile).mode & 0o777, 0o600);
    const target = join(tempDir(t), 'target');
    writeFileSync(target, 'Do not follow me');
    const env = { ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: tempKeychain(t) };
    rmSync(r.instructionFile);
    make(r.instructionFile, target);
    const live = instructions.show();
    assert.equal(live.problem, problem);
    assert.equal(live.revision, saved.revision);
    assert.equal(live.content, 'Keep this revision');
    const doctor = await runCli(env, ['doctor', '--json']);
    const output = JSON.parse(doctor.stdout) as { checks: { name: string; detail: string }[] };
    const check = output.checks.find(({ name, detail }) => /MAILTRIX\.md|instructions/i.test(name + detail));
    assert.ok(check?.detail, 'doctor reports the instruction file problem');
  });
}

test('INST-03 edits are conditional, rollback makes a revision, and history retains the newest 50', bounded, async (t) => {
  const r = await hub(t);
  const instructions = r.services.instructions;
  const first = instructions.set('First\r\nline');
  const second = instructions.set('Second', { origin: 'edit', basedOn: first.sha256 });
  assert.equal(second.origin, 'edit');
  writeFileSync(r.instructionFile, 'Concurrent hand edit');
  assert.throws(() => instructions.set('Stale edit', { origin: 'edit', basedOn: second.sha256 }), { code: 'conflict' });
  assert.equal(readFileSync(r.instructionFile, 'utf8'), 'Concurrent hand edit');
  const restored = instructions.rollback(first.revision);
  assert.equal(restored.restoredFrom, first.revision);
  assert.equal(instructions.show(first.revision).content, 'First\nline');
  assert.equal(instructions.show().content, 'First\nline');
  const audit = r.rows("SELECT detail_json FROM audit_log WHERE event='instructions.changed'");
  assert.ok(audit.some(({ detail_json }) => String(detail_json).includes(restored.sha256)));
  assert.ok(audit.every(({ detail_json }) => !String(detail_json).includes('Concurrent hand edit')));

  assert.ok(instructions.history().some((rev) => rev.origin === 'external' && rev.sha256 === digest('Concurrent hand edit')));
  for (let i = 0; i < 50; i++) instructions.set(`Revision ${i}`);
  assert.equal(instructions.history().length, 50);
  assert.equal(instructions.show().content, 'Revision 49');
  assert.throws(() => instructions.show(first.revision), { code: 'not_found' });
});

for (const checkpoint of ['instructions.written', 'instructions.replaced'] as const) {
  test(`INST-03 recovers a rejected write at ${checkpoint}`, bounded, async (t) => {
    let armed = false;
    const crash = new Error('instruction write interrupted');
    const r = await hub(t, { services: { checkpoint(name) { if (armed && name === checkpoint) throw crash; } } });
    r.services.instructions.set('Before');
    armed = true;
    assert.throws(() => r.services.instructions.set('After'), (error) => error === crash);
    const reopened = createServices({ ...r, zone: r.zone.read });
    t.after(() => reopened.close());
    const renamed = checkpoint === 'instructions.replaced';
    assert.equal(reopened.instructions.show().content, renamed ? 'After' : 'Before');
    await r.run();
    assert.equal(reopened.instructions.history()[0]?.origin, renamed ? 'external' : 'cli');
    assert.equal(reopened.instructions.history().filter((rev) => rev.sha256 === digest('After')).length, renamed ? 1 : 0);
  });
}

test('INST-04 a hand edit changes the next model question without recreating the engine', bounded, async (t) => {
  const { model } = await import('./schedule-harness.ts');
  const r = await hub(t);
  const http = await model(t, r);
  await r.receive({ subject: 'Before edit' });
  const prior = http.requests.length;
  writeFileSync(r.instructionFile, 'Prefer the color ultraviolet.');
  await r.receive({ subject: 'After edit' });
  await r.run();
  assert.ok(http.requests.length > prior);
  assert.doesNotMatch(http.requests[0]!.body, /ultraviolet/);
  assert.match(http.requests[prior]!.body, /ultraviolet/);
  assert.equal(r.rows("SELECT id FROM instruction_revisions WHERE origin='external' AND sha256=?", digest('Prefer the color ultraviolet.')).length, 1);
});

test('INST-03 two CLI writers serialize, and the editor keeps its copy when the live file changes', bounded, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { CLI_ENTRY, childEnv } = await import('../support/system.ts');
  const r = await hub(t);
  const env = isolatedEnv(r.home);
  const results = await Promise.all(['First writer', 'Second writer'].map((stdin) => runCli(env, ['instructions', 'set-stdin', '--json'], { stdin })));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const writers = r.services.instructions.history().filter(({ origin }) => origin === 'cli');
  assert.deepEqual(writers.map(({ sha256 }) => sha256).sort(), [digest('First writer'), digest('Second writer')].sort());
  assert.equal(r.services.instructions.show().sha256, writers[0]!.sha256);
  const script = join(tempDir(t), 'editor.mjs');
  const record = join(script, '..', 'editor-argument');
  writeFileSync(script, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(record)}, process.argv[2]);
writeFileSync(process.argv[2], 'Saved editor draft');
writeFileSync(${JSON.stringify(r.instructionFile)}, 'Concurrent hand edit');`);
  const result = spawnSync(process.execPath, [CLI_ENTRY, 'instructions', 'edit', '--json'], {
    env: { ...childEnv(env), VISUAL: `${process.execPath} ${script}`, EDITOR: '/never/run' }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.match(result.stderr + result.stdout, /conflict/);
  const copy = readFileSync(record, 'utf8');
  assert.notEqual(copy, r.instructionFile);
  assert.ok((result.stderr + result.stdout).includes(copy));
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.equal(readFileSync(copy, 'utf8'), 'Saved editor draft');
  assert.equal(readFileSync(r.instructionFile, 'utf8'), 'Concurrent hand edit');
});

test('INST-01 default template and empty instructions yield byte-identical draft questions', bounded, async (t) => {
  const { answer } = await import('./harness.ts');
  const { model } = await import('./schedule-harness.ts');
  const r = await hub(t);
  const http = await model(t, r);
  r.services.preferences.add('Keep drafts brief.');
  const source = await r.receive({ subject: 'Source for the same draft question' });
  http.reply = () => ({ body: answer({ body: 'Rendered reply' }) });
  const compose = () => r.services.drafts.create({
    accountId: r.account.id, kind: 'reply', messageId: source.id, intent: 'Write a short reply.',
  });
  const initial = r.services.instructions.show();
  assert.ok(initial.content);
  const first = await compose();
  r.services.instructions.set('');
  const second = await compose();
  assert.deepEqual([first.engine, second.engine], ['llm', 'llm']);
  const [before, after] = http.requests.slice(1).map(({ body }) => body);
  assert.ok(before);
  assert.match(before, /Keep drafts brief/);
  assert.doesNotMatch(before, /<user_instructions>/);
  assert.equal(after, before);
});
