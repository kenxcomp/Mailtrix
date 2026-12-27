import { LIMITS } from '../../domain/contracts/limits.ts';

export interface EventPart { id: string; count: number; index: number; bytes: Uint8Array }
interface Pending { count: number; parts: Map<number, Uint8Array>; size: number; since: number }

/** Events that are being put together at the same time. The oldest one goes first. */
const PENDING_MAX = 16;

/** Puts an event together that came in several frames. One that does not become complete in time is forgotten: Feishu pushes it again. */
export class EventParts {
  readonly #pending = new Map<string, Pending>();

  /** The complete event, null while something of it is missing, or `invalid` for a part that cannot belong to one. */
  add({ id, count, index, bytes }: EventPart, now: number): Uint8Array | null | 'invalid' {
    for (const [other, { since }] of this.#pending) if (now - since >= LIMITS.chatEventPartsMs || now < since) this.#pending.delete(other);
    if (!Number.isInteger(count) || count < 1 || count > LIMITS.chatEventPartsMax || !Number.isInteger(index) || index < 0 || index >= count) return 'invalid';
    if (count === 1) return bytes;
    const known = this.#pending.get(id);
    if (known && known.count !== count) { this.#pending.delete(id); return 'invalid'; }
    if (!known && this.#pending.size >= PENDING_MAX) this.#pending.delete(this.#pending.keys().next().value!);
    const event = known ?? { count, parts: new Map<number, Uint8Array>(), size: 0, since: now };
    this.#pending.set(id, event);
    if (event.parts.has(index)) return null;
    event.parts.set(index, bytes);
    event.size += bytes.length;
    if (event.size > LIMITS.chatEventMaxBytes) { this.#pending.delete(id); return 'invalid'; }
    if (event.parts.size < count) return null;
    this.#pending.delete(id);
    return new Uint8Array(Buffer.concat(Array.from({ length: count }, (_, at) => event.parts.get(at)!)));
  }
}
