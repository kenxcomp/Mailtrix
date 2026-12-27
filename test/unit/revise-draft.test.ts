import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { ScriptedModel } from '../support/scripted-model.ts';
import { imapHome } from './support.ts';

const is = (expected: string) => (error: MailtrixError) => error.code === expected;

async function setup(t: TestContext) {
  const f = await imapHome(t);
  f.receive({ from: 'Ann <ann@shop.test>', subject: 'Offer', text: 'The secret of the original.' });
  await (await f.engine()).runOnce({ force: true });
  const model = await ScriptedModel.start(t);
  await f.services.llm.add({ id: 'm', provider: 'openai-compatible', baseUrl: model.url, model: 'fixture', runsLocally: true }, null);
  f.services.llm.assign('a', 'm');
  const draft = await f.services.drafts.create({ accountId: 'a', kind: 'reply', messageId: '1', body: 'I will come at <three>.' });
  return { ...f, model, draft };
}

test('a wish changes the own text only, and the model sees neither the original nor the recipients', async (t) => {
  const { services, model, draft, rows } = await setup(t);
  model.answer('revise', { body: 'I will come at four.' });
  const revised = await services.drafts.revise(draft.id, 'say four instead');
  assert.match(revised.body!, /^I will come at four\.\n[\s\S]*The secret of the original\./);
  assert.deepEqual([revised.revision, revised.engine, revised.to], [draft.revision + 1, 'llm', ['ann@shop.test']]);
  assert.ok(revised.warnings.some(({ code }) => code === 'model_text'));
  const { user, system } = model.asked('revise')[0]!;
  assert.equal(user, '<text>\nI will come at &lt;three&gt;.\n</text>\n<wish>\nsay four instead\n</wish>');
  assert.ok(!`${system}${user}`.includes('ann@shop.test'));
  assert.deepEqual(rows("SELECT json_extract(detail_json, '$.purpose') FROM audit_log WHERE json_extract(detail_json, '$.purpose') IS NOT NULL"), ['draft']);
});

test('without a usable answer the draft stays as it was', async (t) => {
  const { services, model, draft } = await setup(t);
  model.answer('revise', 'no json', { body: '   ' });
  await assert.rejects(services.drafts.revise(draft.id, 'x'), is('llm_invalid_output'));
  await assert.rejects(services.drafts.revise(draft.id, 'x'), is('llm_invalid_output'));
  model.answer('revise', () => { services.drafts.update(draft.id, 'Changed meanwhile.'); return { body: 'too late' }; });
  await assert.rejects(services.drafts.revise(draft.id, 'x'), is('conflict'));
  assert.match(services.drafts.get(draft.id).body!, /^Changed meanwhile\./);
  await assert.rejects(services.drafts.revise(draft.id, ' '), is('invalid_input'));
  services.llm.assign('a', null);
  await assert.rejects(services.drafts.revise(draft.id, 'x'), is('llm_unavailable'));
  services.drafts.discard(draft.id);
  await assert.rejects(services.drafts.revise(draft.id, 'x'), is('conflict'));
});
