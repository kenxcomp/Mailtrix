import type { ChatProposalInput } from '../../domain/contracts/chat-schemas.ts';
import type { ChatContext, Turn } from '../context.ts';
import { proposeCategory, proposeSection } from './classification.ts';
import { proposeMail } from './mail.ts';
import { proposeRule } from './rules.ts';
import { proposeSending } from './sending.ts';

/** Every change that a chat can ask for, apart from the instructions. Shows the preview, or resolves with why there is none. */
export function proposeChange(c: ChatContext, t: Turn, wish: ChatProposalInput): Promise<string | null> {
  switch (wish.action) {
    case 'send': return proposeSending(c, t);
    case 'archive': case 'delete': case 'label': case 'move': return proposeMail(c, t, wish);
    case 'category': return proposeCategory(c, t, wish);
    case 'section': return proposeSection(c, t, wish);
    default: return proposeRule(c, t, wish);
  }
}
