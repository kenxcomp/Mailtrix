import type { ChatStep } from '../domain/contracts/chat-schemas.ts';
import type { ChatContext, Turn } from './context.ts';
import { attachOriginal, attachUpload, detachFile, reviseDraft, startDraft } from './drafting.ts';
import { editInstructions } from './instruction-editor.ts';
import { proposeChange } from './proposals/index.ts';
import { messageOf } from './targets.ts';
import { listMail, listRules, listSections, showDraft, showInstructions, showMail, type View } from './views.ts';

/**
 * What a step led to. `ended`: the program has shown a preview, or `text` says why there is none, and nothing follows in this
 * turn. Steps of a model and commands of the user come here alike, so neither can do more than the other.
 */
export type StepResult = View | { ended: true; text: string | null };

export async function takeStep(c: ChatContext, t: Turn, step: Exclude<ChatStep, { step: 'reply' }>): Promise<StepResult> {
  switch (step.step) {
    case 'list_mail': return listMail(c, t, { ...(step.min_severity === undefined ? {} : { min_severity: step.min_severity }), ...(step.limit === undefined ? {} : { limit: step.limit }) });
    case 'search_mail': return listMail(c, t, { query: step.query, ...(step.from === undefined ? {} : { from: step.from }), ...(step.limit === undefined ? {} : { limit: step.limit }) });
    case 'show_mail': return showMail(c, t, messageOf(c.db, t, step.mail), step.mail);
    case 'show_draft': break;
    case 'list_rules': return listRules(c, t);
    case 'list_sections': return listSections(c, t);
    case 'show_instructions': return showInstructions(c);
    case 'draft_new': await startDraft(c, t, { kind: 'new', ...defined(step) }); break;
    case 'draft_reply': await startDraft(c, t, { kind: step.all ? 'reply_all' : 'reply', ...defined(step) }); break;
    case 'draft_forward': await startDraft(c, t, { kind: 'forward', ...defined(step) }); break;
    case 'revise_draft': await reviseDraft(c, t, defined(step)); break;
    case 'attach': if (step.upload === undefined) await attachOriginal(c, t, step.original!); else await attachUpload(c, t, step.upload); break;
    case 'detach': await detachFile(c, t, step.file); break;
    case 'edit_instructions': return { ended: true, text: await editInstructions(c, t) };
    case 'propose': return { ended: true, text: await proposeChange(c, t, step.proposal) };
  }
  return showDraft(c, t);
}

type Defined<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
/** Without the keys that hold nothing, as the types of the program want it. */
function defined<T extends object>(step: T): { [K in Defined<T>]: T[K] } & { [K in Exclude<keyof T, Defined<T>>]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(step).filter(([, value]) => value !== undefined)) as ReturnType<typeof defined<T>>;
}
