import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { fixtureFile, smtpHub } from './rich-harness.ts';
import { digest } from './hub-harness.ts';
import { bounded, outgoing } from './write-harness.ts';

for (const mode of ['absent', 'ample', 'too small', '552'] as const) {
  test(`WSMTP-03 SIZE ${mode} for an attachment send`, bounded, async (t) => {
    const r = await smtpHub(t);
    r.smtp.sizeLimit = mode === 'ample' ? 35 * 1024 * 1024 : mode === 'too small' ? 1000 : null;
    const bytes = Buffer.alloc((mode === 'ample' ? 20 : 1) * 1024 * 1024, 0xaf);
    const ticks: number[] = [];
    r.smtp.onText = async (count) => { ticks.push(count); await new Promise((resume) => setImmediate(resume)); };
    if (mode === '552') r.smtp.fault = ({ name }) => { if (name === 'MAIL') r.smtp.sizeLimit = 1000; return undefined; };
    const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'big.bin', bytes)]);
    const result = await r.approve(r.services.drafts.send(draft.id).approvalId);
    if (mode === 'too small' || mode === '552') {
      assert.deepEqual([result.state, result.outcome, r.smtp.deliveries.length], ['failed', 'failed:message_too_large', 0]);
      assert.equal(r.smtp.count('MAIL'), mode === 'too small' ? 0 : 1);
    } else {
      assert.equal(result.state, 'done');
      assert.equal(r.smtp.deliveries.length, 1);
      const received = r.smtp.deliveries[0]!.data;
      assert.equal(digest((await simpleParser(received)).attachments[0]!.content), digest(bytes));
      assert.ok(ticks.length > 1 && ticks.every((count, index) => index === 0 || count > ticks[index - 1]!));
      if (mode === 'ample') assert.match(r.smtp.commands.find(({ name }) => name === 'MAIL')!.line, /\bSIZE=\d+/i);
    }
  });
}
