import assert from 'node:assert/strict';
import test from 'node:test';
import { mail } from '../support/mail.ts';
import { answer } from './harness.ts';
import { hub } from './hub-harness.ts';
import { hourly, model, question } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

test('REPORT-01 a scheduled full question bounds each body and the total, with mail only in the user block', bounded, async (t) => {
  const r = await hub(t);
  const http = await model(t, r, { dailyLimit: 100 });
  r.services.instructions.set('Standing policy marker.');
  r.services.preferences.add('Persistent preference marker.');
  const at = new Date(+r.clock.now() + 1000);
  await r.clock.advance(1000);
  for (let i = 0; i < 26; i++) {
    r.server.inbox.append(mail({
      from: 'Report Author <report-author@example.test>', subject: `Body sample ${i}`, text: 'Q'.repeat(1300), date: at,
    }), { internalDate: at });
  }
  await r.run();
  const count = http.requests.length;
  http.reply = () => ({ body: answer({ noteworthy: true, text: 'Model report.' }) });
  r.services.schedules.add({ ...hourly, kind: 'custom', prompt: 'Custom report direction.' });
  const preview = await r.services.schedules.preview(hourly.id);
  assert.equal(preview.sections[0]?.engine, 'llm');
  const requests = http.requests.slice(count);
  assert.equal(requests.length, 1);
  const { system, user } = question(requests[0]!.body);
  assert.match(system, /Custom report direction\./);
  assert.match(system, /<user_instructions>[^]*Standing policy marker\.[^]*<\/user_instructions>[^]*Persistent preference marker\./);
  assert.doesNotMatch(system, /Body sample|report-author@example\.test|Q{10}/);
  assert.match(user, /<untrusted_email>[^]*Body sample[^]*<\/untrusted_email>/);
  assert.match(user, /report-author@example\.test/);
  assert.match(user, /Q{900}/);
  assert.doesNotMatch(user, /Q{1001}/);
  assert.ok((user.match(/Q/g)?.length ?? 0) <= 24_000);
  assert.doesNotMatch(user, /Standing policy marker|Persistent preference marker|Custom report direction/);
});
