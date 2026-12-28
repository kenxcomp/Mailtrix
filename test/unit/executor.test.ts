import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { execute, type ExecutorDeps } from '../../src/actions/executor.ts';
import { PartialChange } from '../../src/actions/ports.ts';
import type { Work } from '../../src/actions/work.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { Dispatch, MailWriter } from '../../src/domain/ports.ts';
import { getAccount, insertAccount } from '../../src/storage/accounts.ts';
import { approveRequest, getRequest, insertRequest } from '../../src/storage/approvals.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { endOperationsAbove, getOperation, queueOperation, startApproved, type Operation } from '../../src/storage/operations.ts';
import { authorizeRule, insertRule } from '../../src/storage/rulebook.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { readWriteSettings } from '../../src/storage/write-settings.ts';
import { tempDir } from '../support/system.ts';

const TARGET = { provider: 'imap' as const, locations: [{ mailbox: 'INBOX', uidValidity: '1', uid: 1 }], destination: 'Archive' };
const WORK: Work = { kind: 'archive', target: TARGET };
const NOW = Date.UTC(2026, 5, 15);

function setup(t: TestContext) {
  const home = prepareHome(join(tempDir(t), 'home'));
  const db = openDatabase(home, 'readwrite');
  t.after(() => db.close());
  db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('ref', 'imap', 'active', 0)");
  insertAccount(db, {
    id: 'a', generation: 'g1', credentialRef: 'ref', label: 'a', address: 'me@corp.test', pollSeconds: 60, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
    provider: 'imap', host: 'h', port: 1, tlsMode: 'tls', trustedCertPem: null, username: 'u',
  }, ['INBOX'], 0);
  db.exec("UPDATE accounts SET write_policy = 'gated_send'");
  const clock = { now: NOW };

  const approved = () => immediate(db, () => {
    const request = insertRequest(db, {
      id: randomUUID(), account_id: 'a', action: 'archive', actor: 'cli', target_message_id: null, target_key: null, recipients_json: '[]', subject: null,
      content_json: JSON.stringify({ target: TARGET, mailboxes: ['INBOX'], warnings: [] }), created_at: NOW, expires_at: NOW + 1000,
    });
    approveRequest(db, 'cli', request, NOW);
    return { op: startApproved(db, { accountId: 'a', kind: 'archive', params: null, approvalId: request.id, claim: 'c1', claimedUntil: NOW + LIMITS.operationClaimMs }, NOW), sha: request.payload_sha256 };
  });
  const byRule = () => immediate(db, () => {
    const id = insertRule(db, { name: `r${randomUUID()}`, match: {}, action: { archive: true } });
    authorizeRule(db, id, 'auth');
    const op = queueOperation(db, 'daemon', { accountId: 'a', kind: 'archive', params: { target: TARGET }, rule: { id, authorization: 'auth' } }, NOW);
    db.prepare("UPDATE operations SET state = 'running', claim = 'c1', claimed_until = ?, attempts = attempts + 1 WHERE id = ?").run(NOW + LIMITS.quarantineClaimMs, op);
    return { op: getOperation(db, op)!, sha: null };
  });

  let changes = 0;
  /** `archive` of a writer that changes something after each dispatch. */
  const run = ({ op, sha }: { op: Operation; sha: string | null }, archive: (dispatch: Dispatch, change: () => void, signal: AbortSignal) => Promise<'done' | 'already_done' | 'gone'>, more: Partial<ExecutorDeps> = {}) => {
    const deps: ExecutorDeps = {
      home, db, actor: op.approvalId === null ? 'daemon' : 'cli', now: () => clock.now, checkpoint: async () => {}, timeoutMs: 60_000, kenotex: { create: async () => {} },
      writers: { connect: (_account, _settings, signal) => ({ archive: (_target: unknown, dispatch: Dispatch) => archive(dispatch, () => { changes += 1; }, signal), close: async () => {} }) as unknown as MailWriter }, ...more,
    };
    return execute(deps, { op: { ...op, claim: op.claim! }, generation: 'g1', kenotexRevision: null, payloadSha256: sha }, WORK, getAccount(db, 'a')!, readWriteSettings(db, 'a'));
  };
  const rows = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row).join(' '));
  return { db, clock, approved, byRule, run, rows, changes: () => changes, log: () => rows("SELECT event, coalesce(outcome, '-') FROM audit_log WHERE event LIKE 'operation.%' ORDER BY id") };
}

const once = async (dispatch: Dispatch, change: () => void) => { await dispatch(); change(); return 'done' as const; };

test('every end of a writer gets the state it deserves', async (t) => {
  const { approved, run, db } = setup(t);
  const after = (error: unknown) => async (dispatch: Dispatch) => { await dispatch(); throw error; };
  const cases: [Parameters<typeof run>[1], string, string][] = [
    [once, 'done', 'done'],
    [async () => 'already_done', 'done', 'already_done'],
    [async () => 'gone', 'failed', 'gone'],
    [async () => { throw new MailtrixError('auth_failed'); }, 'failed', 'failed:auth_failed'],
    [async () => { throw new TypeError('bug'); }, 'failed', 'failed:protocol_error'],
    [after(new MailtrixError('rate_limited')), 'failed', 'failed:rate_limited'],
    [after(new MailtrixError('outcome_unknown')), 'unknown', 'unknown'],
    [after(new TypeError('bug')), 'unknown', 'unknown'],
    [after(new PartialChange()), 'unknown', 'partial'],
    [async () => { throw new PartialChange(); }, 'unknown', 'partial'],
  ];
  for (const [archive, state, outcome] of cases) {
    const { op, sha } = approved();
    const result = await run({ op, sha }, archive);
    assert.deepEqual([result.state, result.outcome], [state, outcome]);
    assert.equal(getOperation(db, op.id)!.outcome, outcome);
  }
  assert.equal(verifyChain(db).brokenAt, null);
});

test('whatever changes before the first command is sent stops it, and the log says why', async (t) => {
  const { approved, run, db, clock, log, changes, rows } = setup(t);
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'approval_requests_no_update'").get()!['sql'] as string;
  const tamper = (sql: string) => () => { db.exec(`DROP TRIGGER approval_requests_no_update; PRAGMA foreign_keys = OFF; ${sql}; PRAGMA foreign_keys = ON; ${guard}`); };
  const cases: [() => void, string, string?][] = [
    [() => { db.exec("UPDATE accounts SET write_policy = 'drafts_only'"); }, 'failed:write_not_allowed'],
    [() => { db.exec("UPDATE accounts SET generation = 'g2'"); }, 'failed:conflict'],
    [() => { clock.now += 1000; }, 'failed:approval_invalid', 'expired'],
    [() => { clock.now += LIMITS.operationClaimMs; }, 'failed:timeout'],
    ...["id = '00000000-0000-0000-0000-000000000000'", "action = 'quarantine'", "actor = 'mcp'", 'target_message_id = 5', "target_key = 'k'", "recipients_json = '[1]'", "subject = 's'",
      "content_json = json_set(content_json, '$.target.destination', 'Elsewhere')", 'created_at = 0', 'expires_at = expires_at + 1', "payload_sha256 = lower(hex(zeroblob(32)))"]
      .map((change): [() => void, string, string] => [tamper(`UPDATE approval_requests SET ${change} WHERE created_at = ${NOW} AND id = (SELECT approval_id FROM operations WHERE state = 'running')`), 'failed:approval_invalid', 'altered']),
  ];
  for (const [change, outcome, refusal] of cases) {
    db.exec("UPDATE accounts SET write_policy = 'gated_send', generation = 'g1'");
    clock.now = NOW;
    const made = approved();
    const result = await run(made, once, { checkpoint: async (name) => { if (name === 'operation.before_dispatch') change(); } });
    assert.equal(result.outcome, outcome, String(change));
    assert.deepEqual(log().slice(-2), [`operation.refused ${outcome}`, `operation.finished ${outcome}`]);
    if (refusal) assert.equal(rows("SELECT json_extract(detail_json, '$.refusal') FROM audit_log WHERE event = 'operation.refused' ORDER BY id DESC LIMIT 1")[0], refusal);
  }
  assert.equal(changes(), 0);
});

test('an end made by somebody else stands, and only the log learns what really happened', async (t) => {
  const { approved, run, db, log, changes } = setup(t);
  const end = () => { db.exec("UPDATE operations SET state = 'failed', outcome = 'failed:write_not_allowed', finished_at = 1 WHERE state = 'running'"); };
  const stopped = await run(approved(), once, { checkpoint: async (name) => { if (name === 'operation.before_dispatch') end(); } });
  assert.deepEqual([stopped.outcome, changes(), log()], ['failed:write_not_allowed', 0, ['operation.refused failed:conflict']]);
  const late = await run(approved(), once, { checkpoint: async (name) => { if (name === 'operation.answered') db.exec("UPDATE operations SET state = 'unknown', outcome = 'unknown', finished_at = 1 WHERE state = 'running'"); } });
  assert.deepEqual([late.outcome, log().at(-1)], ['unknown', 'operation.finished done']);
  const gone = await run(approved(), once, { checkpoint: async (name) => { if (name === 'operation.answered') db.exec("DELETE FROM accounts WHERE id = 'a'"); } });
  assert.deepEqual([gone.outcome, log().at(-1)], ['done', 'operation.finished done']);
});

test('an approved operation that is stopped because its account is gone still has one end in the log', async (t) => {
  const { approved, run, db, log, rows, changes } = setup(t);
  const made = approved();
  const result = await run(made, once, { checkpoint: async (name) => { if (name === 'operation.before_dispatch') db.exec("DELETE FROM accounts WHERE id = 'a'"); } });
  assert.deepEqual([result.state, result.outcome, changes()], ['failed', 'failed:conflict', 0]);
  assert.deepEqual(log(), ['operation.refused failed:conflict', 'operation.finished failed:conflict']);
  assert.deepEqual(rows("SELECT account_id, approval_id FROM audit_log WHERE event = 'operation.finished'"), [`a ${made.op.approvalId}`]);
  assert.equal(verifyChain(db).brokenAt, null);
});

test('an end that was logged before the account went is not logged again', async (t) => {
  const { approved, run, db, log, changes } = setup(t);
  const withdraw = () => { endOperationsAbove(db, 'a', 'read_only', NOW); db.exec("DELETE FROM accounts WHERE id = 'a'"); };
  await run(approved(), once, { checkpoint: async (name) => { if (name === 'operation.before_dispatch') withdraw(); } });
  assert.deepEqual([changes(), log()], [0, ['operation.finished failed:write_not_allowed', 'operation.refused failed:conflict']]);
});

test('a process that dies at a checkpoint sends and stores nothing more', async (t) => {
  const { approved, run, db, changes, log } = setup(t);
  for (const [name, dispatched, changed] of [['operation.before_dispatch', false, 0], ['operation.dispatched', true, 0], ['operation.answered', true, 1]] as const) {
    const { op, sha } = approved();
    const before = { changes: changes(), log: log().length };
    await assert.rejects(run({ op, sha }, async (dispatch, change) => { await dispatch().catch(() => { throw new PartialChange(); }); change(); return 'done'; }, { checkpoint: async (at) => { if (at === name) throw new Error('killed'); } }), /killed/);
    const row = getOperation(db, op.id)!;
    assert.deepEqual([row.state, row.dispatchedAt !== null, changes() - before.changes, log().length - before.log], ['running', dispatched, changed, dispatched ? 1 : 0]);
    assert.equal(getRequest(db, op.approvalId!, NOW + LIMITS.operationClaimMs)!.status.outcome, dispatched ? 'unknown' : 'failed:timeout');
  }
});

test('the time limit ends a silent writer, and closes the way to a late change', async (t) => {
  const { approved, run, changes } = setup(t);
  let late: Promise<unknown> = Promise.resolve();
  const slow = (first: boolean) => async (dispatch: Dispatch, change: () => void, signal: AbortSignal) => {
    if (first) { await dispatch(); }
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    late = dispatch().then(change);
    late.catch(() => {});
    return new Promise<never>(() => {});
  };
  assert.equal((await run(approved(), slow(false), { timeoutMs: 20 })).outcome, 'failed:timeout');
  await assert.rejects(late, { code: 'timeout' });
  assert.equal((await run(approved(), slow(true), { timeoutMs: 20 })).outcome, 'unknown');
  await assert.rejects(late, { code: 'timeout' });
  assert.equal(changes(), 0);
});

test('work of a rule waits for another attempt after a certain failure, and needs its rule at every place', async (t) => {
  const { byRule, run, db, changes, log } = setup(t);
  const retry = { retryAt: () => NOW + 5 };
  const first = byRule();
  const failed = await run(first, async (dispatch) => { await dispatch(); throw new MailtrixError('network_error'); }, retry);
  assert.deepEqual([failed.state, getOperation(db, first.op.id)!.dispatchedAt, getOperation(db, first.op.id)!.notBefore], ['pending', null, NOW + 5]);
  db.prepare("UPDATE operations SET state = 'running', claim = 'c2', claimed_until = 1e15, attempts = ? WHERE id = ?").run(LIMITS.operationMaxAttempts, first.op.id);
  const last = await run({ op: getOperation(db, first.op.id)!, sha: null }, async () => { throw new MailtrixError('network_error'); }, retry);
  assert.deepEqual([last.state, last.outcome], ['failed', 'failed:network_error']);

  const second = byRule();
  const partial = await run(second, async (dispatch, change) => {
    await dispatch(); change();
    db.exec('UPDATE rules SET enabled = 0');
    await assert.rejects(dispatch(), { code: 'write_not_allowed' });
    throw new PartialChange();
  }, retry);
  assert.deepEqual([partial.state, partial.outcome, changes()], ['unknown', 'partial', 1]);
  assert.equal(log().filter((row) => row.startsWith('operation.started')).length, 2, 'a second dispatch writes no second row');
});
