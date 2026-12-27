import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { FakeClock, FakeZone } from '../support/fakes.ts';
import { FakeChannels, FEISHU_URL, TELEGRAM_TOKEN, WEBHOOK_URL } from '../support/fake-channels.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { writeRig } from './write-harness.ts';

export const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function hub(t: TestContext, options: NonNullable<Parameters<typeof writeRig>[1]> = {}) {
  const zone = new FakeZone('UTC');
  const net = new VendorNet(t, new FakeClock(options.startMs));
  t.after(() => { if (net.escaped.length) throw new Error(net.escaped.join('\n')); });
  const r = await writeRig(t, {
    ...options, services: { http: net.transport, zone: zone.read, ...options.services }, engine: { http: net.transport, zone: zone.read, ...options.engine },
  });
  return { ...r, net, zone, instructionFile: join(r.home, 'MAILTRIX.md') };
}

export async function channels(t: TestContext, r: Awaited<ReturnType<typeof hub>>, content: 'minimal' | 'metadata' | 'full' = 'minimal', accountIds = ['primary']) {
  const fake = await FakeChannels.start(r.net);
  await r.services.channels.add({ id: 'hook', kind: 'webhook', content, accountIds }, { url: WEBHOOK_URL, secret: 'fixture signing secret' });
  await r.services.channels.add({ id: 'bot', kind: 'telegram', chatId: '42', content, accountIds }, { token: TELEGRAM_TOKEN });
  await r.services.channels.add({ id: 'team', kind: 'feishu', content, accountIds }, { url: FEISHU_URL });
  return fake;
}
