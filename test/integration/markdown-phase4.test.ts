import assert from 'node:assert/strict';
import test from 'node:test';
import { outgoing, bounded } from './write-harness.ts';
import { smtpHub } from './rich-harness.ts';
import { simpleParser } from 'mailparser';

test('HTML-01 Markdown uses the allowed elements and plain text includes the link targets and original', bounded, async (t) => {
  const r = await smtpHub(t);
  const original = await r.receive({ text: '**External marker** <i>stranger</i>' });
  const body = [
    '# Heading', '## H2', '### H3', '#### H4', '##### H5', '###### H6', 'First  \nSecond', '*em* **bold** ~~gone~~',
    '- bullet', '3. ordinal', '> quote', '`inline`', '```\ncode\n```', '---',
    '| Left | Right |\n| :--- | ---: |\n| cell1 | cell2 |',
    '[target](https://example.test/path) [mail](mailto:alex@example.test) [http](http://example.test/path)',
  ].join('\n\n');
  const draft = await r.services.drafts.create({ accountId: r.account.id, kind: 'reply', messageId: original.id, body, bodyFormat: 'markdown' });
  const { approvalId } = r.services.drafts.send(draft.id);
  const preview = r.services.approvals.show(approvalId);
  const html = preview.html ?? '';
  for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'em', 'strong', 's', 'ul', 'ol', 'li', 'blockquote',
    'pre', 'code', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a']) assert.match(html, new RegExp(`<${tag}(?:[ >])`), tag);
  assert.doesNotMatch(html, /<strong>External marker|<i>stranger/);
  assert.match(html, /External marker/);
  assert.equal((await r.approve(approvalId)).state, 'done');
  const parsed = await simpleParser(r.smtp.deliveries[0]!.data);
  assert.equal(parsed.html, html);
  for (const target of ['https://example.test/path', 'alex@example.test', 'http://example.test/path', 'External marker', 'cell2']) {
    assert.ok(parsed.text?.includes(target), target);
  }
});

test('HTML-02 hostile Markdown is inert and survives stored-request validation', bounded, async (t) => {
  const r = await smtpHub(t);
  const draft = await r.services.drafts.create({ ...outgoing, bodyFormat: 'markdown', body: [
    '<script>alert(1)</script>', '<a onclick="steal()" href="javascript:bad()">raw</a>',
    '[bad](javascript:bad()) [entity](jav&#x61;script:bad()) [data](data:text/html,bad)',
    '[auth](https://user@example.test/path) ![pixel](https://tracker.example.test/pixel)',
    '> '.repeat(80) + 'Nested',
  ].join('\n\n') });
  const { approvalId } = r.services.drafts.send(draft.id);
  const html = r.services.approvals.show(approvalId).html ?? '';
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script|<img|<iframe|<form|<[^<>&]+\sonclick=|<[^<>&]+\shref="(?:javascript:|data:|https:\/\/user@)/i);
  assert.match(html, /<a href="https:\/\/tracker\.example\.test\/pixel">pixel<\/a>/);
  assert.equal((await r.approve(approvalId)).state, 'done');
  assert.equal((await simpleParser(r.smtp.deliveries[0]!.data)).html, html);
});

test('HTML-03 a Markdown link whose label names another host warns in the request and preview', bounded, async (t) => {
  const r = await smtpHub(t);
  const body = '[https://trusted.example.test](https://different.example.test/path)';
  const markdown = await r.services.drafts.create({ ...outgoing, body, bodyFormat: 'markdown' });
  const plain = await r.services.drafts.create({ ...outgoing, body, bodyFormat: 'plain' });
  const rich = r.services.drafts.send(markdown.id);
  const literal = r.services.drafts.send(plain.id);
  assert.ok(rich.warnings.some(({ code }) => code === 'misleading_link'));
  assert.ok(r.services.approvals.show(rich.approvalId).warnings.some(({ code }) => code === 'misleading_link'));
  assert.ok(!literal.warnings.some(({ code }) => code === 'misleading_link'));
});

test('HTML-02 rejects an oversized Markdown input without producing an approval or sending mail', bounded, async (t) => {
  const { LIMITS } = await import('../../src/domain/contracts/limits.ts');
  const r = await smtpHub(t);
  await assert.rejects(r.services.drafts.create({ ...outgoing, bodyFormat: 'markdown', body: 'x'.repeat(LIMITS.draftTextMaxBytes + 1) }), { code: 'invalid_input' });
  assert.deepEqual(r.services.approvals.list(), []);
  assert.deepEqual(r.smtp.deliveries, []);
});

test('HTML-03 model notes respect the requested body format and Markdown link targets drive new_links', bounded, async (t) => {
  const { model } = await import('./schedule-harness.ts');
  const { answer } = await import('./harness.ts');
  const r = await smtpHub(t);
  const source = await r.receive({ subject: 'Notes source', text: 'No links here.' });
  const http = await model(t, r);
  http.reply = () => ({ body: answer({ body: '**Update** [details](https://example.test/new-target)' }) });
  const input = { accountId: r.account.id, kind: 'reply', messageId: source.id, intent: 'Give the updated details.' } as const;
  const plain = await r.services.drafts.create({ ...input, bodyFormat: 'plain' });
  const markdown = await r.services.drafts.create({ ...input, bodyFormat: 'markdown' });
  assert.equal(plain.engine, 'llm');
  assert.equal(markdown.engine, 'llm');
  assert.equal(plain.bodyFormat, 'plain');
  assert.equal(markdown.bodyFormat, 'markdown');
  assert.equal(r.services.approvals.show(r.services.drafts.send(plain.id).approvalId).html, null);
  const request = r.services.drafts.send(markdown.id);
  const preview = r.services.approvals.show(request.approvalId);
  assert.match(preview.html ?? '', /<strong>Update<\/strong>/);
  assert.ok(request.warnings.some(({ code, values }) => code === 'new_links' && values.some((link) => link.includes('example.test/new-target'))));
});

test('HTML-03 agent Markdown is explicit and a rule draft remains plain despite Markdown-looking notes', bounded, async (t) => {
  const { model } = await import('./schedule-harness.ts');
  const { answer } = await import('./harness.ts');
  const { writeMcp } = await import('./write-mcp-harness.ts');
  const r = await smtpHub(t);
  const api = await writeMcp(t, r.home);
  const input = { account_id: r.account.id, kind: 'new', to: outgoing.to, body: '**Agent text**' } as const;
  const plain = await api.call('create_draft', { ...input, body_format: 'plain' });
  const rich = await api.call('create_draft', { ...input, body_format: 'markdown' });
  assert.equal(r.services.approvals.show((await api.call('send_draft', { draft_id: plain.id })).approval_id).html, null);
  assert.match(r.services.approvals.show((await api.call('send_draft', { draft_id: rich.id })).approval_id).html ?? '', /<strong>Agent text<\/strong>/);
  const http = await model(t, r);
  http.reply = ({ body }) => ({ body: answer(body.includes('You write email for one user') ? { body: '**Rule text**' } : undefined) });
  await r.services.rules.addConfirmed({
    name: 'Compose rule', match: { subject_contains: 'Rule source' }, action: { draft: { kind: 'reply', intent: '**Write it**', save: 'local' } },
  }, async () => 'Compose rule');
  const source = await r.receive({ subject: 'Rule source' });
  const draft = r.services.drafts.list().find(({ messageId, createdBy }) => messageId === source.id && createdBy === 'rule');
  assert.ok(draft);
  assert.equal(draft.bodyFormat, 'plain');
  assert.match(draft.body ?? '', /\*\*Rule text\*\*/);
});
