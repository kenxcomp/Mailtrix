import assert from 'node:assert/strict';
import test from 'node:test';
import { checkChats } from '../../src/app/chat-doctor.ts';
import { CHAT_RESULT_SCHEMAS } from '../../src/domain/contracts/chat-schemas.ts';
import { cliEnv, runCli } from '../support/system.ts';
import { seedBot } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

test('doctor names what keeps a bot from working, without a request', (t) => {
  const f = hubHome(t);
  seedBot(f.db, { enabled: false, chats: ['7001', '-100'] });
  const look = (isRunning = true) => { const [check] = checkChats(f.db, isRunning); return `${check!.name}: ${check!.ok ? 'ok' : 'PROBLEM'} ${check!.detail}`; };
  assert.match(look(false), /^chat bot: ok disabled, telegram, shows full, 1 user, 2 chats \(1 group: .*\), 1 account, never connected, account a has no model.*, account a has the policy read_only, so no mail can be changed$/);
  f.db.exec('UPDATE chat_bots SET enabled = 1, enabled_at = 0');
  assert.match(look(false), /PROBLEM enabled, but no daemon runs/);
  assert.match(look(), /: ok off, telegram/);
  f.db.prepare("UPDATE chat_bots SET state = 'ok', last_ok_at = ?").run(f.now());
  f.db.exec("UPDATE accounts SET write_policy = 'triage_actions'");
  assert.match(look(), /ok ok, .*last contact 2026-06-15 12:00 UTC, .*so nothing can be sent or deleted/);
  for (const state of ['backoff', 'conflict', 'auth_failed', 'credential_missing', 'credential_unavailable']) {
    f.db.prepare('UPDATE chat_bots SET state = ?, last_error = ?').run(state, 'network_error');
    assert.match(look(), new RegExp(`PROBLEM ${state}: .*last error network_error`));
  }
});

test('the commands for bots: JSON, usage and exit codes', async (t) => {
  const f = hubHome(t);
  seedBot(f.db, { enabled: false });
  const env = { ...cliEnv(t), MAILTRIX_HOME: f.home };
  const cli = async (...args: string[]) => { const result = await runCli(env, args); return { ...result, code: result.code }; };
  const [list, senders, noKind, twoSecrets, badUser, unknown, nothing] = await Promise.all([
    cli('chat', 'list', '--json'), cli('chat', 'senders', 'bot', '--json'), cli('chat', 'add', '--id', 'x'), cli('chat', 'add', '--id', 'x', '--kind', 'telegram', '--content', 'full', '--account', 'a', '--channel', 'c', '--secrets-stdin'),
    cli('chat', 'allow', 'bot', '--user', 'ou_x'), cli('chat', 'disable', 'nobody'), cli('chat', 'set', 'bot'),
  ]);
  assert.equal(list.code, 0, list.stderr);
  const { bots } = CHAT_RESULT_SCHEMAS['chat list'].parse(JSON.parse(list.stdout));
  assert.deepEqual([bots[0]!.id, bots[0]!.enabled, bots[0]!.state, bots[0]!.user_ids], ['bot', false, 'off', ['7001']]);
  assert.deepEqual(CHAT_RESULT_SCHEMAS['chat senders'].parse(JSON.parse(senders.stdout)), { senders: [] });
  const usage = noKind.code;
  assert.ok(usage !== 0);
  assert.deepEqual([twoSecrets.code, badUser.code, nothing.code], [usage, usage, usage]);
  assert.ok(unknown.code !== 0 && unknown.code !== usage);
});
