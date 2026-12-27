import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { styledBody } from '../../src/chat/styled-body.ts';
import { plainOf } from '../../src/compose/html.ts';
import { chatRig, chatTimeout, until, type ChatRig } from './chat-harness.ts';
import { digest } from './hub-harness.ts';

async function smtpReady(r: ChatRig) {
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  return smtp;
}

test('PREVIEW-01 rich preview spans use the outgoing plain text and UTF-16 positions', { timeout: 5_000 }, () => {
  const html = '<p>😀 <strong>Bold</strong> <em>Italic</em> <del>Struck</del> <code>Code</code></p><blockquote><p>Quoted</p></blockquote>';
  const { text, spans } = styledBody(html);
  assert.equal(text, plainOf(html));
  for (const [style, word] of [['bold', 'Bold'], ['italic', 'Italic'], ['strikethrough', 'Struck'], ['code', 'Code'], ['quote', 'Quoted']]) {
    assert.ok(spans.some((span) => span.style === style && text.slice(span.start, span.start + span.length).includes(word!)), style);
  }
});

for (const transport of ['telegram', 'feishu'] as const) {
  test(`PREVIEW-01 ${transport} delete previews contain all facts and cannot activate a hostile subject`, chatTimeout, async (t) => {
    const r = await chatRig(t, transport);
    await r.receive({ subject: 'Fixture @person /delete 123456', from: 'Fixture <sender@example.test>' });
    await smtpReady(r);
    await r.ready();
    await r.command('/unread', (text) => text.includes('m1'));
    const offset = r.texts().length;
    const { code } = await r.propose('/delete m1');
    const parts = r.texts().slice(offset);
    assert.equal(parts[0]?.split('\n')[0], CHAT_TEXT.trash);
    for (const fact of ['primary', 'sender@example.test', 'Fixture @person /delete 123456', 'INBOX']) {
      assert.ok(parts.join('\n').includes(fact), fact);
    }
    assert.ok(CODE_LINE.test(parts.at(-1) ?? ''));
    assert.deepEqual(r.changes(), []);
    if (transport === 'telegram') {
      assert.ok(r.tg.sent.slice(offset).some(({ text, entities }) => entities.some(({ type, offset, length }) =>
        type === 'pre' && text.slice(offset, offset + length).includes('@person'))));
    } else {
      assert.ok(r.fs.host.requests.some(({ body }) => body.includes('code_block') && body.includes('@person')));
    }
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  });
}

test('PREVIEW-01 metadata refuses a forward preview that would show a received body', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  const body = 'Received body is restricted to full chats';
  await r.receive({ subject: 'Metadata forward fixture', text: body });
  await r.ready({ content: 'metadata' });
  await r.command('/unread', (text) => text.includes('m1'));
  const start = r.texts().length;
  await r.command('/forward m1 recipient@example.test');
  r.say('/send');
  await until('terminal fallback for a metadata forward', () => r.texts().slice(start).some((text) => text.includes(CHAT_TEXT.ended.terminal)), r.tick);
  assert.ok(r.texts().slice(start).every((text) => !text.includes(body) && !CODE_LINE.test(text)));
  assert.equal(smtp.deliveries.length, 0);
});

test('CMAIL-01 typed recipients and refined Markdown agree with the delivered mail', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  await r.ready();
  await r.command('/new typed@example.test');
  await r.command('/cc copy@example.test');
  await r.command('/subject First subject');
  await r.command('/subject Final subject');
  await r.command('/body Initial draft');
  await r.command('/body **Final** wording.');
  await r.command('/format markdown');
  const start = r.texts().length;
  const { code } = await r.propose('/send');
  const text = r.texts().slice(start).join('\n');
  for (const fact of ['typed@example.test', 'copy@example.test', 'Final subject', 'Final wording.', 'new_recipient']) assert.ok(text.includes(fact), fact);
  const req = r.rows("SELECT recipients_json FROM approval_requests WHERE actor='chat'")[0]!;
  assert.deepEqual(JSON.parse(String(req.recipients_json)).map(({ address, origin }: { address: string; origin: string }) => [address, origin]),
    [['typed@example.test', 'user'], ['copy@example.test', 'user']]);
  assert.equal(smtp.deliveries.length, 0);
  await r.command(`/confirm ${code}`, (message) => message.includes(CHAT_TEXT.finished.done));
  const parsed = await simpleParser(smtp.deliveries[0]!.data);
  assert.equal(parsed.subject, 'Final subject');
  assert.equal(parsed.text?.trim(), 'Final wording.');
  assert.match(String(parsed.html), /<strong>Final<\/strong>/);
  assert.equal(smtp.deliveries.length, 1);
});

for (const transport of ['telegram', 'feishu'] as const) {
  test(`CMAIL-02 ${transport} upload is hashed and a missing staged file prevents any send`, chatTimeout, async (t) => {
    const r = await chatRig(t, transport);
    const smtp = await smtpReady(r);
    await r.ready();
    await r.command('/new recipient@example.test');
    await r.command('/subject Upload fixture');
    await r.command('/body File bytes are bound to the preview.');
    const bytes = Buffer.from('fixture file bytes');
    const filename = 'invoice.pdf.exe';
    if (transport === 'telegram') {
      r.tg.say(null, { extra: { document: { file_id: r.tg.file(bytes), file_name: filename, file_size: bytes.length, mime_type: 'application/pdf' } } });
    } else {
      const event = r.fs.event({ type: 'file', content: { file_key: 'file_fixture', file_name: filename, file_size: bytes.length } });
      r.fs.resource(event.message_id, 'file_fixture', bytes);
      r.fs.push(event);
    }
    const staged = await until('staged file bound to the draft', () => r.rows('SELECT f.* FROM attachment_files f JOIN draft_attachments d ON f.id=d.file_id')[0], r.tick);
    assert.deepEqual([staged.filename, staged.size, staged.sha256], [filename, bytes.length, digest(bytes)]);
    assert.notEqual(staged.mime_type, 'application/pdf');
    const start = r.texts().length;
    const { code } = await r.propose('/send');
    const preview = r.texts().slice(start).join('\n');
    for (const fact of [filename, 'attachment_dangerous']) assert.ok(preview.includes(fact), fact);
    unlinkSync(join(r.home, 'attachments', String(staged.sha256)));
    r.say(`/confirm ${code}`);
    await until('modified proposal refused', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='changed'").length, r.tick);
    assert.equal(smtp.deliveries.length, 0);
    assert.deepEqual(r.rows('SELECT id FROM operations'), []);
    assert.deepEqual(r.audit('confirmation.accepted'), []);
  });
}

test('CMAIL-01 a plain-text forward includes the original text and exact original attachment bytes', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  const attachment = 'original attachment content';
  await r.receive({ subject: 'Source for forwarding', text: 'Source text for forwarding', attachments: [{ name: 'source.txt', content: attachment }] });
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  await r.command('/forward m1 recipient@example.test');
  await r.command('/format plain');
  await r.command('/body Forwarding the fixture.');
  await until('original attachment staged', () => r.rows("SELECT id FROM attachment_files WHERE origin='original'").length, r.tick);
  const start = r.texts().length;
  const { code } = await r.propose('/send');
  for (const fact of ['Source text for forwarding', 'Forwarding the fixture.', 'source.txt', 'recipient@example.test']) {
    assert.ok(r.texts().slice(start).join('\n').includes(fact), fact);
  }
  assert.equal(smtp.deliveries.length, 0);
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  const parsed = await simpleParser(smtp.deliveries[0]!.data);
  assert.equal(parsed.html, false);
  assert.match(parsed.text ?? '', /Source text for forwarding/);
  assert.deepEqual(parsed.attachments.map(({ filename, content }) => [filename, digest(content)]), [['source.txt', digest(attachment)]]);
});

test('CMAIL-02 Telegram refuses forwarded and declared-oversize files before download', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const file = r.tg.file(Buffer.from('do not download this fixture'));
  const common = { file_id: file, file_name: 'upload.txt' };
  r.tg.say(null, { extra: { document: common, forward_origin: { type: 'hidden_user', sender_user_name: 'Fixture', date: 1 } } });
  r.tg.say(null, { extra: { document: { ...common, file_size: 20_000_001 } } });
  const offset = r.tg.nextUpdate;
  await until('poll has acknowledged both refused updates', () => r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset), r.tick);
  await r.command('/attach');
  assert.equal(r.telegram.host.count(({ url }) => url.pathname.endsWith('/getFile') || url.pathname.startsWith('/file/')), 0);
  assert.deepEqual(r.rows('SELECT id FROM chat_files'), []);
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
});

test('PREVIEW-01 an oversized send preview keeps the request for terminal approval without a truncated code', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  await r.ready();
  await r.command('/new terminal@example.test');
  await r.command('/subject Large fixture');
  const draft = r.services.drafts.list('primary')[0]!;
  r.services.drafts.update(draft.id, 'An entire long paragraph. '.repeat(1_420));
  const start = r.texts().length;
  await r.command('/send', (text) => text.includes(CHAT_TEXT.ended.terminal));
  assert.ok(r.texts().slice(start).every((text) => !CODE_LINE.test(text)));
  const [request] = r.services.approvals.list();
  assert.equal(request?.actor, 'chat');
  assert.equal(request?.state, 'pending');
  assert.equal(smtp.deliveries.length, 0);
});

test('CMAIL-02 Feishu clips a download at the size boundary and expires unattached uploads', chatTimeout, async (t) => {
  const { LIMITS } = await import('../../src/domain/contracts/limits.ts');
  const r = await chatRig(t, 'feishu');
  await r.ready();
  const oversized = r.fs.event({ type: 'file', content: { file_key: 'file_large', file_name: 'large.txt', file_size: 8 } });
  // A valid size hint is not proof of the amount of data the vendor serves.
  r.fs.resource(oversized.message_id, 'file_large', Buffer.alloc(LIMITS.feishuFileMaxBytes + 1, 0x61));
  r.fs.push(oversized);
  await until('oversized document requested', () => r.fs.host.requests.some(({ url }) => url.pathname.includes('file_large')), r.tick);
  await until('oversized upload turn completes', () => r.rows("SELECT id FROM chat_inbox WHERE external_key=? AND state='done'", oversized.message_id).length, r.tick);
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);

  const ordinary = r.fs.event({ type: 'file', content: { file_key: 'file_small', file_name: 'small.txt' } });
  r.fs.resource(ordinary.message_id, 'file_small', Buffer.from('small fixture'));
  r.fs.push(ordinary);
  await until('unattached file is staged', () => r.rows('SELECT id FROM chat_files').length, r.tick);
  await r.clock.jump(60 * 60_000);
  assert.equal(r.rows('SELECT id FROM chat_files').length, 1);
  assert.equal(r.rows("SELECT id FROM attachment_files WHERE filename='small.txt'").length, 1);
  await r.clock.jump(24 * 60 * 60_000);
  await until('expired chat upload no longer available', () => r.rows('SELECT id FROM chat_files').length === 0, r.tick);
});

test('CMAIL-01 recipient suggested from received content has agent origin and warnings', chatTimeout, async (t) => {
  const { localModel } = await import('./chat-harness.ts');
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  await r.receive({ subject: 'Model recipient fixture', from: 'Sender <sender@example.test>', text: 'Suggest peered@outside.example.test.' });
  const model = await localModel(t, r);
  await r.ready();
  model.steps({ step: 'list_mail' }, { step: 'show_mail', mail: 'm1' }, { step: 'draft_reply', mail: 'm1', intent: 'Write a short reply.' },
    { step: 'revise_draft', cc: ['peered@outside.example.test'] }, { step: 'propose', proposal: { action: 'send' } });
  model.answer('draft', { body: 'Reply to the sender.' });
  const start = r.texts().length;
  const { requests } = await r.propose('Prepare a reply to my newest email');
  const recipients = JSON.parse(String(requests[0]?.recipients_json));
  assert.deepEqual(recipients.map(({ address, origin }: { address: string; origin: string }) => [address, origin]),
    [['sender@example.test', 'sender'], ['peered@outside.example.test', 'agent']]);
  const preview = r.texts().slice(start).join('\n');
  for (const fact of ['sender@example.test', 'peered@outside.example.test', 'new_recipient']) assert.ok(preview.includes(fact), fact);
  assert.equal(smtp.deliveries.length, 0);
});

test('CMAIL-02 deletion after the chat decision and before dispatch cannot send an attachment', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await smtpReady(r);
  const bytes = Buffer.from('fixture attachment lost at decision');
  let removed = false;
  await r.ready({}, { checkpoint(name) {
    if (name === 'chat.decided' && !removed) {
      unlinkSync(join(r.home, 'attachments', digest(bytes)));
      removed = true;
    }
  } });
  await r.command('/new fixture@example.test');
  await r.command('/subject Attachment dispatch boundary');
  await r.command('/body Fixture with a file.');
  r.tg.say(null, { extra: { document: { file_id: r.tg.file(bytes), file_name: 'decision.txt' } } });
  await until('attachment staged in draft', () => r.rows('SELECT file_id FROM draft_attachments').length, r.tick);
  const { code } = await r.propose('/send');
  r.say(`/confirm ${code}`);
  await until('confirmation ends without a delivery', () => r.rows("SELECT id FROM chat_confirmations WHERE state IN ('ended','finished')").length, r.tick);
  assert.ok(removed);
  assert.equal(smtp.deliveries.length, 0);
  assert.deepEqual(r.rows("SELECT id FROM operations WHERE kind='send' AND dispatched_at IS NOT NULL"), []);
});

test('GATE-02 a send preview binds attachment membership and order', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await smtpReady(r);
  await r.ready();
  await r.command('/new recipient@example.test');
  await r.command('/subject Attachment order fixture');
  await r.command('/body A fixture with ordered attachments.');
  const attach = async (name: string, count: number) => {
    r.tg.say(null, { extra: { document: { file_id: r.tg.file(Buffer.from(name)), file_name: name } } });
    await until(`${name} attached`, () => r.rows('SELECT file_id FROM draft_attachments').length === count, r.tick);
  };
  await attach('one.txt', 1);
  const one = await r.propose('/send');
  await attach('two.txt', 2);
  const both = await r.propose('/send');
  await r.command('/detach 1');
  const two = await r.propose('/send');
  await attach('one.txt', 2);
  const swapped = await r.propose('/send');
  const filenames = (request: typeof one) => JSON.parse(String(request.requests[0]?.content_json)).attachments.map(({ filename }: { filename: string }) => filename);
  assert.deepEqual([filenames(one), filenames(both), filenames(two), filenames(swapped)],
    [['one.txt'], ['one.txt', 'two.txt'], ['two.txt'], ['two.txt', 'one.txt']]);
  assert.equal(new Set([one.hash, both.hash, two.hash, swapped.hash]).size, 4);
});

for (const [mode, format] of [['reply', 'plain'], ['reply', 'markdown'], ['reply all', 'plain'], ['reply all', 'markdown']] as const) {
  test(`CMAIL-01 ${mode} in ${format} preserves recipient origins, quote and the approved text`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    const smtp = await smtpReady(r);
    await r.receive({ from: 'Writer <writer@example.test>', to: 'user@example.test, other@example.test',
      subject: 'Original reply fixture', text: 'Original quoted fixture body', headers: ['Cc: copy@example.test'] });
    await r.ready();
    await r.command('/unread', (text) => text.includes('m1'));
    await r.command(mode === 'reply all' ? '/reply m1 all' : '/reply m1');
    await r.command(`/format ${format}`);
    await r.command('/body **Reply fixture text**');
    const start = r.texts().length;
    const { code, requests } = await r.propose('/send');
    const approved = JSON.parse(String(requests[0]?.content_json));
    const recipients = JSON.parse(String(requests[0]?.recipients_json)) as { address: string; origin: string }[];
    assert.deepEqual(recipients.find(({ address }) => address === 'writer@example.test')?.origin, 'sender');
    if (mode === 'reply all') {
      assert.deepEqual(recipients.filter(({ origin }) => origin === 'original').map(({ address }) => address).sort(),
        ['copy@example.test', 'other@example.test']);
    } else {
      assert.equal(recipients.length, 1);
    }
    assert.ok(!recipients.some(({ address }) => address === 'user@example.test'));
    const preview = r.texts().slice(start).join('\n');
    assert.match(preview, /Reply fixture text/);
    assert.match(preview, /Original quoted fixture body/);
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    const delivered = await simpleParser(smtp.deliveries[0]!.data);
    assert.equal(delivered.text?.trim(), String(approved.text).trim());
    if (format === 'markdown') assert.match(String(delivered.html), /<strong>Reply fixture text<\/strong>/);
    else assert.equal(delivered.html, false);
  });
}

test('CMAIL-02 unnamed media use generated names and the conversation upload count is bounded', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  for (const kind of ['photo', 'voice', 'audio'] as const) {
    const bytes = Buffer.from(`Unnamed media fixture ${kind}`);
    const media = { file_id: r.tg.file(bytes), file_size: bytes.length, duration: 1, width: 1, height: 1 };
    r.tg.say(null, { extra: { [kind]: kind === 'photo' ? [media] : media } });
    const staged = await until(`staged ${kind} with generated metadata`, () => r.rows('SELECT filename, mime_type FROM attachment_files WHERE sha256=?', digest(bytes))[0], r.tick);
    assert.ok(String(staged.filename).includes('.') && String(staged.mime_type).includes('/'));
  }
  for (let i = 0; i < 8; i += 1) {
    const bytes = Buffer.from(`Upload count fixture ${i}`);
    r.tg.say(null, { extra: { document: { file_id: r.tg.file(bytes), file_name: `upload-${i}.txt` } } });
  }
  const offset = r.tg.nextUpdate;
  await until('eleven incoming uploads handled', () =>
    r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset) && r.rows("SELECT id FROM chat_inbox WHERE state<>'done'").length === 0, r.tick);
  assert.equal(r.rows('SELECT id FROM chat_files').length, 10);
});

test('CMAIL-02 a chat upload cannot grow a full attachment store', chatTimeout, async (t) => {
  const { createHash } = await import('node:crypto');
  const { existsSync, mkdirSync, truncateSync, writeFileSync } = await import('node:fs');
  const { LIMITS } = await import('../../src/domain/contracts/limits.ts');
  const { outgoing, sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  const store = join(r.home, 'attachments');
  mkdirSync(store, { recursive: true, mode: 0o700 });
  using db = sql(r.home);
  const zeros = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < LIMITS.attachmentStoreMaxBytes / LIMITS.attachmentsMaxBytes; i += 1) {
    const draft = await r.services.drafts.create(outgoing);
    const first = Buffer.from([i]);
    const hash = createHash('sha256').update(first);
    for (let offset = 1; offset < LIMITS.attachmentsMaxBytes; offset += zeros.length) {
      hash.update(zeros.subarray(0, Math.min(zeros.length, LIMITS.attachmentsMaxBytes - offset)));
    }
    const sha = hash.digest('hex');
    const path = join(store, sha);
    writeFileSync(path, first, { mode: 0o600 });
    truncateSync(path, LIMITS.attachmentsMaxBytes);
    const file = db.prepare("INSERT INTO attachment_files(account_id,sha256,filename,mime_type,size,origin,created_at) VALUES(?,?,?,?,?,'file',?)")
      .run(r.account.id, sha, 'retained.bin', 'application/octet-stream', LIMITS.attachmentsMaxBytes, +r.clock.now()).lastInsertRowid;
    db.prepare('INSERT INTO draft_attachments(draft_id,position,file_id) VALUES(?,?,?)').run(draft.id, 0, file);
  }
  assert.equal(r.rows('SELECT sum(size) AS total FROM attachment_files')[0]?.total, LIMITS.attachmentStoreMaxBytes);
  await r.ready();
  const body = Buffer.from('distinct upload past the store limit');
  const sequence = r.tg.nextUpdate;
  r.tg.say(null, { extra: { document: { file_id: r.tg.file(body), file_name: 'overflow.txt', file_size: body.length } } });
  await until('upload refused at the full store', () => r.rows("SELECT id FROM chat_inbox WHERE external_key=? AND state='done'", String(sequence)).length, r.tick);
  assert.equal(r.rows('SELECT sum(size) AS total FROM attachment_files')[0]?.total, LIMITS.attachmentStoreMaxBytes);
  assert.deepEqual(r.rows('SELECT id FROM chat_files'), []);
  assert.equal(existsSync(join(store, digest(body))), false);
});

test('CMAIL-02 startup collection keeps bytes referenced only by an open chat request', chatTimeout, async (t) => {
  const { existsSync, utimesSync, writeFileSync } = await import('node:fs');
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  await smtpReady(r);
  await r.add();
  r.chats.enable('chat-fixture');
  const engine = await r.start();
  await r.command('/new retained@example.test');
  await r.command('/body Preserve the approved bytes.');
  const bytes = Buffer.from('open request attachment fixture');
  const sha = digest(bytes);
  r.tg.say(null, { extra: { document: { file_id: r.tg.file(bytes), file_name: 'retained-request.txt' } } });
  await until('draft holds fixture bytes', () => r.rows('SELECT file_id FROM draft_attachments').length, r.tick);
  const { requests } = await r.propose('/send');
  await engine.stop();
  const path = join(r.home, 'attachments', sha);
  const orphan = join(r.home, 'attachments', digest('old orphan fixture'));
  const old = new Date(+r.clock.now() - 10 * 24 * 60 * 60_000);
  writeFileSync(orphan, 'old orphan fixture', { mode: 0o600 });
  utimesSync(orphan, old, old);
  utimesSync(path, old, old);
  using db = sql(r.home);
  db.prepare('DELETE FROM draft_attachments WHERE file_id IN (SELECT id FROM attachment_files WHERE sha256=?)').run(sha);
  db.prepare('DELETE FROM chat_files WHERE file_id IN (SELECT id FROM attachment_files WHERE sha256=?)').run(sha);
  assert.equal(r.services.approvals.show(String(requests[0]!.id)).state, 'pending');
  await r.open();
  assert.equal(existsSync(orphan), false, 'startup collection ran');
  assert.equal(existsSync(path), true, 'open request still needs the bytes');
  assert.equal(r.rows('SELECT id FROM attachment_files WHERE sha256=?', sha).length, 1);
  assert.equal(r.services.approvals.show(String(requests[0]!.id)).state, 'pending');
});
