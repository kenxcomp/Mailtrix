import assert from 'node:assert/strict';
import test from 'node:test';
import { HUB_RESULT_SCHEMAS } from '../../src/domain/contracts/hub-schemas.ts';
import { runCli } from '../support/system.ts';
import { hub } from './hub-harness.ts';
import { bounded } from './write-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';

test('CLI-06 instruction and schedule commands expose the frozen JSON and failures', bounded, async (t) => {
  const r = await hub(t);
  const env = isolatedEnv(r.home);
  async function call(args: string[], exit = 0, stdin = '') {
    const result = await runCli(env, [...args, '--json'], { stdin });
    assert.equal(result.code, exit, result.stderr + result.stdout);
    return JSON.parse(result.stdout || result.stderr);
  }
  const written = await call(['instructions', 'set-stdin'], 0, 'Summarize mail.');
  assert.equal(written.ok, true);
  assert.equal(HUB_RESULT_SCHEMAS['instructions show'].parse(await call(['instructions', 'show', '--revision', written.id])).content, 'Summarize mail.');
  assert.equal(HUB_RESULT_SCHEMAS['instructions history'].parse(await call(['instructions', 'history'])).revisions[0]?.revision, written.id);
  assert.notEqual((await call(['instructions', 'rollback', written.id])).id, written.id);
  const schedule = ['schedule', 'add', '--id', 'daily', '--kind', 'briefing', '--cron', '@daily', '--timezone', 'UTC'];
  assert.equal((await call(schedule)).id, 'daily');
  assert.deepEqual(HUB_RESULT_SCHEMAS['schedule list'].parse(await call(['schedule', 'list'])).schedules.map(({ id }) => id), ['daily']);
  assert.equal(HUB_RESULT_SCHEMAS['schedule show'].parse(await call(['schedule', 'show', 'daily'])).next.length, 3);
  assert.equal(HUB_RESULT_SCHEMAS['schedule run'].parse(await call(['schedule', 'run', 'daily', '--preview'])).reason, 'nothing_new');
  const first = await call(['schedule', 'run', 'daily']);
  assert.equal(first.ok, true);
  assert.equal((await call(['schedule', 'run', 'daily'])).id, first.id);
  await call(['schedule', 'disable', 'daily']);
  assert.equal(HUB_RESULT_SCHEMAS['schedule show'].parse(await call(['schedule', 'show', 'daily'])).enabled, false);
  await call(['schedule', 'enable', 'daily']);
  await call(['schedule', 'remove', 'daily']);
  await call(['schedule', 'show', 'daily'], 3);
  await call(['schedule', 'add'], 2);
  const help = await runCli(env, ['--help']);
  for (const word of ['instructions', 'schedule', 'attach-original', '--format', '--html']) assert.ok(help.stdout.includes(word), word);
});

test('CLI-06 draft attachment commands round-trip JSON and preview retrieves the approved HTML', bounded, async (t) => {
  const { draftSchema, CLI_RESULT_SCHEMAS } = await import('../../src/domain/contracts/write-schemas.ts');
  const { smtpHub, fixtureFile } = await import('./rich-harness.ts');
  const r = await smtpHub(t);
  const source = await r.receive({ attachments: [{ name: 'source.txt', content: 'source bytes' }] });
  const env = isolatedEnv(r.home);
  async function call(args: string[], stdin = '') {
    const result = await runCli(env, [...args, '--json'], { stdin });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const local = fixtureFile(t, 'draft.txt', 'local');
  const other = fixtureFile(t, 'extra.txt', 'extra');
  const created = await call(['draft', 'create', '--account', 'primary', '--kind', 'forward', '--message', source.id,
    '--to', 'receiver@example.test', '--format', 'markdown', '--attach', local, '--body-stdin'], '**Approved**');
  assert.equal(created.ok, true);
  await call(['draft', 'attach', created.id, other]);
  const attached = draftSchema.parse(await call(['draft', 'show', created.id]));
  assert.equal(attached.attachments.length, 2);
  await call(['draft', 'detach', created.id, '2']);
  // CLI processes cannot use the in-memory credential fixture, so fetch coverage is exercised in ATT-02.
  const detached = draftSchema.parse(await call(['draft', 'show', created.id]));
  assert.equal(detached.attachments.length, 1);
  assert.equal(detached.body_format, 'markdown');
  const sent = await call(['draft', 'send', created.id]);
  const html = CLI_RESULT_SCHEMAS['approval show'].parse(await call(['approval', 'show', sent.id, '--html'])).html;
  assert.match(JSON.stringify(html), /strong.*Approved/);
});

test('CLI-06 attach-original fetches and detaches an exact part using the isolated Keychain', bounded, async (t) => {
  const { createKeychainStore } = await import('../../src/credentials/keychain.ts');
  const { draftSchema } = await import('../../src/domain/contracts/write-schemas.ts');
  const { tempKeychain } = await import('../support/system.ts');
  const { digest } = await import('./hub-harness.ts');
  const { outgoing } = await import('./write-harness.ts');
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await hub(t, { services: { credentials }, engine: { credentials } });
  const env = { ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain };
  const source = await r.receive({ attachments: [{ name: 'first.txt', content: 'one' }, { name: 'second.txt', content: 'two' }] });
  const draft = await r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: source.id });
  const added = await runCli(env, ['draft', 'attach-original', draft.id, '2', '--json']);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(JSON.parse(added.stdout).ok, true);
  const shown = await runCli(env, ['draft', 'show', draft.id, '--json']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual(draftSchema.parse(JSON.parse(shown.stdout)).attachments.map(({ sha256 }) => sha256), [digest('two')]);
  const detached = await runCli(env, ['draft', 'detach', draft.id, '1', '--json']);
  assert.equal(detached.code, 0, detached.stderr);
  assert.equal(JSON.parse(detached.stdout).ok, true);
  assert.deepEqual(r.services.drafts.get(draft.id).attachments, []);
});

for (const format of ['plain', 'markdown'] as const) {
  test(`HTML-03 a CLI request for ${format} preserves the approved format`, bounded, async (t) => {
    const { smtpHub } = await import('./rich-harness.ts');
    const { draftSchema, CLI_RESULT_SCHEMAS } = await import('../../src/domain/contracts/write-schemas.ts');
    const r = await smtpHub(t);
    const env = isolatedEnv(r.home);
    async function invoke(args: string[], stdin = '') {
      const result = await runCli(env, [...args, '--json'], { stdin });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    const created = await invoke(['draft', 'create', '--account', r.account.id, '--kind', 'new', '--to', 'receiver@example.test',
      '--subject', 'Format sample', '--format', format, '--body-stdin'], '**Bold text**');
    assert.equal(draftSchema.parse(await invoke(['draft', 'show', created.id])).body_format, format);
    const request = await invoke(['draft', 'send', created.id]);
    const preview = CLI_RESULT_SCHEMAS['approval show'].parse(await invoke(['approval', 'show', request.id, '--html']));
    if (format === 'plain') assert.equal(preview.html, null);
    // Wrapped like all text that can come from others.
    else assert.match(preview.html ?? '', /^<untrusted_email>[^]*&lt;strong&gt;Bold text&lt;\/strong&gt;[^]*<\/untrusted_email>$/);
  });
}

test('CLI-06 edit installs a private copy and reports the new history revision as JSON', bounded, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { CLI_ENTRY, childEnv, tempDir } = await import('../support/system.ts');
  const r = await hub(t);
  const path = join(tempDir(t), 'editor.mjs');
  writeFileSync(path, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], 'Changed by editor');");
  const env = isolatedEnv(r.home);
  const result = spawnSync(process.execPath, [CLI_ENTRY, 'instructions', 'edit', '--json'], {
    env: { ...childEnv(env), VISUAL: `${process.execPath} ${path}` }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { id, ok } = JSON.parse(result.stdout);
  assert.equal(ok, true);
  const history = await runCli(env, ['instructions', 'history', '--json']);
  assert.equal(history.code, 0, history.stderr);
  const parsed = HUB_RESULT_SCHEMAS['instructions history'].parse(JSON.parse(history.stdout));
  assert.equal(parsed.revisions[0]?.revision, id);
  assert.equal(parsed.revisions[0]?.origin, 'edit');
  assert.equal(r.services.instructions.show().content, 'Changed by editor');
});
