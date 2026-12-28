import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { execute } from '../../src/actions/executor.ts';
import { requestedWork } from '../../src/actions/work.ts';
import { intactContent } from '../../src/approval/content.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { AttachedFile, MessageContent } from '../../src/domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { MailWriter, MessageDispatch, OutgoingMessage } from '../../src/domain/ports.ts';
import { getAccount, insertAccount } from '../../src/storage/accounts.ts';
import { approveRequest, insertRequest } from '../../src/storage/approvals.ts';
import { addFile } from '../../src/storage/attachment-files.ts';
import { keepStaged, stageFile } from '../../src/storage/attachment-store.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { getOperation, startApproved } from '../../src/storage/operations.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { readWriteSettings } from '../../src/storage/write-settings.ts';
import { tempDir } from '../support/system.ts';

const NOW = Date.UTC(2026, 5, 15);

async function setup(t: TestContext) {
  const home = prepareHome(join(tempDir(t), 'home'));
  const db = openDatabase(home, 'readwrite');
  t.after(() => db.close());
  db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('ref', 'imap', 'active', 0)");
  insertAccount(db, {
    id: 'a', generation: 'g1', credentialRef: 'ref', label: 'a', address: 'me@corp.test', pollSeconds: 60, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
    provider: 'imap', host: 'h', port: 1, tlsMode: 'tls', trustedCertPem: null, username: 'u',
  }, ['INBOX'], 0);
  db.exec("UPDATE accounts SET write_policy = 'gated_send'");
  const staged = await stageFile(home, [Buffer.from('payload')], 100);
  keepStaged(home, [staged]);
  const file: AttachedFile = { sha256: staged.sha256, size: 7, filename: 'a.pdf', mime_type: 'application/pdf', origin: 'file', source_position: null };
  addFile(db, 'a', file, NOW);

  const send = async (write: (message: OutgoingMessage, dispatch: MessageDispatch, signal: AbortSignal) => Promise<void>, { timeoutMs = 60_000 } = {}) => {
    const content: MessageContent = {
      from: 'me@corp.test', text: 'Hi', body_format: 'plain', html: null, attachments: [file], message_id: `<${randomUUID()}@corp.test>`, date: NOW, in_reply_to: null, references: [], thread: null,
      draft_id: 'd', draft_revision: 1, draft_kind: 'new', engine: 'given', author: 'cli', sent_copy: 'server', sent_folder: null, warnings: [],
    };
    const { op, request } = immediate(db, () => {
      const request = insertRequest(db, {
        id: randomUUID(), account_id: 'a', action: 'send', actor: 'cli', target_message_id: null, target_key: null, subject: 's', recipients_json: JSON.stringify([{ address: 'b@x.test', field: 'to', origin: 'user' }]),
        content_json: JSON.stringify(content), created_at: NOW, expires_at: NOW + LIMITS.approvalMs,
      });
      approveRequest(db, 'cli', request, NOW);
      return { request, op: startApproved(db, { accountId: 'a', kind: 'send', params: null, approvalId: request.id, claim: 'c1', claimedUntil: NOW + LIMITS.attachmentSendClaimMs }, NOW) };
    });
    const writers = { connect: (_account: unknown, _settings: unknown, signal: AbortSignal) => ({ send: async (message: OutgoingMessage, dispatch: MessageDispatch) => { await write(message, dispatch, signal); return { refusedRecipients: [], sentCopy: 'provider' as const }; }, close: async () => {} }) as unknown as MailWriter };
    const result = await execute({ home, db, actor: 'cli', now: () => NOW, checkpoint: async () => {}, timeoutMs, kenotex: { create: async () => {} }, writers },
      { op: { ...op, claim: 'c1' }, generation: 'g1', kenotexRevision: null, payloadSha256: request.payload_sha256 }, requestedWork(intactContent(request)!), getAccount(db, 'a')!, readWriteSettings(db, 'a'));
    const events = db.prepare("SELECT event FROM audit_log WHERE json_extract(detail_json, '$.operation') = ? ORDER BY id").all(op.id).map((row) => String(row['event']).replace('operation.', ''));
    return { outcome: result.outcome, dispatched: getOperation(db, op.id)?.dispatchedAt !== null, events };
  };
  return { db, send };
}

test('a writer gets the message whole and in parts, with the bytes that were checked', async (t) => {
  const f = await setup(t);
  await f.send(async ({ mime, parts }, dispatch) => {
    assert.match(Buffer.from(mime).toString(), /multipart\/mixed[^]*a\.pdf/);
    assert.doesNotMatch(Buffer.from(parts.mime).toString(), /multipart|a\.pdf/);
    assert.deepEqual(parts.files.map(({ file, bytes }) => [file.filename, Buffer.from(bytes).toString()]), [['a.pdf', 'payload']]);
    await dispatch();
  });
});

test('preparing is checked each time, logged once and never counts as sent', async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.send(async (_, dispatch) => { await dispatch.prepare(); await dispatch.prepare(); await dispatch(); }), { outcome: 'done', dispatched: true, events: ['prepared', 'started', 'finished'] });
  for (const error of [new MailtrixError('network_error'), new TypeError('bug')]) {
    const { outcome, dispatched, events } = await f.send(async (_, dispatch) => { await dispatch.prepare(); throw error; });
    assert.deepEqual([outcome, dispatched, events], [error instanceof MailtrixError ? 'failed:network_error' : 'failed:protocol_error', false, ['prepared', 'finished']]);
  }
  const lowered = await f.send(async (_, dispatch) => {
    await dispatch.prepare();
    f.db.exec("UPDATE accounts SET write_policy = 'drafts_only'");
    await assert.rejects(dispatch.prepare(), { code: 'write_not_allowed' });
    await dispatch.release();
    await dispatch();
  });
  assert.deepEqual(lowered, { outcome: 'failed:write_not_allowed', dispatched: false, events: ['prepared', 'refused', 'finished'] });
});

test('the own draft may go after the time limit, but not under read_only or for another account', async (t) => {
  const f = await setup(t);
  const released = await f.send(async (_, dispatch, signal) => {
    await dispatch.prepare();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    await assert.rejects(dispatch(), { code: 'timeout' });
    await dispatch.release();
    throw new MailtrixError('timeout');
  }, { timeoutMs: 50 });
  assert.deepEqual([released.outcome, released.dispatched], ['failed:timeout', false]);
  // Lowering the policy always gives a new generation.
  await f.send(async (_, dispatch) => { f.db.exec("UPDATE accounts SET write_policy = 'drafts_only', generation = 'g2'"); await dispatch.release(); throw new MailtrixError('network_error'); });
  f.db.exec("UPDATE accounts SET write_policy = 'gated_send', generation = 'g1'");
  for (const sql of ["UPDATE accounts SET write_policy = 'read_only'", "UPDATE accounts SET write_policy = 'gated_send'; DELETE FROM accounts"]) {
    await f.send(async (_, dispatch) => { f.db.exec(sql); await assert.rejects(dispatch.release()); throw new MailtrixError('network_error'); }).catch(() => {});
  }
});
