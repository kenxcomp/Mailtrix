import { LIMITS } from '../domain/contracts/limits.ts';
import type { InboundMessage } from './transport.ts';

/** Who may speak, as it is stored at this moment. */
export interface Access { enabled: boolean; discover: boolean; enabledAt: number | null; userIds: readonly string[]; chatIds: readonly string[] }
/** `not_a_person` and `stranger`: no effect at all (invariant I-32). `old`: only their number is told. */
export type Admission = 'admitted' | 'not_a_person' | 'stranger' | 'old';

/** Decides before anything else looks at a message. Pure. An empty list admits nobody. */
export function admit(message: Pick<InboundMessage, 'isPerson' | 'userId' | 'chatId' | 'sentAt'>, access: Access, now: number): Admission {
  if (!message.isPerson) return 'not_a_person';
  if (!access.enabled || access.discover || access.enabledAt === null || !access.userIds.includes(message.userId) || !access.chatIds.includes(message.chatId)) return 'stranger';
  // Telegram gives whole seconds.
  const since = Math.floor(access.enabledAt / 1000) * 1000;
  return message.sentAt < since || now - message.sentAt > LIMITS.chatMessageMaxAgeMs ? 'old' : 'admitted';
}
