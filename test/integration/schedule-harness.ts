import type { TestContext } from 'node:test';
import type { NewSchedule } from '../../src/app/hub-services.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { answer } from './harness.ts';
import type { hub } from './hub-harness.ts';

export const minute = 60_000;
export const hourly = { id: 'morning', kind: 'briefing', cron: '@hourly', timezone: 'UTC' } satisfies NewSchedule;
export type Hub = Awaited<ReturnType<typeof hub>>;

export async function model(t: TestContext, r: Pick<Hub, 'services' | 'account'>, options: { local?: boolean; dailyLimit?: number } = {}) {
  const http = await MockHttpServer.start();
  t.after(() => http.stop());
  await r.services.llm.add({
    id: 'model', provider: 'openai-compatible', baseUrl: http.url + '/v1',
    model: 'fixture', runsLocally: options.local ?? true,
    ...(options.dailyLimit === undefined ? {} : { dailyLimit: options.dailyLimit }),
  }, null);
  r.services.llm.assign(r.account.id, 'model');
  http.reply = () => ({ body: answer() });
  return http;
}

export function question(body: string): { system: string; user: string } {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
  return {
    system: messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n'),
    user: messages.filter(({ role }) => role === 'user').map(({ content }) => content).join('\n'),
  };
}
