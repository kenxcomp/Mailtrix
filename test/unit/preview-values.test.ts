import assert from 'node:assert/strict';
import test from 'node:test';
import { previewText } from '../../src/approval/preview.ts';
import type { RequestContent } from '../../src/approval/content.ts';
import { requestPreview, rulePreview, sectionPreview } from '../../src/chat/preview.ts';
import { shown } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

/** Each looks like the first one, or like nothing at all, where a preview cleans it. */
const VALUES = ['Old mail', 'Old  mail', 'Old mail ', ' Old mail', 'Old\tmail', 'Old\u00a0mail', 'Old\u2003mail', 'Old\u2800mail', 'Old\u3164mail', 'Old \u200bmail', 'Old \u202email', 'Old mail\ufe0f', 'Old mail\ue000', 'Old\nmail', 'Old \u27e8U+200B\u27e9mail'];
const account = { id: 'a', address: 'me@corp.test' };

const imap = (mailbox: string, destination: string) => ({ target: { provider: 'imap' as const, locations: [{ mailbox, uidValidity: '1', uid: 1 }], destination }, mailboxes: [mailbox], warnings: [] });
const mail = (over: { subject?: string; folder?: string; filename?: string }) => ({
  action: 'send', subject: over.subject ?? 's', recipients: [{ address: 'x@y.test', field: 'to', origin: 'user' }],
  content: { from: account.address, text: 'Hello', sent_copy: 'append', sent_folder: over.folder ?? 'Sent', attachments: [{ filename: over.filename ?? 'f', mime_type: 'text/plain', size: 1, sha256: 'a'.repeat(64), origin: 'file' }] },
}) as unknown as RequestContent;
/** Everything that takes effect once somebody confirms, by what it is. */
const REQUESTS: Record<string, (value: string) => RequestContent> = {
  'folder of a move': (value) => ({ action: 'move', content: imap('INBOX', value) }) as unknown as RequestContent,
  'folder of the archive': (value) => ({ action: 'archive', content: imap('INBOX', value) }) as unknown as RequestContent,
  'mailbox where it is': (value) => ({ action: 'move', content: imap(value, 'Kept') }) as unknown as RequestContent,
  label: (value) => ({ action: 'label', content: { ...imap('INBOX', 'x'), label: value } }) as unknown as RequestContent,
  subject: (subject) => mail({ subject }), 'folder of the Sent copy': (folder) => mail({ folder }), 'name of a file': (filename) => mail({ filename }),
};

const inChat = (request: RequestContent) => shown(requestPreview(account, [{ request, source: null, warnings: [], body: { own: { text: 'Hello', spans: [] }, rest: '' } }]));
const atTerminal = (request: RequestContent) => previewText({ request, id: 'r', account, actor: 'chat', state: 'pending', createdAt: 0, expiresAt: 1, source: null, warnings: [], payloadSha256: 'a' });
const areDistinct = (render: (value: string) => string, about: string) => {
  const all = VALUES.map(render);
  assert.equal(new Set(all).size, VALUES.length, about);
  for (const text of all) assert.doesNotMatch(text, /[\t\u00a0\u2003\u2800\u3164\u200b\u202e\ufe0f\ue000]/, about);
};

test('two values that are not the same never look the same where they are confirmed', () => {
  for (const [name, make] of Object.entries(REQUESTS)) {
    areDistinct((value) => inChat(make(value)), `${name} in a chat`);
    areDistinct((value) => atTerminal(make(value)), `${name} at the terminal`);
  }
  areDistinct((value) => shown(sectionPreview(account, { name: 'n', sender: null }, 'x', value)), 'section');
  areDistinct((value) => shown(rulePreview(account, 'rule_add', { id: null, name: value, match: { account_id: 'a' }, action: { archive: true } }, null)), 'name of a rule');
  areDistinct((value) => shown(rulePreview(account, 'rule_add', { id: null, name: 'r', match: { account_id: 'a' }, action: { move_to: value } }, null)), 'folder of a rule');
});

test('a rule is asked for as it is stored, and one that changed by a blank meanwhile is not enabled', async (t) => {
  const f = hubHome(t);
  const asked: string[] = [];
  const add = (folder: string) => f.services.rules.addConfirmed({ name: 'r', match: { account_id: 'a', from_address: 'x@y.test' }, action: { move_to: folder } }, async ({ text }) => { asked.push(text); return 'r'; });
  const id = await add('Old mail');
  await add('Old  mail');
  assert.match(asked[0]!, /"move_to":"Old mail"/);
  assert.match(asked[1]!, /"move_to":"Old {2}mail"/);
  f.services.rules.setEnabled(id, false);
  await assert.rejects(f.services.rules.enableConfirmed(id, async () => { f.db.prepare("UPDATE rules SET action_json = replace(action_json, 'Old mail', 'Old  mail') WHERE id = ?").run(id); return 'r'; }), { code: 'conflict' });
});
