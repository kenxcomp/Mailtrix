import { instructionsInForce } from '../../app/instruction-state.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { validInstructions } from '../../instructions/source.ts';
import { propose } from '../confirm.ts';
import type { ChatContext, Turn } from '../context.ts';

/** A new text of `MAILTRIX.md` (plan 4B, section 6.10). `basedOn`: the digest of the text that it was made from. */
export function proposeInstructions(c: ChatContext, t: Turn, text: string, basedOn: string): Promise<string | null> {
  const valid = validInstructions(text);
  return propose(c, t.conversationId, t.inboxId, () => {
    const { text: now, sha256 } = usable(c);
    if (sha256 !== basedOn) throw new MailtrixError('conflict', 'the instructions were changed meanwhile; ask again');
    if (now === valid) throw new MailtrixError('conflict', 'this would change nothing');
    return { accountId: null, local: { kind: 'instructions', content: { value: { text: valid }, replaces: sha256 } } };
  });
}

/** One more line at the end, as the user typed it. Needs no model. */
export function proposeLine(c: ChatContext, t: Turn, line: string): Promise<string | null> {
  const { text, sha256 } = usable(c);
  return proposeInstructions(c, t, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line.replace(/\s*[\r\n]+\s*/g, ' ').trim()}\n`, sha256);
}

/** A file that cannot be read would be replaced without anybody having seen it. */
export function usable(c: Pick<ChatContext, 'db' | 'home'>): { text: string; sha256: string } {
  const { text, sha256, problem } = instructionsInForce(c.db, c.home);
  if (problem !== null && problem !== 'missing') throw new MailtrixError('conflict', `MAILTRIX.md cannot be used now (${problem}); repair it at the terminal`);
  return { text, sha256 };
}
