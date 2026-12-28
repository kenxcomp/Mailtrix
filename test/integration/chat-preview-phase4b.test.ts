import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { plainOf } from '../../src/compose/html.ts';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { chatRig, chatTimeout, until } from './chat-harness.ts';

for (const transport of ['telegram', 'feishu'] as const) {
  test(`PREVIEW-01 ${transport} displays requested mail, local changes and every rule edit before a code`, chatTimeout, async (t) => {
    const r = await chatRig(t, transport);
    const smtp = await r.smtp();
    await r.configureSmtp(smtp);
    await r.policy('gated_send');
    r.server.mailbox('Fixture Destination');
    r.services.sections.add({ id: 'reading', title: 'Reading' });
    r.services.instructions.set('Original instruction fixture');
    await r.receive({ from: '"Sender @person" <sender@example.test>', subject: 'Preview source /delete 123456\u202e',
      text: 'Original text with https://example.test/link and @recipient.', headers: ['List-Id: Fixture Digest <fixture.example.test>'],
      attachments: [{ name: 'invoice.pdf.exe', content: 'Preview attachment fixture' }] });
    await r.ready();
    const listing = await r.command('/search Preview source', (text) => /\bm[1-9]\d*\b/.test(text));
    const handle = /\bm[1-9]\d*\b/.exec(listing)![0];
    const show = async (command: string, facts: string[]) => {
      const start = r.texts().length;
      const proposal = await r.propose(command);
      const parts = r.texts().slice(start);
      const preview = parts.join('\n');
      for (const fact of facts) assert.ok(preview.toLowerCase().includes(fact.toLowerCase()), fact);
      assert.ok(!preview.includes('\u202e'), 'direction controls must not shape the preview');
      if (transport === 'telegram') {
        assert.ok(parts.every((text) => text.length <= 3_800));
      } else {
        assert.ok(parts.every((text) => Buffer.byteLength(text) <= 25 * 1024));
      }
      return proposal;
    };
    const cancel = () => r.command('/cancel');
    const original = ['Preview source', 'sender@example.test', 'primary'];
    for (const [command, facts] of [
      [`/archive ${handle}`, original],
      [`/delete ${handle}`, [...original, CHAT_TEXT.trash]],
      [`/label ${handle} FixtureLabel`, [...original, 'FixtureLabel']],
      [`/move ${handle} Fixture Destination`, [...original, 'Fixture Destination']],
      [`/category ${handle} work`, ['work', 'Preview source']],
      [`/section ${handle} reading`, ['reading', 'subscription']],
      ['/remember Some instruction fixture', ['Original instruction fixture', 'Some instruction fixture']],
    ] as const) {
      await show(command, [...facts]);
      await cancel();
    }
    const ruleName = 'Preview fixture rule';
    const newRule = await show('/rule add ' + JSON.stringify({ name: ruleName, match: { subject_contains: 'Preview source' }, action: { category: 'work' } }),
      [ruleName, 'Preview source', 'category', 'work']);
    await r.command(`/confirm ${newRule.code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    const ruleId = String(r.rows('SELECT id FROM rules WHERE name=?', ruleName)[0]?.id);
    const disable = await show(`/rule disable ${ruleId}`, [ruleName, 'category']);
    await r.command(`/confirm ${disable.code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    await show(`/rule enable ${ruleId}`, [ruleName, 'category']);
    await cancel();
    await show(`/rule remove ${ruleId}`, [ruleName, 'category']);
    await cancel();
    assert.equal(r.changes().length, 0);
    await r.command(`/forward ${handle} typed@outside.example.test`);
    await r.command('/format markdown');
    await r.command('/body **Our preview body.**');
    await until('forward attachment staged', () => r.rows("SELECT id FROM attachment_files WHERE origin='original'").length, r.tick);
    const { code, requests } = await show('/send', ['typed@outside.example.test', 'new_recipient', 'Our preview body.',
      'Original text', 'invoice.pdf.exe', 'attachment_dangerous']);
    const content = JSON.parse(String(requests[0]?.content_json));
    assert.equal(smtp.deliveries.length, 0);
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    const delivery = await simpleParser(smtp.deliveries[0]!.data);
    assert.equal(delivery.text?.trim(), String(content.text).trim());
    assert.equal(plainOf(String(delivery.html)).trim(), String(content.text).trim());
  });
}

for (const transport of ['telegram', 'feishu'] as const) {
  test(`PREVIEW-01 ${transport} displays address, model, link and all three attachment warnings`, chatTimeout, async (t) => {
    const { localModel } = await import('./chat-harness.ts');
    const r = await chatRig(t, transport);
    await r.configureSmtp(await r.smtp());
    await r.policy('gated_send');
    const encoded = (text: string) => '=?UTF-8?B?' + Buffer.from(text).toString('base64') + '?=';
    const marks = ['\u202e', '\u2066', '\u200f'];
    await r.receive({ from: `${encoded('Visible' + marks[0] + ' Sender')} <ann@shop.test>`,
      subject: encoded('Warning' + marks[1] + ' Fixture Tail'), text: 'Original fixture body',
      attachments: [{ name: 'launch.exe' }, { name: 'receipt' + marks[2] + '.pdf.exe', type: 'application/pdf' }, { name: 'budget.docm' }] });
    const model = await localModel(t, r);
    model.steps({ step: 'list_mail' }, { step: 'draft_forward', mail: 'm1', to: ['ann@sh0p.test'], intent: 'Add a short introduction.' },
      { step: 'reply', text: 'Warning fixture draft prepared' });
    model.answer('draft', { body: 'Read the fixture at https://new.example.test/only-in-model-output.' });
    await r.ready();
    await r.command('Prepare a forward of the fixture.', (text) => text.includes('Warning fixture draft prepared'));
    await until('the three original attachments are staged', () => r.rows("SELECT id FROM attachment_files WHERE origin='original'").length === 3, r.tick);
    const start = r.texts().length;
    const { requests } = await r.propose('/send');
    const preview = r.texts().slice(start).join('\n');
    const warnings = ['new_recipient', 'external_domain', 'lookalike_address', 'new_links', 'model_text', 'attachment_dangerous',
      'attachment_disguised', 'attachment_macro'];
    for (const warning of warnings) assert.ok(preview.includes(warning), warning);
    for (const fragment of ['ann@sh0p.test', 'Warning', 'Fixture Tail', 'Visible', 'Sender', 'launch.exe', 'receipt', '.pdf.exe', 'budget.docm']) {
      assert.ok(preview.includes(fragment), fragment);
    }
    for (const mark of marks) assert.ok(!preview.includes(mark), 'directions remain inert');
    assert.equal(requests.length, 1);
    assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  });
}
