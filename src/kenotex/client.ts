import { z } from 'zod';
import type { KenotexItems } from '../actions/ports.ts';
import { cleanLine } from '../compose/text.ts';
import type { KenotexContent } from '../domain/contracts/write-schemas.ts';
import { CERTAIN_REFUSALS } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { requestVerified, type KenotexAnswer, type KenotexOptions, type KenotexRequest } from './connection.ts';
import { isAllDay } from './item.ts';

export interface KenotexCategory { id: string; name: string }
type ItemKind = Parameters<KenotexItems['create']>[0];

const success = <T>(data: z.ZodType<T>) => z.object({ ok: z.literal(true), data });
const createdSchema = success(z.object({ id: z.string().min(1) }));
const categoriesSchema = success(z.array(z.object({ id: z.string().regex(/^[\x21-\x7e]{1,200}$/), name: z.string() })));
const itemsSchema = success(z.array(z.object({ description: z.string().nullish() })));
const failureSchema = z.object({ ok: z.literal(false), error: z.object({ code: z.string().regex(/^[A-Z][A-Z_]{0,39}$/) }) });
/** More than a user has open, so that the new item is among them. */
const LOOKUP_LIMIT = 1000;

/** The categories, with the identity of the Kenotex that was asked. `expected`: that of the enabled one, null before that. */
export async function readCategories(options: KenotexOptions, expected: string | null, signal: AbortSignal): Promise<{ identity: string; categories: KenotexCategory[] }> {
  const answer = await requestVerified(options, expected, { method: 'GET', path: '/v1/categories' }, signal);
  const found = answer.status === 200 ? categoriesSchema.safeParse(answer.body) : null;
  if (!found?.success) throw refusal(answer);
  const { redactor } = options;
  // They are shown and stored, so a server that sends the token back must not get it there.
  const categories = found.data.data.filter(({ id }) => redactor.redact(id) === id).map(({ id, name }) => ({ id, name: redactor.redact(cleanLine(name, 200)) }));
  return { identity: answer.identity, categories };
}

/** Creates items, each with one request. An unclear one is looked for, once, and never created again. */
export function createKenotexItems(options: KenotexOptions): KenotexItems {
  return {
    async create(kind, content, dispatch, signal) {
      let answer: KenotexAnswer | null;
      try {
        answer = await requestVerified(options, content.identity, creation(kind, content), signal, dispatch);
      } catch (error) {
        if (!(error instanceof MailtrixError) || error.requestSent !== true) throw error;
        answer = null;
      }
      if (answer && createdSchema.safeParse(answer.body).success && (answer.status === 200 || answer.status === 201)) return;
      if (answer && CERTAIN_REFUSALS.has(answer.status)) throw refusal(answer);
      if (!await exists(options, kind, content, signal)) throw new MailtrixError('outcome_unknown', 'it is not known whether Kenotex has created the item');
    },
  };
}

function creation(kind: ItemKind, { title, description, deadline, start, end, category }: KenotexContent): KenotexRequest {
  return kind === 'kenotex_todo'
    ? { method: 'POST', path: '/v1/todos', body: { title, categoryId: category!.id, description, ...(deadline === null ? {} : { deadline }) } }
    : { method: 'POST', path: '/v1/events', body: { title, startDate: start!, endDate: end!, allDay: isAllDay(start!), description } };
}

/** Whether an item with this marker is there. No answer proves nothing. */
async function exists(options: KenotexOptions, kind: ItemKind, { identity, description, start, end }: KenotexContent, signal: AbortSignal): Promise<boolean> {
  const path = kind === 'kenotex_todo' ? `/v1/todos?filter=all&limit=${LOOKUP_LIMIT}` : `/v1/events?from=${start!.slice(0, 10)}&to=${end!.slice(0, 10)}`;
  const marker = description.split('\n').at(-1)!;
  try {
    const answer = await requestVerified(options, identity, { method: 'GET', path }, signal);
    const items = itemsSchema.safeParse(answer.body);
    return items.success && items.data.data.some((item) => item.description?.includes(marker) ?? false);
  } catch {
    return false;
  }
}

/** Kenotex got the request and did nothing. Only the code of its answer is kept. */
function refusal({ status, body }: KenotexAnswer): MailtrixError {
  const failure = failureSchema.safeParse(body);
  const why = failure.success ? failure.data.error.code : `status ${status}`;
  if (status === 429) return new MailtrixError('rate_limited', `Kenotex has too much to do (${why})`);
  return new MailtrixError(status === 400 || status === 422 ? 'invalid_input' : 'kenotex_unavailable', `Kenotex refused the request (${why})`, { requestSent: true });
}
