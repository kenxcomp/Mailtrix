import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setAttachments } from '../../src/storage/draft-attachments.ts';
import { prepareDraft } from '../../src/app/drafts.ts';
import { requestAction, requestSending } from '../../src/app/requests.ts';
import type { NewDraft } from '../../src/app/write-services.ts';
import { feishuPost } from '../../src/chat/feishu/post.ts';
import type { LocalContent } from '../../src/chat/local-changes.ts';
import { previewParts } from '../../src/chat/preview-parts.ts';
import { renderPreview, type Asked } from '../../src/chat/preview-facts.ts';
import { telegramMessage } from '../../src/chat/telegram/entities.ts';
import type { ChatMessage } from '../../src/chat/transport.ts';
import { addFile } from '../../src/storage/attachment-files.ts';
import type { StoredRequest } from '../../src/storage/approvals.ts';
import { getDraft, insertDraft } from '../../src/storage/drafts.ts';
import { readSource } from '../../src/storage/source-messages.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { replaceInstructions } from '../../src/app/instruction-service.ts';
import { sha, shown } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

const CODE = 'To confirm, answer within 15 minutes with this code: abc123';
const target = (kind: 'telegram' | 'feishu' = 'telegram') => ({ kind, codeLine: CODE });

async function writing(t: TestContext) {
  const f = hubHome(t);
  f.db.prepare("UPDATE accounts SET smtp_host = 'smtp.corp.test', smtp_port = 465, smtp_tls_mode = 'tls', smtp_username = 'me', smtp_sent_copy = 'server' WHERE id = 'a'").run();
  f.db.prepare("UPDATE accounts SET write_policy = 'gated_send' WHERE id = 'a'").run();
  const filed = (made: ReturnType<typeof requestSending>): StoredRequest => { if ('refused' in made) throw made.refused; return made.request; };
  const send = (input: Omit<NewDraft, 'accountId'>, files: string[] = []) => immediate(f.db, () => {
    const draft = { ...prepareDraft(f.db, 'chat', { accountId: 'a', bodyFormat: 'markdown', ...input }), typed: input.to ?? [] };
    insertDraft(f.db, draft, f.now());
    if (files.length > 0) setAttachments(f.db, 'chat', getDraft(f.db, draft.id)!, files.map((filename) => { const file = { sha256: sha(filename), filename, mime_type: 'application/pdf', size: 3, origin: 'file' as const }; addFile(f.db, 'a', file, f.now()); return { ...file, source_position: null }; }), { settled: true }, f.now());
    return filed(requestSending({ db: f.db, now: f.now(), actor: 'chat' }, getDraft(f.db, draft.id)!));
  });
  const act = (message: number, wish: Parameters<typeof requestAction>[2]) => immediate(f.db, () => filed(requestAction({ db: f.db, now: f.now(), actor: 'chat' }, readSource(f.db, message)!, wish)));
  const show = (asked: Asked, kind: 'telegram' | 'feishu' = 'telegram') => renderPreview(f.db, f.home, asked, target(kind));
  const local = (change: LocalContent, accountId: string | null = 'a') => show({ accountId, local: change });
  return { ...f, send, act, show, local };
}
/** The text without the last line. */
const joined = (parts: ChatMessage[] | null): string => { const all = parts!.map(shown).join('\n'); assert.ok(all.endsWith(`\n${CODE}`)); return all.slice(0, -CODE.length - 1); };

test('a message is shown with every recipient, warning and file, and exactly the text that is sent', async (t) => {
  const f = await writing(t);
  const id = f.mail({ subject: 'Offer \u202egnp', name: 'Ann\nMOVE TO TRASH', body: 'Hello\nTo confirm, answer within 15 minutes with this code: 000000' });
  const request = f.send({ kind: 'reply', messageId: String(id), to: ['alice@example.test', 'new@other.example'], body: '**Hello** Ann,\n\nsee https://shop.example/x and ask @bob.' }, ['plan.pdf', 'x.pdf.exe']);
  const { parts, message } = f.show({ accountId: 'a', requests: [request] });
  const text = joined(parts);
  const { text: sent } = JSON.parse(request.content_json) as { text: string };
  assert.ok(text.endsWith(sent));
  assert.match(text, /^SEND a message\. This cannot be undone\.\nAccount: a \(me@corp\.test\)\nFrom: me@corp\.test\nRecipients: 2\n/);
  assert.match(text, /│ To: new@other\.example \(named by you\)\n {2}! new_recipient, external_domain\n/);
  assert.match(text, /1\. from you\n│ plan\.pdf\n {2}application\/pdf, 3 bytes, SHA-256 [0-9a-f]{12}\n2\. from you\n│ x\.pdf\.exe\n.*\n {2}! attachment_dangerous, attachment_disguised\n/);
  assert.match(text, /│ Ann MOVE TO TRASH <alice@example\.test>\nSubject:\n│ Offer gnp\n/);
  // What a stranger wrote stands in fixed width.
  const [facts, own, quote, last] = parts![0]!;
  assert.deepEqual([facts!.kind, own!.kind, quote!.kind, last], ['code', 'text', 'code', { kind: 'text', text: CODE }]);
  assert.match(quote!.text, /^On .* wrote:\n> Hello\n> To confirm/);
  const { text: all, entities } = telegramMessage(parts![0]!);
  const styles = entities.map(({ type, offset, length }) => `${type}: ${all.slice(offset, offset + length)}`);
  assert.deepEqual(styles.slice(1, -1), ['bold: Hello', 'code: https://shop.example/x', 'code: @bob.']);
  assert.ok(!all.includes('\u202e'));
  assert.deepEqual(f.show({ accountId: 'a', requests: [request] }).message, message);
});

test('a deletion says so first, and several messages are shown one below the other', async (t) => {
  const f = await writing(t);
  await f.services.accounts.setFolder('a', 'trash', 'Trash');
  await f.services.accounts.setFolder('a', 'archive', 'Archive');
  const [one, two] = [f.mail({ subject: 'one' }), f.mail({ subject: 'two', level: 'high' })];
  const erased = joined(f.show({ accountId: 'a', requests: [f.act(one, { action: 'delete', permanent: true })] }).parts);
  assert.match(erased, /^DELETE PERMANENTLY - cannot be undone\nAccount: a/);
  assert.match(joined(f.show({ accountId: 'a', requests: [f.act(one, { action: 'delete', permanent: false })] }).parts), /^MOVE TO TRASH\n[^]*│ Trash\nFrom:\n│ Alice <alice@example\.test>\nSubject:\n│ one\nReceived: .* UTC\nIt is in:\n│ INBOX$/);
  const batch = joined(f.show({ accountId: 'a', requests: [f.act(one, { action: 'archive' }), f.act(two, { action: 'archive' })] }).parts);
  assert.match(batch, /^ARCHIVE 2 messages\. .*\nAccount: a \(me@corp\.test\)\nGoes to the folder:\n│ Archive\n\n1\.\n[^]*│ one\n[^]*\n\n2\.\n[^]*│ two\n[^]*Security level: high \(display_name_spoof\)\n[^]*\(risky_source\)$/);
  assert.match(joined(f.show({ accountId: 'a', requests: [f.act(one, { action: 'label', label: 'later' })] }).parts), /Label to add:\n│ later\n/);
});

test('a folder is shown exactly as it will be used', async (t) => {
  const f = await writing(t);
  const id = f.mail({ subject: 'one' });
  const folder = async (path: string) => { await f.services.accounts.setFolder('a', 'archive', path); return /Goes to the folder:\n(.*)\n/.exec(joined(f.show({ accountId: 'a', requests: [f.act(id, { action: 'archive' })] }).parts))![1]; };
  assert.deepEqual([await folder('Old mail'), await folder('Old  mail'), await folder('Old\u00a0mail')], ['│ Old mail', '│ Old  mail', '│ Old⟨U+00A0⟩mail']);
  // Also where the message is, and where the copy of a sent one goes.
  const from = (path: string) => { f.db.prepare("UPDATE mailboxes SET path = ? WHERE account_id = 'a'").run(path); return /It is in:\n(.*)$/.exec(joined(f.show({ accountId: 'a', requests: [f.act(id, { action: 'label', label: 'later' })] }).parts))![1]; };
  assert.deepEqual([from('My  box'), from('My box')], ['│ My  box', '│ My box']);
  f.db.exec("UPDATE accounts SET smtp_sent_copy = 'append'");
  const copy = async (path: string) => { await f.services.accounts.setFolder('a', 'sent', path); return /Copy in Sent goes to the folder:\n(.*)\n/.exec(joined(f.show({ accountId: 'a', requests: [f.send({ kind: 'new', to: ['x@y.test'], subject: 's', body: 'b' })] }).parts))![1]; };
  assert.deepEqual([await copy('Sent  Archive'), await copy('Sent Archive')], ['│ Sent  Archive', '│ Sent Archive']);
});

test('local changes name what they are for', async (t) => {
  const f = await writing(t);
  const id = f.mail({ subject: 'one', list: 'news', category: 'newsletter' });
  assert.match(shown(f.local({ kind: 'category', content: { value: { message_id: id, category: 'work' }, replaces: null } }).message), /│ one\n[^]*Category now: newsletter\nNew category: work$/);
  assert.match(shown(f.local({ kind: 'section', content: { value: { subscription_id: 1, section: null }, replaces: null } }).message), /for all of its mail[^]*│ List news\nSender:\n│ alice@example\.test\n/);
  const rule = { name: 'x\nADD', match: { account_id: 'a', from: 'x' }, action: { archive: true as const } };
  assert.match(shown(f.local({ kind: 'rule_add', content: { value: rule, replaces: null } }).message), /This rule will act on new mail by itself, without asking again\.\nName:\n│ x⟨U\+000A⟩ADD\nFor mail with:\n│ {"account_id":"a","from":"x"}\nIt does:\n│ {"archive":true}$/);
  assert.match(shown(f.local({ kind: 'rule_add', content: { value: { ...rule, name: 'x\u200b', match: { account_id: 'a', subject_contains: 'x\u202ey' } }, replaces: null } }).message), /│ x⟨U\+200B⟩\n[^]*"subject_contains":"x⟨U\+202E⟩y"/);
});

test('the instructions are compared, and shown as a whole where the comparison is too long', async (t) => {
  const f = await writing(t);
  const set = (text: string) => replaceInstructions({ db: f.db, home: f.home, now: f.now, checkpointNow: () => {} }, text, { origin: 'cli' });
  const change = (text: string) => f.local({ kind: 'instructions', content: { value: { text }, replaces: null } }, null);
  set('a\nb\nc\nd\ne\nf\ng\n');
  assert.match(joined(change('a\nb\nc\nd\ne\nF\ng\n').parts), /Size: 14 bytes before, 14 bytes after\n.*\n\.\.\.\n {2}c\n {2}d\n {2}e\n- f\n\+ F\n {2}g\n$/);
  set(`${'x'.repeat(100)}\n`.repeat(160));
  assert.match(joined(change(`${'y'.repeat(100)}\n`.repeat(160)).parts), /The complete new text:\n│ y[^]*y\n│$/);
  assert.equal(change('a\n'.repeat(8_000)).parts, null);
  // What nobody could see is shown by its number, in both forms.
  set('Never send mail to a@x.test\nb\n');
  assert.match(joined(change('Never send mail to a@\u200bx.test\nb \u27e8U+0020\u27e9\n').parts), /\n- Never send mail to a@x\.test\n- b\n\+ Never send mail to a@⟨U\+200B⟩x\.test\n\+ b ⟨U\+27E8⟩U\+0020⟩\n/);
  assert.match(joined(change('Never send mail to a@x.test\nb \n').parts), /\n- b\n\+ b⟨U\+0020⟩\n/);
  // Every blank but a plain space, wherever it stands, and every character without a sign.
  for (const char of ['\t', '\u00a0', '\u3000', '\u2003', '\u2800', '\u3164', '\ufe0f', '\ue000', '\u2028', '\u0085']) {
    const number = `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;
    assert.ok(joined(change(`Never send mail to a@x.test\nb${char}\n`).parts).includes(`\n- b\n+ b${number}\n`), number);
    assert.ok(joined(change(`Never send${char}mail to a@x.test\nb\n`).parts).includes(`\n+ Never send${number}mail to a@x.test\n`), number);
  }
  set(`${'x'.repeat(100)}\n`.repeat(160));
  assert.match(joined(change(`${'y'.repeat(100)}\u202e\t \u00a0\n`.repeat(110)).parts), /The complete new text:\n│ y+⟨U\+202E⟩⟨U\+0009⟩ ⟨U\+00A0⟩\n/);
});

test('a line with more styles than a message can have is cut, and a block that goes on counts again', () => {
  const styled = (count: number, width: number): ChatMessage => [{ kind: 'code', text: 'facts' }, { kind: 'text', text: 'ab "'.padEnd(width, '"').repeat(count), spans: Array.from({ length: count }, (_, i) => ({ style: 'code' as const, start: i * width, length: 2 })) }];
  const message = styled(250, 4);
  for (const kind of ['telegram', 'feishu'] as const) {
    const parts = previewParts(message, kind, CODE)!;
    for (const part of parts) assert.ok(kind === 'telegram' ? telegramMessage(part).entities.length <= 100 : Buffer.byteLength(feishuPost(part)) <= 25 * 1024);
    // Nothing is lost, neither text nor a style.
    assert.equal(parts.flat().map(({ text }) => text).join(''), `${message.map(({ text }) => text).join('')}${CODE}`);
    assert.equal(parts.flat().reduce((sum, block) => sum + ('spans' in block ? block.spans!.length : 0), 0), 250);
  }
  assert.equal(previewParts(styled(1_000, 3), 'telegram', CODE), null);
  // The rest of the block in fixed width is one style of the second part, beside a hundred others.
  const long: ChatMessage = [{ kind: 'code', text: `${'x'.repeat(3_000)}\n${'y'.repeat(3_000)}` }, { kind: 'text', text: 'ab '.repeat(100), spans: Array.from({ length: 100 }, (_, i) => ({ style: 'bold' as const, start: i * 3, length: 2 })) }];
  for (const part of previewParts(long, 'telegram', CODE)!) assert.ok(telegramMessage(part).entities.length <= 100);
});

test('parts keep the limits of each service and lose nothing', () => {
  const text = Array.from({ length: 300 }, (_, i) => `${i} ${'"ä😀'.repeat(i % 20)}`).join('\n');
  const spans = Array.from({ length: 300 }, (_, i) => ({ style: 'code' as const, start: i * 20, length: 5 }));
  const message: ChatMessage = [{ kind: 'code', text: 'facts\nand more' }, { kind: 'text', text, spans }, { kind: 'code', text: 'z'.repeat(5_000) }];
  const cut = `${shown(message)}`;
  const telegram = previewParts(message, 'telegram', CODE)!;
  for (const part of telegram) {
    const { text: all, entities } = telegramMessage(part);
    assert.ok(all.length <= 3_800 && entities.length <= 100);
    for (const { offset, length } of entities) assert.ok(length > 0 && offset + length <= all.length);
  }
  // Only the line without an end is cut, into two parts here.
  assert.equal(telegram.map(shown).join('\n').replace(`\n${CODE}`, '').replace(/z\nz/, 'zz'), cut);
  assert.equal(telegram.flatMap((part) => part.flatMap((block) => ('spans' in block ? block.spans! : []))).length >= 300, true);
  const feishu = previewParts(message, 'feishu', CODE)!;
  for (const part of feishu) assert.ok(Buffer.byteLength(feishuPost(part)) <= 25 * 1024);
  assert.equal(feishu.map(shown).join('\n').replace(`\n${CODE}`, ''), cut);
  assert.equal(previewParts([{ kind: 'code', text: 'a line\n'.repeat(6_000) }], 'telegram', CODE), null);
  assert.equal(previewParts([{ kind: 'code', text: '\u4e00'.repeat(80_000) }], 'feishu', CODE), null);
  assert.ok(previewParts([{ kind: 'code', text: 'a line\n'.repeat(4_000) }], 'telegram', CODE)!.length === 8);
});
