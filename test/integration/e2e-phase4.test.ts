import assert from 'node:assert/strict';
import test from 'node:test';
import { assertRich, fixtureFile, smtpHub, vendorMail } from './rich-harness.ts';
import { bounded, code, outgoing } from './write-harness.ts';

for (const provider of ['imap', 'gmail', 'outlook'] as const) {
  test(`E2E-04 ${provider} Markdown reply and forward deliver approved parts and bytes`, bounded, async (t) => {
    const originalBytes = 'included from the original';
    const attachments = [{ name: 'original.txt', type: 'text/plain', content: originalBytes }];
    const local = provider === 'imap' ? await smtpHub(t) : null;
    const vendor = provider === 'imap' ? null : await vendorMail(t, provider, attachments);
    const messageId = local ? (await local.receive({ attachments, text: '**Untrusted original**' })).id : vendor!.id;
    const services = (local ?? vendor!).services;
    const localBytes = Buffer.from([0, 0xbe, 0xff, 10]);
    const file = fixtureFile(t, 'local.bin', localBytes);
    for (const kind of ['reply', 'forward'] as const) {
      const draft = await services.drafts.create({
        accountId: local ? 'primary' : provider, kind, messageId, body: '**Approved**', bodyFormat: 'markdown',
        ...(kind === 'forward' ? { to: outgoing.to, attachOriginal: 'all' as const } : {}),
      }, [file]);
      const { approvalId } = services.drafts.send(draft.id);
      assert.match(services.approvals.show(approvalId).html ?? '', /<strong>Approved<\/strong>/);
      assert.equal((await services.approvals.approve(approvalId, code)).state, 'done');
      const sent = local ? local.smtp.deliveries.at(-1)?.data : vendor!.api.sent.at(-1)?.raw;
      assert.ok(sent);
      const files: [string, string | Buffer][] = [['local.bin', localBytes]];
      if (kind === 'forward') files.push(['original.txt', originalBytes]);
      await assertRich(sent, files, { unordered: true });
    }
  });
}
