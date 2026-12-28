import type { RuleAction } from './schemas.ts';
import type { ApprovalAction } from './writes.ts';

/** Frozen vocabulary of the chat bots (plan 4B, section 8). Implementation and tests import it; neither redefines it. */

export const CHAT_BOT_KINDS = ['telegram', 'feishu'] as const;
export type ChatBotKind = (typeof CHAT_BOT_KINDS)[number];
/** `conflict`: another program takes the messages of this bot. `off`: disabled, or no daemon has started it yet. */
export const CHAT_BOT_STATES = ['off', 'starting', 'ok', 'backoff', 'conflict', 'auth_failed', 'credential_missing', 'credential_unavailable'] as const;
export type ChatBotState = (typeof CHAT_BOT_STATES)[number];
/** What of a mail may be written into a chat. There is no `minimal`, because no preview could be shown. */
export const CHAT_CONTENTS = ['metadata', 'full'] as const;
export type ChatContent = (typeof CHAT_CONTENTS)[number];
/** As stored in `chat_bots.host` for a Feishu bot, and its API. Telegram has none. */
export const CHAT_HOSTS = { 'feishu.cn': 'https://open.feishu.cn', 'larksuite.com': 'https://open.larksuite.com' } as const;
export type ChatHost = keyof typeof CHAT_HOSTS;
export const DEFAULT_CHAT_HOST: ChatHost = 'feishu.cn';

export const CHAT_ALLOWED_KINDS = ['user', 'chat'] as const;
export type ChatAllowedKind = (typeof CHAT_ALLOWED_KINDS)[number];
/** A group is every chat with more than the user and the bot. */
export const CHAT_TYPES = ['private', 'group'] as const;
export type ChatType = (typeof CHAT_TYPES)[number];
/** What an id looks like. A Telegram group has a negative one. */
export const CHAT_EXTERNAL_IDS = {
  telegram: { user: /^[1-9]\d{0,19}$/, chat: /^-?[1-9]\d{0,19}$/ },
  feishu: { user: /^ou_[A-Za-z0-9]{1,100}$/, chat: /^oc_[A-Za-z0-9]{1,100}$/ },
} as const satisfies Record<ChatBotKind, Record<ChatAllowedKind, RegExp>>;

export const INBOX_STATES = ['waiting', 'running', 'done'] as const;
export type InboxState = (typeof INBOX_STATES)[number];
export const OUTBOX_STATES = ['pending', 'sending', 'sent', 'failed'] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];
export const CHAT_ENTRY_ROLES = ['user', 'bot', 'tool'] as const;
export type ChatEntryRole = (typeof CHAT_ENTRY_ROLES)[number];

/** `request`: one request of plan 3. `batch`: 2 to 10 of them. The others change something in Mailtrix only. */
export const CONFIRMATION_KINDS = ['request', 'batch', 'instructions', 'category', 'section', 'rule_add', 'rule_enable', 'rule_disable', 'rule_remove'] as const;
export type ConfirmationKind = (typeof CONFIRMATION_KINDS)[number];
export type LocalConfirmationKind = Exclude<ConfirmationKind, 'request' | 'batch'>;
export const CONFIRMATION_STATES = ['preparing', 'waiting', 'accepted', 'finished', 'ended'] as const;
export type ConfirmationState = (typeof CONFIRMATION_STATES)[number];
/** `chat_confirmations.reason` when the state is `finished`. */
export const CONFIRMATION_RESULTS = ['done', 'partial', 'failed', 'unknown'] as const;
export type ConfirmationResult = (typeof CONFIRMATION_RESULTS)[number];
/** The same when it is `ended`. Nothing was changed, except that `interrupted` can end one whose first requests ran. */
export const CONFIRMATION_END_REASONS = [
  'rejected', 'expired', 'superseded', 'changed', 'attempts', 'revoked', 'not_shown', 'interrupted',
  /** Decided at the terminal. */
  'withdrawn',
  /** Too long for a chat, or not allowed at the content level of the bot. Its requests stay open for the terminal. */
  'terminal',
] as const;
export type ConfirmationEndReason = (typeof CONFIRMATION_END_REASONS)[number];
/** `outcome` of `confirmation.refused`. */
export const CONFIRMATION_REFUSALS = ['wrong_code', 'not_shown_yet', 'nothing_waiting'] as const;
export type ConfirmationRefusal = (typeof CONFIRMATION_REFUSALS)[number];

/** The steps of a model. The set is closed: anything else is `llm_invalid_output`. */
export const CHAT_READING_STEPS = ['list_mail', 'search_mail', 'show_mail', 'show_draft', 'list_rules', 'list_sections', 'show_instructions'] as const;
export const CHAT_PREPARING_STEPS = ['draft_new', 'draft_reply', 'draft_forward', 'revise_draft', 'attach', 'detach', 'edit_instructions', 'propose'] as const;
export const CHAT_STEPS = [...CHAT_READING_STEPS, ...CHAT_PREPARING_STEPS, 'reply'] as const;
export type ChatStepName = (typeof CHAT_STEPS)[number];
export const CHAT_PROPOSALS = ['send', 'archive', 'delete', 'label', 'move', 'category', 'section', 'rule_add', 'rule_enable', 'rule_disable', 'rule_remove'] as const;
export type ChatProposal = (typeof CHAT_PROPOSALS)[number];
/** The only actions that a request with the actor `chat` can have. */
export const CHAT_REQUEST_ACTIONS = ['send', 'forward', 'delete', 'label', 'archive', 'move'] as const satisfies readonly ApprovalAction[];
/** The actions of a rule that a chat can add or enable. A rule with another one can only be disabled or removed there. */
export const CHAT_RULE_ACTIONS = ['category', 'severity', 'mute', 'digest_section', 'apply_label', 'archive', 'move_to'] as const satisfies readonly (keyof RuleAction)[];

export const CHAT_COMMANDS = [
  'help', 'account', 'cancel', 'status', 'unread', 'search', 'show', 'draft', 'new', 'reply', 'forward', 'to', 'cc', 'subject', 'body', 'format',
  'attach', 'detach', 'send', 'archive', 'delete', 'label', 'move', 'category', 'section', 'instructions', 'remember', 'rules', 'rule', 'confirm',
] as const;
export type ChatCommand = (typeof CHAT_COMMANDS)[number];
/** Names a mail in a chat. Numbers of a conversation only go up. */
export const MAIL_HANDLE = /^m[1-9]\d{0,8}$/;

/**
 * What may be a code, after spaces at both ends were removed. The first is one only under the conditions of plan 4B,
 * section 6.8; the second always. Group 1 of the first is the code. In the second, group 1 is the name of the bot that was
 * addressed, if there is one, and group 2 the code.
 */
export const BARE_CODE = /^([0-9a-f]{6})$/i;
export const CONFIRM_WITH_CODE = /^(?:confirm|\/confirm(?:@([A-Za-z0-9_]{1,64}))?)\s+([0-9a-f]{6})$/i;

/** The long connection of Feishu. */
export const FEISHU_MESSAGE_EVENT = 'im.message.receive_v1';
export const FEISHU_SOCKET_CODES = { ok: 0, busy: 1, forbidden: 403, authFailed: 514, internal: 1_000_040_343, tooManyConnections: 1_000_040_350 } as const;
/** Domains of the socket address, for the configured host. */
export const FEISHU_SOCKET_DOMAINS = { 'feishu.cn': '.feishu.cn', 'larksuite.com': '.larksuite.com' } as const satisfies Record<ChatHost, string>;

/**
 * Lines that only the program writes into a chat. Each stands on a line of its own. Tests find them by these texts, and
 * the text of a model is cleaned so that it cannot look like `codeLine`.
 */
export const CHAT_TEXT = {
  /** The last line of the last part of a preview, and nowhere else. */
  codeLine: (code: string, chat: ChatType): string => (chat === 'group' ? `To confirm, answer within 15 minutes with: /confirm ${code}` : `To confirm, answer within 15 minutes with this code: ${code}`),
  /** The first line of the preview of a deletion. */
  trash: 'MOVE TO TRASH',
  erase: 'DELETE PERMANENTLY - cannot be undone',
  notShownYet: 'The preview is not complete yet. Wait for its last part.',
  wrongCode: (left: number): string => `That is not the code. Nothing was changed. Attempts left: ${left}`,
  nothingWaiting: 'Nothing waits for a code.',
  /** Also follows `nothingWaiting`, for the newest confirmation of the conversation if that has ended. */
  ended: {
    rejected: 'It was cancelled. Nothing was changed.',
    expired: 'The time for the code is over. Nothing was changed.',
    superseded: 'A newer proposal took its place. Nothing was changed.',
    changed: 'Something has changed since the preview. Nothing was changed by the code. Ask for a new preview.',
    attempts: 'Too many wrong codes. Nothing was changed.',
    revoked: 'The settings of this bot were changed. Nothing was changed by the code.',
    not_shown: 'The preview could not be delivered completely, so there is no code. Ask for it again.',
    interrupted: 'Mailtrix was stopped before everything was done. What was not started will not be done.',
    withdrawn: 'It was decided at the terminal.',
    terminal: 'This cannot be shown completely in this chat. Decide about it at the terminal: mailtrix approval list',
  } satisfies Record<ConfirmationEndReason, string>,
  /** The first line of the report about confirmed work. */
  finished: {
    done: 'Done.',
    partial: 'Only a part was done.',
    failed: 'It was not done.',
    unknown: 'It is not known whether this was done. Look into the mailbox before you ask again.',
  } satisfies Record<ConfirmationResult, string>,
  oldMessages: (count: number): string => `${count} older ${count === 1 ? 'message was' : 'messages were'} not acted on. Send again what is still needed.`,
  inboxFull: 'Too many messages wait already. This one was not taken.',
  noModel: 'No model answers for this account. The commands work without one: /help',
  /** `chat test --send`. */
  test: 'Mailtrix can write into this chat.',
} as const;
/**
 * The first line of the system text of each question for a chat, so that a scripted model knows which one it answers. The
 * question that writes the text of a new draft is the one of plan 3.
 */
export const CHAT_QUESTIONS = {
  step: 'You help one user with their email in a chat, one step at a time.',
  instructions: 'You change the standing instructions of one user.',
  revise: 'You revise the text of an email that one user is writing.',
} as const;
export type ChatQuestion = keyof typeof CHAT_QUESTIONS;

/** Finds the code in a message of the bot. */
export const CODE_LINE = /^To confirm, answer within 15 minutes with(?:: \/confirm| this code:) ([0-9a-f]{6})$/m;
