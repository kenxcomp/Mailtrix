import assert from 'node:assert/strict';
import test from 'node:test';
import { arrives, type Sending } from '../../src/chat/arrives.ts';
import { createSpeaker } from '../../src/chat/speaker.ts';
import { plainMessage, type SendOutcome } from '../../src/chat/transport.ts';
import type { ChatBotKind } from '../../src/domain/contracts/chat-names.ts';
import { FakeClock } from '../support/fakes.ts';

const unclear: SendOutcome = { kind: 'unknown', code: 'timeout' };
const chat = { id: '1', type: 'private' } as const;

async function send(kind: ChatBotKind, outcomes: SendOutcome[], more: Partial<Sending> = {}) {
  const ids: string[] = [];
  const waits: number[] = [];
  const c = { bot: { kind }, sleep: async (ms: number) => { waits.push(ms); }, speaker: { say: async (_chat: unknown, _message: unknown, id: string) => { ids.push(id); return outcomes.shift() ?? { kind: 'sent' } as const; } } } as unknown as Parameters<typeof arrives>[0];
  return { has: await arrives(c, chat, plainMessage('text'), { id: 'name', signal: new AbortController().signal, tries: 3, isWanted: () => true, ...more }), ids, waits };
}

test('after an unclear answer only Feishu gets the message again, under the same name', async () => {
  assert.deepEqual(await send('feishu', [unclear, unclear]), { has: true, ids: ['name', 'name', 'name'], waits: [2_000, 2_000] });
  assert.deepEqual(await send('telegram', [unclear]), { has: false, ids: ['name'], waits: [] });
  assert.equal((await send('feishu', [unclear, unclear, unclear])).has, false);
});

test('a message that was not taken goes again, a refused one or one that nobody may have any more does not', async () => {
  const later: SendOutcome = { kind: 'retry', code: 'rate_limited', retryAfterMs: 9_000 };
  assert.deepEqual(await send('telegram', [later]), { has: true, ids: ['name', 'name'], waits: [9_000] });
  assert.equal((await send('feishu', [{ kind: 'rejected', code: 'channel_rejected' }])).ids.length, 1);
  assert.deepEqual(await send('feishu', [unclear, { kind: 'unwanted' }]), { has: false, ids: ['name', 'name'], waits: [2_000] });
  // Longer than a turn lasts.
  assert.equal((await send('telegram', [{ ...later, retryAfterMs: 10 * 60_000 }])).has, false);
});

test('the pause between two messages begins when the first one is over', async () => {
  const clock = new FakeClock();
  const began: number[] = [];
  const speaker = createSpeaker({ kind: 'telegram', clock, audit: async () => {}, send: async () => { began.push(clock.now().getTime()); await clock.sleep(3_000); return { kind: 'sent' }; } });
  const { signal } = new AbortController();
  const both = Promise.all(['a', 'b'].map((id) => speaker.say(chat, plainMessage(id), id, signal, () => true)));
  for (let i = 0; i < 80; i += 1) await clock.advance(100);
  await both;
  assert.equal(began[1]! - began[0]!, 4_000);
});

test('what is not wanted any more when its turn comes is not sent, and the log has no row for it', async () => {
  const clock = new FakeClock();
  const sent: string[] = [];
  const booked: string[] = [];
  const speaker = createSpeaker({ kind: 'telegram', clock, audit: async ({ kind }) => { booked.push(kind); }, send: async (_chat, _message, id, _signal, may) => { if (!may()) return { kind: 'unwanted' }; sent.push(id); return { kind: 'sent' }; } });
  let isWanted = true;
  const about = { signal: new AbortController().signal, tries: 3, isWanted: () => isWanted };
  const c = { bot: { kind: 'telegram' }, sleep: async () => {}, speaker } as unknown as Parameters<typeof arrives>[0];
  assert.equal(await arrives(c, chat, plainMessage('a'), { id: 'a', ...about }), true);
  const second = arrives(c, chat, plainMessage('b'), { id: 'b', ...about });
  isWanted = false;
  for (let i = 0; i < 20; i += 1) await clock.advance(100);
  assert.equal(await second, false);
  assert.deepEqual([sent, booked], [['a'], ['sent']]);
});
