import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { tempDir } from '../support/system.ts';
import { imapHome } from './support.ts';

const refusal = (error: MailtrixError) => error.code === 'approval_invalid' && error.refusal === 'attachment';

async function setup(t: TestContext) {
  const f = await imapHome(t);
  f.db.exec("UPDATE accounts SET write_policy = 'gated_send', smtp_host = '127.0.0.1', smtp_port = 1, smtp_tls_mode = 'tls', smtp_username = 'u', smtp_sent_copy = 'server'");
  const dir = tempDir(t);
  const file = (name: string, text = name) => { const path = join(dir, name); writeFileSync(path, text); return path; };
  const draft = await f.services.drafts.create({ accountId: 'a', kind: 'new', to: ['bob@x.test'], subject: 'Hi', body: 'see **file**', bodyFormat: 'markdown' }, [file('run.exe', 'payload'), file('notes.txt', 'ok')]);
  const { approvalId } = f.services.drafts.send(draft.id);
  const stored = (index: number) => join(f.home, 'attachments', draft.attachments[index]!.sha256);
  const outcomes = () => f.rows("SELECT event, coalesce(outcome, '-') FROM audit_log WHERE event LIKE 'approval.%' OR event LIKE 'operation.%' ORDER BY id");
  return { ...f, file, draft, approvalId, stored, outcomes };
}

test('the preview names format, files, sizes and digests in both blocks', async (t) => {
  const f = await setup(t);
  const { text, html, warnings } = f.services.approvals.show(f.approvalId);
  const split = text.indexOf('=== CHECK');
  for (const block of [text.slice(0, split), text.slice(split)]) {
    for (const part of ['Format: Markdown', 'HTML part: ', 'The text shown is the plain part', 'Attachments: 2', '│ run.exe\n  application/octet-stream, 7 bytes, SHA-256 ', '│ notes.txt\n  text/plain, 2 bytes, SHA-256 ', ...f.draft.attachments.map(({ sha256 }) => sha256)]) assert.ok(block.includes(part), part);
  }
  assert.match(text.slice(0, split), /Text:\n│ see file\n/);
  assert.match(html!, /<strong>file<\/strong>/);
  assert.deepEqual(warnings.find(({ code }) => code === 'attachment_dangerous'), { code: 'attachment_dangerous', values: ['run.exe'] });
});

test('equal requests are one, and a change of the files or the format makes another', async (t) => {
  const f = await setup(t);
  assert.equal(f.services.drafts.send(f.draft.id).approvalId, f.approvalId);
  f.services.drafts.detach(f.draft.id, 1);
  const other = f.services.drafts.send(f.draft.id).approvalId;
  assert.notEqual(other, f.approvalId);
  assert.notEqual(f.services.approvals.show(other).payloadSha256.slice(0, 6), f.services.approvals.show(f.approvalId).payloadSha256.slice(0, 6));
  assert.match(f.services.approvals.show(f.approvalId).text, /Attachments: 2/, 'the first request keeps its own files');
});

test('a file that is missing or changed stops the approval before the code is asked for', async (t) => {
  const f = await setup(t);
  const never = async (): Promise<string> => { throw new Error('asked'); };
  writeFileSync(f.stored(0), 'paylaod');
  await assert.rejects(f.services.approvals.approve(f.approvalId, never), refusal);
  rmSync(f.stored(0));
  await assert.rejects(f.services.approvals.approve(f.approvalId, never), refusal);
  await f.services.drafts.attach(f.draft.id, [f.file('other name.exe', 'payload')]);
  await assert.rejects(f.services.approvals.approve(f.approvalId, never), /asked/, 'storing the same bytes again repairs it');
  f.services.drafts.discard(f.draft.id);
  f.db.exec("DELETE FROM attachment_files WHERE filename = 'run.exe'");
  await assert.rejects(f.services.approvals.approve(f.approvalId, never), refusal, 'the bytes are there, but the account has no right to them');
  assert.deepEqual(f.outcomes(), ['approval.requested -', ...Array(3).fill('approval.refused attachment')]);
});

test('a file that changes after the approval is not sent', async (t) => {
  const f = await setup(t);
  const result = await f.services.approvals.approve(f.approvalId, async ({ payloadSha256 }) => { writeFileSync(f.stored(1), 'KO'); return payloadSha256.slice(0, 6); });
  assert.deepEqual([result.state, result.outcome], ['failed', 'failed:attachment_unavailable']);
  assert.deepEqual(f.outcomes().slice(1), ['approval.approved -', 'operation.finished failed:attachment_unavailable']);
  assert.equal(f.rows('SELECT dispatched_at IS NULL, claimed_until - created_at FROM operations')[0], `1 ${20 * 60 * 1000}`);
});
