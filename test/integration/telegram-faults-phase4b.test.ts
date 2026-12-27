import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';

for (const [id, kind] of [['TG-02', 'telegram'], ['FS-02', 'feishu']] as const) {
  test(`${id} ${kind} reaches a bounded plateau under repeated upstream errors and keeps retrying`, chatTimeout, async (t) => {
    const r = await chatRig(t, kind);
    await r.add();
    r.chats.enable(botId);
    const host = kind === 'telegram' ? r.telegram.host : r.fs.host;
    const target = kind === 'telegram' ? '/getUpdates' : '/callback/ws/endpoint';
    const matches = ({ url }: { url: URL }) => url.pathname.endsWith(target);
    const attempts = () => host.requests.filter(matches).map(({ at }) => at);
    host.intercept = (request) => matches(request) ? { status: 503, json: { error: 'fixture unavailable' } } : undefined;
    const engine = await r.open({ random: () => 0.5 });
    await engine.start();
    await until('first upstream error attempt', () => attempts().length);
    // Step regular time so wake detection cannot reset a backoff. The small
    // wall-clock yields allow the loopback HTTP exchange to complete each step.
    const quantum = 1_000;
    const deadline = performance.now() + 14_000;
    for (let i = 0; i < 16 * (LIMITS.chatBackoffCapMs / quantum + 3) && attempts().length < 16 && performance.now() < deadline; i += 1) {
      await r.clock.advance(quantum);
      await delay(1);
    }
    const times = attempts();
    assert.ok(times.length >= 16, `only ${times.length} upstream attempts; backoff stopped or exceeded the cap`);
    const gaps = times.slice(1).map((at, i) => at - times[i]!);
    assert.ok(gaps.every((gap) => gap > 0 && gap <= LIMITS.chatBackoffCapMs + 3 * quantum), gaps.join(', '));
    const plateau = gaps.slice(-4);
    assert.ok(Math.min(...plateau) >= LIMITS.chatBackoffCapMs / 2 - 2 * quantum, plateau.join(', '));
    assert.ok(Math.max(...plateau) - Math.min(...plateau) <= 3 * quantum, plateau.join(', '));
    assert.ok(Math.min(...plateau) > gaps[0]!, 'backoff grows before the plateau');
    host.intercept = () => undefined;
    const ready = () => kind === 'telegram' ? r.tg.polls.length > 0 : r.fs.links.some((link) => !link.closed);
    await until('bot connects when the vendor comes back', ready, () => r.clock.advance(10_000));
  });
}
