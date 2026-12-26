import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { checkScopes, coversPolicy, requestedScopes } from '../../src/oauth/scopes.ts';
import type { OAuthLogin } from '../../src/app/login.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { WRITE_POLICIES } from '../../src/domain/contracts/writes.ts';
import { insertRequest } from '../../src/storage/approvals.ts';
import { queueOperation } from '../../src/storage/operations.ts';
import { immediate } from '../../src/storage/transaction.ts';
import type { FakeOAuth } from '../support/fake-oauth.ts';
import { gmailHome, graphHome, imapHome } from './support.ts';

const GOOGLE = 'https://www.googleapis.com/auth/gmail.';
const yes = (answer: string) => async () => answer;
const browser = (oauth: FakeOAuth, mailbox: string, scope?: string, before?: () => void | Promise<void>): OAuthLogin => ({
  method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void (async () => { await before?.(); await oauth.browse(prompt.url, { mailbox, ...(scope ? { scope } : {}) }); })(); },
});

test('scopes include each other as the vendors say, and a policy never asks for more than its own', () => {
  assert.equal(requestedScopes('gmail', 'read_only'), `${GOOGLE}readonly`);
  assert.equal(requestedScopes('outlook', 'read_only'), 'https://graph.microsoft.com/Mail.Read offline_access');
  assert.ok(WRITE_POLICIES.every((policy) => coversPolicy('gmail', [`${GOOGLE}modify`], policy)));
  assert.deepEqual(WRITE_POLICIES.filter((policy) => coversPolicy('outlook', ['mail.readwrite'], policy)), ['read_only', 'drafts_only', 'triage_actions']);
  assert.deepEqual(WRITE_POLICIES.filter((policy) => coversPolicy('gmail', [`${GOOGLE}readonly`, `${GOOGLE}compose`], policy)), ['read_only', 'drafts_only']);
  const check = (granted: string[], needed: 'read_only' | 'drafts_only', agreed: 'read_only' | 'gated_send') => checkScopes('outlook', granted, { needed, agreed }, createRedactor());
  check(['Mail.ReadWrite', 'Mail.Send'], 'read_only', 'gated_send');
  assert.throws(() => check(['Mail.ReadWrite', 'Mail.Send'], 'drafts_only', 'read_only'), { code: 'oauth_scope_missing' });
  assert.throws(() => check(['Mail.ReadWrite', 'Files.Read'], 'read_only', 'gated_send'), { code: 'oauth_scope_missing' });
  assert.throws(() => check(['Mail.Read'], 'drafts_only', 'gated_send'), { code: 'oauth_scope_missing' });
});

test('raising asks first, logs in for wider scopes only, and a declined or partial login changes nothing', async (t) => {
  const { services, oauth, gmail, rows } = await gmailHome(t);
  const state = () => rows('SELECT write_policy, granted_policy, generation, credential_ref FROM accounts');
  const before = state();
  const login = browser(oauth, gmail.address);
  await assert.rejects(services.accounts.setWritePolicy('a', 'drafts_only', { login }), { code: 'invalid_input' });
  await assert.rejects(services.accounts.setWritePolicy('a', 'drafts_only', { login, confirm: yes('b') }), { code: 'invalid_input' });
  await assert.rejects(services.accounts.setWritePolicy('a', 'drafts_only', { confirm: yes('a') }), { code: 'invalid_input' });
  await assert.rejects(services.accounts.setWritePolicy('a', 'drafts_only', { login: browser(oauth, gmail.address, `${GOOGLE}readonly`), confirm: yes('a') }), { code: 'oauth_scope_missing' });
  assert.deepEqual(state(), before);

  const raised = await services.accounts.setWritePolicy('a', 'triage_actions', { login, confirm: yes('a') });
  assert.deepEqual(raised, { from: 'read_only', to: 'triage_actions', folders: {}, missingFolders: [], tokenIsWider: false });
  // Google has the same scope for both levels, so nobody logs in again.
  await services.accounts.setWritePolicy('a', 'gated_send', { confirm: yes('a') });
  const lowered = await services.accounts.setWritePolicy('a', 'read_only');
  assert.equal(lowered.tokenIsWider, true);
  assert.deepEqual([services.accounts.writeSettings('a').policy, services.accounts.writeSettings('a').grantedPolicy], ['read_only', 'gated_send']);
  // A wider answer keeps the account working, and `reauth` narrows it.
  await services.accounts.reauth('a', login);
  assert.equal(services.accounts.writeSettings('a').grantedPolicy, 'read_only');
});

test('a policy that is set while the browser is open wins over the login that raises it', async (t) => {
  const { services, oauth, graph } = await graphHome(t);
  const login = browser(oauth, graph.address, undefined, () => { void services.accounts.setWritePolicy('a', 'read_only'); });
  await assert.rejects(services.accounts.setWritePolicy('a', 'gated_send', { login, confirm: yes('a') }), { code: 'conflict' });
  assert.equal(services.accounts.writeSettings('a').policy, 'read_only');
});

test('for IMAP the folders come from the flags of the server, never from a name, and what the user set stays', async (t) => {
  const { services, server } = await imapHome(t);
  server.mailbox('Bin').specialUse = '\\Trash';
  server.mailbox('Spam-Verdacht').specialUse = '\\Junk';
  for (const name of ['Archive', 'Sent', 'Drafts', 'Trash']) server.mailbox(name);
  await services.accounts.setFolder('a', 'archive', 'Kept/2026');
  await assert.rejects(services.accounts.setFolder('a', 'sent', null), { code: 'mailbox_missing' });
  await assert.rejects(services.accounts.setWritePolicy('a', 'gated_send', { confirm: yes('a') }), (e: Error) => /set-smtp/.test(e.message));
  const change = await services.accounts.setWritePolicy('a', 'triage_actions', { confirm: yes('a') });
  const folders = { archive: { path: 'Kept/2026', origin: 'user' }, junk: { path: 'Spam-Verdacht', origin: 'server' }, trash: { path: 'Bin', origin: 'server' } };
  assert.deepEqual([change.folders, change.missingFolders], [folders, ['drafts', 'sent']]);
  assert.deepEqual(services.accounts.writeSettings('a').folders, folders);
  assert.deepEqual([...new Set(server.commands.map((c) => c.name))].filter((name) => !['CAPABILITY', 'LOGIN', 'ID', 'NAMESPACE', 'LIST', 'LSUB', 'LOGOUT'].includes(name)), []);
});

test('lowering ends what the new policy does not cover, and raising again revives nothing', async (t) => {
  const { services, db, rows, server } = await imapHome(t);
  await services.accounts.setWritePolicy('a', 'triage_actions', { confirm: yes('a') });
  const request = (action: 'archive' | 'kenotex_todo') => immediate(db, () => insertRequest(db, {
    id: randomUUID(), account_id: 'a', action, actor: 'cli', target_message_id: null, target_key: null, recipients_json: '[]', subject: null, content_json: '{}', created_at: 1, expires_at: Number.MAX_SAFE_INTEGER,
  }));
  request('archive'); request('kenotex_todo');
  db.exec("INSERT INTO rules (position, name, match_json, action_json) VALUES (1, 'r', '{}', '{}')");
  immediate(db, () => queueOperation(db, 'daemon', { accountId: 'a', kind: 'archive', params: {}, rule: { id: 1, authorization: 'x' } }, 1));
  await services.accounts.setWritePolicy('a', 'drafts_only');
  await services.accounts.setWritePolicy('a', 'triage_actions', { confirm: yes('a') });
  assert.deepEqual(rows("SELECT r.action, coalesce(d.decision, '-') FROM approval_requests r LEFT JOIN approval_decisions d ON d.request_id = r.id ORDER BY 1"), ['archive rejected', 'kenotex_todo -']);
  assert.deepEqual(rows('SELECT state, outcome FROM operations'), ['failed failed:write_not_allowed']);
  assert.deepEqual(rows("SELECT event, outcome FROM audit_log WHERE outcome IS NOT NULL ORDER BY id"), ['operation.finished failed:write_not_allowed', 'approval.rejected policy']);
  assert.equal(services.audit.verify().ok, true);
  assert.equal(server.count('SELECT'), 0);
});

test('an acting rule needs its name typed, and any other change of the rule ends its work', async (t) => {
  const { services, db, rows } = await imapHome(t);
  const rule = { name: 'File invoices', match: { from_domain: 'shop.test' }, action: { archive: true as const } };
  assert.throws(() => services.rules.add(rule), { code: 'invalid_input' });
  await assert.rejects(services.rules.addConfirmed(rule, yes('y')), { code: 'invalid_input' });
  for (const match of [{ category: 'work' as const }, { min_thread_severity: 'urgent' as const }]) await assert.rejects(services.rules.addConfirmed({ ...rule, match }, yes(rule.name)), { code: 'invalid_input' });
  await assert.rejects(services.rules.addConfirmed({ ...rule, action: { send: true } as never }, yes(rule.name)), { code: 'invalid_input' });
  let asked = '';
  const id = await services.rules.addConfirmed(rule, async ({ text }) => { asked = text; return rule.name; });
  assert.match(asked, /"from_domain":"shop.test"[\s\S]*"archive":true/);
  const authorization = () => rows("SELECT coalesce(authorization, '-') FROM rules")[0]!;
  const first = authorization();
  assert.notEqual(first, '-');
  const queue = () => immediate(db, () => queueOperation(db, 'daemon', { accountId: 'a', kind: 'archive', params: {}, rule: { id: Number(id), authorization: authorization() } }, 1));
  queue();
  services.rules.setEnabled(id, false);
  assert.deepEqual(rows('SELECT state FROM operations'), ['failed']);
  assert.throws(() => services.rules.setEnabled(id, true), { code: 'invalid_input' });
  await services.rules.enableConfirmed(id, yes(rule.name));
  assert.ok(![first, '-'].includes(authorization()));
  // A command of the previous version knows no authorization.
  db.exec('UPDATE rules SET enabled = 0; UPDATE rules SET enabled = 1');
  assert.equal(authorization(), '-');
});

test('a refresh whose answer names no scopes holds those it asked for, so a policy that is raised again needs a login', async (t) => {
  const refreshed = async (f: Awaited<ReturnType<typeof graphHome>> | Awaited<ReturnType<typeof gmailHome>>, mailbox: string) => {
    await f.services.accounts.setWritePolicy('a', 'gated_send', { login: browser(f.oauth, mailbox), confirm: yes('a') });
    await f.services.accounts.setWritePolicy('a', 'read_only');
    f.oauth.answer = { scope: null };
    await f.clock.jump(60 * 60_000);
    await f.services.accounts.test('a');
    assert.equal(f.oauth.tokenRequests('refresh_token').length, 1);
    return f.services.accounts.setWritePolicy('a', 'triage_actions', { confirm: yes('a') });
  };
  const outlook = await graphHome(t);
  await assert.rejects(refreshed(outlook, outlook.graph.address), { code: 'invalid_input' });
  // Google is asked for none, so the token keeps what the login gave.
  const google = await gmailHome(t);
  assert.equal((await refreshed(google, google.gmail.address)).to, 'triage_actions');
});

test('a rule that could never act is refused when it is added, and one that can is stored as it will act', async (t) => {
  const { services, rows } = await imapHome(t);
  const add = (action: object, match: object = { subject_contains: 'x' }) => services.rules.addConfirmed({ name: 'r', match, action: action as never }, yes('r'));
  const forward = (to: string[], intent = 'For you') => ({ draft: { kind: 'forward', intent, to } });
  for (const bad of [forward(['Ann <ann@shop.test>']), forward(['ann']), forward(['ann@shop.test', 'b@']), forward(['ann@shop.test'], ' \u200b\n'), { draft: { kind: 'reply', intent: '  ' } }, { apply_label: ' \u200b ' }]) {
    await assert.rejects(add(bad), { code: 'invalid_input' }, JSON.stringify(bad));
  }
  await assert.rejects(add({ apply_label: 'two words' }, { account_id: 'a' }), { code: 'invalid_input' });
  assert.deepEqual(rows('SELECT count(*) FROM rules'), ['0']);
  await add(forward(['Ann@Shop.TEST', 'ann@shop.test']));
  await add({ apply_label: ' two words ' });
  await add({ apply_label: 'two words' }, { account_id: 'later' });
  await add({ apply_label: 'Bills' }, { account_id: 'a' });
  services.rules.add({ name: 'plain', match: { account_id: 'a' }, action: { mute: true } });
  assert.deepEqual(rows('SELECT action_json FROM rules ORDER BY id'), [
    '{"draft":{"kind":"forward","intent":"For you","to":["Ann@shop.test"]}}', '{"apply_label":"two words"}', '{"apply_label":"two words"}', '{"apply_label":"Bills"}', '{"mute":true}',
  ]);
  const gmail = await gmailHome(t);
  await assert.rejects(gmail.services.rules.addConfirmed({ name: 'r', match: { account_id: 'a' }, action: { apply_label: 'Spam' } }, yes('r')), { code: 'invalid_input' });
});
