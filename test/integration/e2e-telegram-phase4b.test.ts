import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { simpleParser } from 'mailparser';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { botId, chatRig, chatTimeout, localModel, until } from './chat-harness.ts';
import { digest } from './hub-harness.ts';

for (const [id, transport] of [['E2E-06', 'telegram'], ['E2E-07', 'feishu']] as const) {
  test(`${id} refined Markdown reply and attachment, archive, trash, rule and instructions`, chatTimeout, async (t: TestContext) => {
    const identity = transport === 'telegram'
      ? { user: '4200000042', chat: '4200000042' }
      : { user: 'ou_e2eUserFixture4200000042', chat: 'oc_e2eChatFixture4200000073' };
    const r = await chatRig(t, transport, undefined, identity);
    const codes: string[] = [];
    await r.services.accounts.add({ ...r.account, id: 'secondary', address: 'secondary@example.test' }, r.password);
    const smtp = await r.smtp();
    await r.configureSmtp(smtp);
    await r.policy('gated_send');
    await r.receive({ subject: 'Fixture reply source', from: 'Sender <sender@example.test>', text: 'Original body for reply' });
    const model = await localModel(t, r);
    await r.add({ accountIds: ['primary', 'secondary'] });
    r.chats.enable(botId);
    const first = await r.start();
    model.steps({ step: 'list_mail' }, { step: 'draft_reply', mail: 'm1', intent: 'Thank the sender', format: 'markdown' }, { step: 'reply', text: 'Reply draft ready' });
    model.answer('draft', { body: 'First text.' });
    await r.command('Draft a reply to my latest mail.', (text) => text.includes('Reply draft ready'));
    model.steps({ step: 'revise_draft', wish: 'Use a short Markdown heading and a bold thank-you' }, { step: 'reply', text: 'Revision ready' });
    model.answer('revise', { body: '# Update\n\n**Thank you.**' });
    await r.command('Refine the draft.', (text) => text.includes('Revision ready'));
    const bytes = Buffer.from('end-to-end fixture bytes');
    if (transport === 'telegram') {
      r.tg.say(null, { from: Number(identity.user), chat: Number(identity.chat), extra: { document: { file_id: r.tg.file(bytes), file_name: 'update.txt', file_size: bytes.length } } });
    } else {
      const event = r.fs.event({ type: 'file', from: identity.user, chat: identity.chat, content: { file_key: 'file_update', file_name: 'update.txt' } });
      r.fs.resource(event.message_id, 'file_update', bytes);
      r.fs.push(event);
    }
    await until('uploaded file attached to reply', () => r.rows('SELECT file_id FROM draft_attachments').length, r.tick);
    const start = r.texts().length;
    const { code } = await r.propose('/send');
    codes.push(code);
    for (const fact of ['sender@example.test', 'Fixture reply source', 'Thank you.', 'update.txt']) assert.ok(r.texts().slice(start).join('\n').includes(fact), fact);
    assert.equal(smtp.deliveries.length, 0);
    if (transport === 'feishu') {
      const links = r.fs.links.length;
      r.fs.link.close();
      await r.clock.jump(2 * 60_000);
      await first.stop();
      await r.start();
      assert.ok(r.fs.links.length > links);
    }
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    assert.equal(smtp.deliveries.length, 1);
    const delivered = await simpleParser(smtp.deliveries[0]!.data);
    assert.match(String(delivered.html), /<strong>Thank you\.<\/strong>/);
    assert.match(delivered.text ?? '', /Thank you\./);
    assert.deepEqual(delivered.attachments.map(({ filename, content }) => [filename, digest(content)]), [['update.txt', digest(bytes)]]);
    const confirm = async (command: string) => {
      const next = await r.propose(command);
      codes.push(next.code);
      await r.command(`/confirm ${next.code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    };
    await r.receive({ subject: 'Fixture trash source', from: 'Sender <sender@example.test>' });
    await r.command('/unread', (text) => text.includes('m2'));
    await confirm('/archive m1');
    await confirm('/delete m2');
    assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
    assert.equal(r.server.mailbox(r.folders.trash).messages.length, 1);
    await confirm('/rule add ' + JSON.stringify({ name: 'Fixture rule', match: { subject_contains: 'Fixture' }, action: { category: 'work' } }));
    await confirm('/remember Keep replies short.');
    assert.equal(r.services.instructions.history()[0]?.origin, 'chat');
    assert.ok(r.rows("SELECT id FROM rules WHERE name='Fixture rule'").length);
    for (const event of ['confirmation.shown', 'confirmation.accepted', 'confirmation.finished']) assert.equal(r.audit(event).length, 5);
    const audit = r.rows("SELECT event, actor, detail_json FROM audit_log ORDER BY id");
    for (const event of ['approval.requested', 'confirmation.shown', 'confirmation.accepted', 'approval.approved', 'operation.started', 'operation.finished', 'confirmation.finished']) {
      assert.ok(audit.some((row) => row.event === event && row.actor === 'chat'), event);
    }
    const forbiddenDetails = ['sender@example.test', 'Fixture reply source', 'Original body for reply', 'Thank you.', 'update.txt',
      'Keep replies short.', 'Fixture trash source', 'user@example.test', ...Object.values(identity)];
    for (const { detail_json } of audit) {
      const details = String(detail_json);
      assert.doesNotMatch(details, /"(?:user|chat)_?id"\s*:/i);
      for (const value of forbiddenDetails) assert.ok(!details.includes(value), 'private input in audit detail');
      // A digest is allowed, including a code that happens to be its prefix.
      const withoutDigests = details.replace(/\b[a-f0-9]{64}\b/gi, '');
      for (const confirmationCode of codes) assert.doesNotMatch(withoutDigests, new RegExp(`\\b${confirmationCode}\\b`, 'i'));
    }
    assert.equal(r.services.audit.verify().ok, true);
    assert.ok(!JSON.stringify(model.questions).includes(code));
  });
}
