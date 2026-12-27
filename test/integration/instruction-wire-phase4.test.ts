import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { LLM_PROVIDERS } from '../../src/domain/contracts/enums.ts';
import { Secret } from '../../src/domain/secret.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { FakeKenotex } from '../support/fake-kenotex.ts';
import { answer } from './harness.ts';
import { digest, hub } from './hub-harness.ts';
import { model } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

// Full HTTP body digests captured on the frozen contract while it still emits the Phase 3 prompts.
const phase3Triage = {
  'openai-compatible': '67815c71976d2d36cbc9724c1614f1f5d522ae209bab3455c23d9cd7291a11a2',
  anthropic: 'd2926d579a7642c54b8e95b0dba0213e01d51775ca9d35b129081c42e69b1e0a',
  gemini: '9d2e1afd07049b6f63e50b481a5b3f528e6c520301994c7e783dd28bdc058618',
  ollama: '0598e1374701ed810b063d222dab05fb508ce02a4d55c2bdf35b9eca0af87fa4',
};

for (const provider of LLM_PROVIDERS) {
  for (const empty of [false, true]) {
    test(`INST-01 ${provider} triage wire matches Phase 3 with ${empty ? 'an empty file' : 'the default template'}`, bounded, async (t) => {
      const r = await hub(t);
      const http = await MockHttpServer.start();
      t.after(() => http.stop());
      await r.services.llm.add({
        id: 'model', provider, baseUrl: http.url + (provider === 'openai-compatible' ? '/v1' : ''), model: 'fixture', runsLocally: true,
      }, provider === 'ollama' ? null : new Secret('test-key'));
      r.services.llm.assign(r.account.id, 'model');
      r.services.preferences.add('Preserve concise summaries.');
      const value = { category: 'work', severity: 'important', summary: 'Result', reason: 'Fixture' };
      const text = JSON.stringify(value);
      http.reply = () => ({ body: provider === 'openai-compatible' ? answer(value) : JSON.stringify(
        provider === 'anthropic' ? { content: [{ type: 'text', text }], stop_reason: 'end_turn' } :
          provider === 'gemini' ? { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] } :
            { message: { role: 'assistant', content: text }, done: true },
      ) });
      if (empty) writeFileSync(r.instructionFile, '', { mode: 0o600 });
      await r.receive({ subject: 'Fixed triage fixture', text: 'Fixed body.', messageId: '<wire-fixture@example.test>' });
      assert.equal(http.requests.length, 1);
      assert.equal(digest(http.requests[0]!.body), phase3Triage[provider]);
      assert.equal(r.services.instructions.show().problem, null);
    });
  }
}

for (const empty of [false, true]) {
  test(`INST-01 draft and Kenotex wire match Phase 3 with ${empty ? 'an empty file' : 'the default template'}`, bounded, async (t) => {
    const r = await hub(t);
    const http = await model(t, r);
    const fake = await FakeKenotex.start(r.kenotexDir);
    t.after(() => fake.stop());
    await r.services.kenotex.enable({ categoryId: fake.categories[0]!.id, accountIds: [r.account.id] });
    r.services.preferences.add('Preserve concise summaries.');
    if (empty) writeFileSync(r.instructionFile, '', { mode: 0o600 });
    const source = await r.receive({ subject: 'Fixed composition fixture', text: 'Fixed body.', messageId: '<compose-fixture@example.test>' });
    http.reply = () => ({ body: answer({ body: 'The completed reply.' }) });
    const draft = await r.services.drafts.create({ accountId: r.account.id, kind: 'reply', messageId: source.id, intent: 'Write a short reply.' });
    assert.equal(draft.engine, 'llm');
    http.reply = () => ({ body: answer({ kind: 'event', title: 'Stand-up', deadline: null, start: '2026-06-16 10:00', end: '2026-06-16 11:00' }) });
    const proposal = await r.services.kenotex.propose(source.id);
    assert.equal(r.services.approvals.show(proposal.approvalId).action, 'kenotex_event');
    assert.equal(http.requests.length, 3);
    assert.deepEqual(http.requests.slice(1).map(({ body }) => digest(body)), [
      'b171de8468bcc162bec4f57049889c49e5089e7eee941e8aab86dc15f91d3ed4',
      '393fe84b217a3dd12d836a820f824fd0736d86379631f63b40dd4bb5bb34cf82',
    ]);
    assert.equal(r.services.instructions.show().problem, null);
  });
}
