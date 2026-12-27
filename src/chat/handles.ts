import { LIMITS } from '../domain/contracts/limits.ts';

/** Short names for mail in one conversation. Numbers only go up, so an old name never means another mail. */
export interface Handles { next: number; messages: Record<string, number> }
export const NO_HANDLES: Handles = { next: 1, messages: {} };

/** The name of a message, a new one if it has none yet. Above the limit the oldest names go. */
export function nameMail(handles: Handles, messageId: number): { handles: Handles; handle: string } {
  const known = handleOf(handles, messageId);
  if (known !== null) return { handles, handle: known };
  const handle = `m${handles.next}`;
  const kept = [...Object.entries(handles.messages), [handle, messageId] as const].slice(-LIMITS.chatHandlesMax);
  return { handles: { next: handles.next + 1, messages: Object.fromEntries(kept) }, handle };
}
export const handleOf = (handles: Handles, messageId: number): string | null => Object.entries(handles.messages).find(([, id]) => id === messageId)?.[0] ?? null;
/** Never a guess: null for everything that was not shown here. */
export const mailOf = (handles: Handles, handle: string): number | null => (Object.hasOwn(handles.messages, handle) ? handles.messages[handle]! : null);
/** After a change of the account nothing of the old one can be named, and no number comes again. */
export const forgetMail = ({ next }: Handles): Handles => ({ next, messages: {} });
