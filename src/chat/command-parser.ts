import { CHAT_COMMANDS, MAIL_HANDLE, type ChatCommand } from '../domain/contracts/chat-names.ts';
import { chatStepSchema, type ChatStep } from '../domain/contracts/chat-schemas.ts';
import type { DraftKind } from '../domain/contracts/writes.ts';

/** What a command asks for. Most are the same steps that a model has, so that both take the same way from here on. */
export type Command =
  | { does: 'help' | 'cancel' | 'status' | 'uploads' }
  | { does: 'account'; id: string | null }
  | { does: 'step'; step: ChatStep }
  /** A draft whose text follows. */
  | { does: 'draft'; kind: DraftKind; mail?: string; to?: string[] }
  | { does: 'body' | 'remember'; text: string };
/** `foreign`: for another bot of the group. `unknown`: no such command. `usage`: how it is written. Null: no command at all. */
export type CommandReading = Command | 'foreign' | 'unknown' | { usage: string } | null;

export const USAGE: Record<ChatCommand, string> = {
  help: '/help', account: '/account [<id>]', cancel: '/cancel', status: '/status', unread: '/unread', search: '/search <text>', show: '/show <mail>',
  draft: '/draft', new: '/new <address>...', reply: '/reply <mail> [all]', forward: '/forward <mail> <address>...',
  to: '/to <address>...', cc: '/cc <address>...|none', subject: '/subject <text>', body: '/body <text>', format: '/format plain|markdown',
  attach: '/attach [<n>] or /attach original [all|<n>...]', detach: '/detach <n>', send: '/send',
  archive: '/archive <mail>...', delete: '/delete <mail> [permanent]', label: '/label <mail>... <label>', move: '/move <mail>... <folder>',
  category: '/category <mail> <category|reset>', section: '/section <mail> <section|none>', instructions: '/instructions', remember: '/remember <text>',
  rules: '/rules', rule: '/rule add <json> | enable <n> | disable <n> | remove <n>', confirm: '/confirm <code>',
};

const COMMAND = /^\/([A-Za-z0-9_]*)(?:@([A-Za-z0-9_]*))?(?:\s+|$)/;

/** Reads the first word as a command. Everything that begins with "/" is one, so a mistyped one never goes to a model. Pure. */
export function parseCommand(typed: string, botName: string): CommandReading {
  const text = typed.trim();
  if (!text.startsWith('/')) return null;
  const head = COMMAND.exec(text);
  if (!head) return 'unknown';
  if (head[2] !== undefined && head[2].toLowerCase() !== botName.toLowerCase()) return 'foreign';
  const name = head[1]!.toLowerCase();
  // Telegram sends this one when somebody opens the chat for the first time.
  if (name === 'start') return { does: 'help' };
  if (!isCommand(name)) return 'unknown';
  const wish = wishOf(name, text.slice(head[0].length));
  if (wish === null) return { usage: USAGE[name] };
  if (!('step' in wish)) return wish;
  const step = chatStepSchema.safeParse(wish);
  return step.success ? { does: 'step', step: step.data } : { usage: USAGE[name] };
}
const isCommand = (name: string): name is ChatCommand => (CHAT_COMMANDS as readonly string[]).includes(name);

const propose = (proposal: object) => ({ step: 'propose', proposal });
/** The same in a list that a person separates with spaces or commas. */
const words = (rest: string): string[] => rest.split(/[\s,;]+/).filter((word) => word !== '');
const handleOf = (word: string | undefined): string | null => (word !== undefined && MAIL_HANDLE.test(word.toLowerCase()) ? word.toLowerCase() : null);
const numberOf = (word: string | undefined): number => (word !== undefined && /^\d{1,9}$/.test(word) ? Number(word) : NaN);

function wishOf(name: ChatCommand, rest: string): Command | { step: string; [key: string]: unknown } | null {
  const [first, second, ...more] = words(rest);
  const none = first === undefined;
  const mail = handleOf(first);
  switch (name) {
    case 'help': case 'cancel': case 'status': return { does: name };
    case 'account': return second === undefined ? { does: 'account', id: first ?? null } : null;
    case 'unread': return { step: 'list_mail' };
    case 'search': return { step: 'search_mail', query: rest.trim() };
    case 'show': return mail === null || second !== undefined ? null : { step: 'show_mail', mail };
    case 'draft': return { step: 'show_draft' };
    case 'new': return none ? null : { does: 'draft', kind: 'new', to: words(rest) };
    case 'reply': return mail === null || (second !== undefined && second.toLowerCase() !== 'all') || more.length > 0 ? null : { does: 'draft', kind: second === undefined ? 'reply' : 'reply_all', mail };
    case 'forward': return mail === null || second === undefined ? null : { does: 'draft', kind: 'forward', mail, to: words(rest).slice(1) };
    case 'to': return { step: 'revise_draft', to: words(rest) };
    case 'cc': return none ? null : { step: 'revise_draft', cc: first.toLowerCase() === 'none' && second === undefined ? [] : words(rest) };
    case 'subject': return rest.trim() === '' ? null : { step: 'revise_draft', subject: rest.trim() };
    case 'body': return rest.trim() === '' ? null : { does: 'body', text: rest };
    case 'format': return { step: 'revise_draft', format: rest.trim().toLowerCase() };
    case 'attach': {
      if (none) return { does: 'uploads' };
      if (first.toLowerCase() !== 'original') return second === undefined ? { step: 'attach', upload: numberOf(first) } : null;
      return { step: 'attach', original: second === undefined || (second.toLowerCase() === 'all' && more.length === 0) ? 'all' : [second, ...more].map(numberOf) };
    }
    case 'detach': return second === undefined ? { step: 'detach', file: numberOf(first) } : null;
    case 'send': return none ? propose({ action: 'send' }) : null;
    case 'archive': return propose({ action: 'archive', mail: handles(words(rest)) });
    case 'delete': return second === undefined ? propose({ action: 'delete', mail }) : second.toLowerCase() === 'permanent' && more.length === 0 ? propose({ action: 'delete', mail, permanent: true }) : null;
    case 'label': case 'move': {
      const { mails, value } = named(rest);
      return propose({ action: name, mail: mails, [name === 'label' ? 'label' : 'folder']: value });
    }
    case 'category': return second === undefined || more.length > 0 ? null : propose({ action: 'category', mail, category: second.toLowerCase() });
    case 'section': return second === undefined || more.length > 0 ? null : propose({ action: 'section', mail, section: second });
    case 'instructions': return { step: 'show_instructions' };
    case 'remember': return rest.trim() === '' ? null : { does: 'remember', text: rest };
    case 'rules': return { step: 'list_rules' };
    case 'rule': return ruleWish(rest);
    // One with a code never comes here.
    case 'confirm': return null;
  }
}

/** Null for a word that is no name of a mail: the check of the step then refuses all of it. */
const handles = (names: readonly string[]): (string | null)[] => [...new Set(names.map(handleOf))];

/** Names of mail, and after them one name that can hold spaces. If every word looks like mail, the last one is that name. */
function named(rest: string): { mails: string[]; value: string } {
  const mails = new Set<string>();
  let left = rest.trim();
  for (;;) {
    const next = /^(\S+?)[\s,;]+(?=\S)/.exec(left);
    const mail = handleOf(next?.[1]);
    if (!next || mail === null) return { mails: [...mails], value: left };
    mails.add(mail);
    left = left.slice(next[0].length);
  }
}

function ruleWish(rest: string): { step: string; proposal: object } | null {
  const [, verb = '', value = ''] = /^(\S+)\s+([\s\S]+)$/.exec(rest.trim()) ?? [];
  if (verb.toLowerCase() === 'add') {
    try { return propose({ action: 'rule_add', rule: JSON.parse(value) as unknown }); } catch { return null; }
  }
  return ['enable', 'disable', 'remove'].includes(verb.toLowerCase()) ? propose({ action: `rule_${verb.toLowerCase()}`, rule: numberOf(value.trim()) }) : null;
}
