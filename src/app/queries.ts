import type { DatabaseSync } from 'node:sqlite';
import { wrapTruncated } from '../content/boundary.ts';
import { dayBounds, localDay } from '../digest/catalog.ts';
import { compareSections, createSectionResolver } from '../digest/sections.ts';
import { SEVERITIES, type AccountState, type Category, type Severity } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { NO_SECTION } from '../domain/contracts/settings.ts';
import { TOOL_SCHEMAS, type ToolInput, type ToolName, type ToolResult } from '../domain/contracts/schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock } from '../domain/ports.ts';
import type { DigestSection } from '../domain/types.ts';
import { loadRulebook } from '../storage/rulebook.ts';
import { listSections, sectionBasis } from '../storage/section-store.ts';
import { loadSubject } from '../storage/subjects.ts';
import { readTransaction } from '../storage/transaction.ts';
import { IS_UNREAD, IS_VISIBLE } from '../storage/visibility.ts';
import { applyRules, decide } from '../triage/rule-engine.ts';
import { decodeCursor, page } from './read/cursor.ts';
import { Filter } from './read/filter.ts';
import { MESSAGE_COLUMNS, MESSAGE_TABLES, NEWEST_FIRST, toMessageRow, wrapNullable, type SqlRow } from './read/rows.ts';
import { addSearch, addSender } from './read/search.ts';
import { readThread } from './read/thread.ts';

/** One read transaction per call. Input is validated against TOOL_SCHEMAS (`invalid_input`). */
export type Queries = { [T in ToolName]: (input: ToolInput<T>) => ToolResult<T> };

/** `accounts` limits every query to those ids. Must not import Keychain, IMAP or LLM code. */
export function createQueries(db: DatabaseSync, options: { accounts?: string[]; clock: Clock }): Queries {
  const allowed = options.accounts ? new Set(options.accounts) : null;

  /** Limits `column` to one account, or to all that may be seen. */
  const scope = (filter: Filter, column: string, accountId?: string): Filter => {
    if (accountId !== undefined) {
      const exists = (!allowed || allowed.has(accountId)) && db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId);
      if (!exists) throw new MailtrixError('not_found', 'no such account');
      return filter.add(`${column} = ?`, accountId);
    }
    return allowed ? filter.add(`${column} IN (SELECT value FROM json_each(?))`, JSON.stringify([...allowed])) : filter;
  };

  const listMessages = (filter: Filter, limit: number = LIMITS.listLimitDefault, cursor?: string) => {
    if (cursor !== undefined) {
      const { at, id } = decodeCursor(cursor);
      filter.add('(m.received_at, m.id) < (?, ?)', at, id);
    }
    const found = db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_TABLES} WHERE ${filter.sql} ORDER BY ${NEWEST_FIRST} LIMIT ?`).all(...filter.params, limit + 1);
    const { rows, next } = page(found, limit, (r) => ({ at: Number(r['received_at']), id: Number(r['id']) }));
    return { messages: rows.map((r) => toMessageRow(r)), next_cursor: next };
  };

  /** One per call, because rules and mail may change between two calls. */
  const sectionResolver = () => {
    const rules = loadRulebook(db).rules.filter((rule) => rule.enabled);
    const usesSections = rules.some(({ action }) => action.digest_section !== undefined);
    return createSectionResolver(listSections(db), (id) => sectionBasis(db, id), (messageId) => {
      if (!usesSections) return null;
      const category = (db.prepare('SELECT category FROM triage_results WHERE message_id = ?').get(messageId)?.['category'] ?? null) as Category | null;
      return applyRules(rules, loadSubject(db, messageId)!, category).digestSection;
    });
  };
  /** The section that a filter selects. */
  const wantedSection = (id: string): string | null => {
    if (id === NO_SECTION) return null;
    if (!listSections(db).some((section) => section.id === id)) throw new MailtrixError('not_found', 'no such section');
    return id;
  };

  const list: Queries = {
    list_accounts() {
      const filter = scope(new Filter(), 'a.id');
      const rows = db.prepare(`SELECT a.id, a.label, a.provider, s.state, s.last_success_at,
          (SELECT count(*) FROM messages m WHERE m.account_id = a.id AND ${IS_UNREAD}) AS unread_count
        FROM accounts a LEFT JOIN account_status s ON s.account_id = a.id WHERE ${filter.sql} ORDER BY a.id`).all(...filter.params);
      return {
        accounts: rows.map((r) => ({
          id: String(r['id']), label: String(r['label']), provider: String(r['provider']), state: (r['state'] ?? 'ok') as AccountState,
          last_success_at: r['last_success_at'] as number | null, unread_count: Number(r['unread_count']),
        })),
      };
    },

    list_unread({ account_id, min_severity, limit, cursor }) {
      const filter = scope(new Filter().add(IS_UNREAD), 'm.account_id', account_id);
      // Mail that was not triaged yet has no severity and is left out.
      if (min_severity) filter.add('r.severity IN (SELECT value FROM json_each(?))', JSON.stringify(SEVERITIES.slice(SEVERITIES.indexOf(min_severity))));
      return listMessages(filter, limit, cursor);
    },

    search_emails({ query, account_id, from, after, before, limit, cursor }) {
      const filter = scope(new Filter().add(IS_VISIBLE), 'm.account_id', account_id);
      addSearch(filter, query);
      if (from !== undefined) addSender(filter, from);
      if (after !== undefined) filter.add('m.received_at >= ?', after);
      if (before !== undefined) filter.add('m.received_at < ?', before);
      return listMessages(filter, limit, cursor);
    },

    get_thread({ thread_id, max_tokens = LIMITS.threadTokensDefault, include_quoted = false }) {
      const id = rowId(thread_id);
      const filter = scope(new Filter().add('t.id = ?', id), 't.account_id');
      const thread = db.prepare(`SELECT 1 FROM threads t WHERE ${filter.sql}`).get(...filter.params)
        ? readThread(db, id, { maxTokens: max_tokens, includeQuoted: include_quoted }) : null;
      if (!thread) throw new MailtrixError('not_found', 'no such thread');
      return thread;
    },

    classify_and_summarize({ message_id }) {
      const id = rowId(message_id);
      const filter = scope(new Filter().add('m.id = ?', id).add(IS_VISIBLE), 'm.account_id');
      const subject = db.prepare(`SELECT 1 FROM messages m WHERE ${filter.sql}`).get(...filter.params) ? loadSubject(db, id) : null;
      if (!subject) throw new MailtrixError('not_found', 'no such message');
      const rulebook = loadRulebook(db);
      const stored = db.prepare('SELECT * FROM triage_results WHERE message_id = ?').get(id);
      const user = applyRules(rulebook.rules, subject, (stored?.['category'] ?? null) as Category | null);
      const result = stored ? {
        engine: stored['engine'] as 'llm' | 'rules', summary: String(stored['summary']), reason: stored['reason'],
        category: user.category ?? (stored['category'] as Category), severity: user.severity ?? (stored['severity'] as Severity),
      } : decide(subject, rulebook.rules, null, null);
      return {
        message_id: String(id), category: result.category, severity: result.severity, engine: result.engine,
        summary: wrapTruncated(result.summary, LIMITS.outSummary).text, reason: wrapNullable(result.reason, LIMITS.outSummary),
        security: { level: subject.security.level, codes: subject.security.codes },
        stale: stored !== undefined && Number(stored['rulebook_version']) !== rulebook.version,
      };
    },

    list_rules() {
      const { version, rules, preferences } = loadRulebook(db);
      return {
        version,
        rules: rules.filter(({ match }) => !allowed || match.account_id === undefined || allowed.has(match.account_id)).map((rule) => ({ ...rule, id: String(rule.id) })),
        preferences: preferences.map(({ id, text }) => ({ id: String(id), text })),
      };
    },

    get_digest({ date = localDay(options.clock.now()), account_id, section }) {
      const sectionOf = sectionResolver();
      const wanted = section === undefined ? undefined : wantedSection(section);
      const { start, end } = dayBounds(date);
      const filter = scope(new Filter().add('d.received_at >= ? AND d.received_at < ?', start, end).add(IS_VISIBLE), 'm.account_id', account_id);
      const rows = db.prepare(`SELECT ${MESSAGE_COLUMNS}, d.subscription_id FROM ${MESSAGE_TABLES} JOIN digest_entries d ON d.message_id = m.id
        WHERE ${filter.sql} ORDER BY ${NEWEST_FIRST}`).all(...filter.params);
      const newest = (messages: SqlRow[]) => Number(messages[0]!['received_at']);
      const groups = [...Map.groupBy(rows, (r) => Number(r['subscription_id']))]
        .filter(([id]) => wanted === undefined || (sectionOf(id)?.id ?? null) === wanted)
        .sort(([a, x], [b, y]) => compareSections(sectionOf(a), sectionOf(b)) || newest(y) - newest(x) || b - a);
      const read = db.prepare('SELECT * FROM subscriptions WHERE id = ?');
      return {
        date,
        subscriptions: groups.map(([id, messages]) => ({
          ...toSubscription({ ...read.get(id), message_count: messages.length, first_seen_at: messages.at(-1)!['received_at'], last_seen_at: newest(messages) }, sectionOf(id)),
          messages: messages.map((r) => toMessageRow(r)),
        })),
      };
    },

    list_subscriptions({ account_id, section, limit = LIMITS.listLimitDefault, cursor }) {
      const sectionOf = sectionResolver();
      const filter = scope(new Filter(), 's.account_id', account_id);
      if (section !== undefined) {
        const wanted = wantedSection(section);
        const all = db.prepare(`SELECT s.id FROM subscriptions s WHERE ${filter.sql}`).all(...filter.params).map((r) => Number(r['id']));
        filter.add('s.id IN (SELECT value FROM json_each(?))', JSON.stringify(all.filter((id) => (sectionOf(id)?.id ?? null) === wanted)));
      }
      const position = cursor === undefined ? null : decodeCursor(cursor);
      const found = db.prepare(`SELECT s.*, count(*) AS message_count, min(d.received_at) AS first_seen_at, max(d.received_at) AS last_seen_at
        FROM subscriptions s JOIN digest_entries d ON d.subscription_id = s.id WHERE ${filter.sql} GROUP BY s.id
        ${position ? 'HAVING (max(d.received_at), s.id) < (?, ?)' : ''} ORDER BY last_seen_at DESC, s.id DESC LIMIT ?`)
        .all(...filter.params, ...(position ? [position.at, position.id] : []), limit + 1);
      const { rows, next } = page(found, limit, (r) => ({ at: Number(r['last_seen_at']), id: Number(r['id']) }));
      return { subscriptions: rows.map((r) => toSubscription(r, sectionOf(Number(r['id'])))), next_cursor: next };
    },

    list_digest_sections({ account_id }) {
      const sectionOf = sectionResolver();
      const filter = scope(new Filter(), 's.account_id', account_id);
      const rows = db.prepare(`SELECT s.id, count(CASE WHEN ${IS_UNREAD} THEN 1 END) AS unread FROM subscriptions s
        JOIN digest_entries d ON d.subscription_id = s.id JOIN messages m ON m.id = d.message_id WHERE ${filter.sql} GROUP BY s.id`).all(...filter.params);
      const groups = Map.groupBy(rows, (r) => sectionOf(Number(r['id']))?.id ?? null);
      const counts = (id: string | null) => {
        const found = groups.get(id) ?? [];
        return { subscription_count: found.length, unread_count: found.reduce((sum, r) => sum + Number(r['unread']), 0) };
      };
      return { sections: listSections(db).map((section) => ({ ...section, ...counts(section.id) })), unsorted: counts(null) };
    },
  };

  const checked = <T extends ToolName>(name: T) => (input: ToolInput<T>): ToolResult<T> => {
    const parsed = TOOL_SCHEMAS[name].input.safeParse(input);
    if (!parsed.success) throw new MailtrixError('invalid_input', describe(parsed.error.issues[0]));
    return readTransaction(db, () => list[name](parsed.data as ToolInput<T>));
  };
  return Object.fromEntries(Object.keys(list).map((name) => [name, checked(name as ToolName)])) as Queries;
}

/** Names the field but never repeats its value. */
function describe(issue: { code: string; path: PropertyKey[] } | undefined): string {
  if (issue?.code === 'unrecognized_keys') return 'unknown input field';
  return issue && issue.path.length > 0 ? `invalid value for ${issue.path.map(String).join('.')}` : 'invalid input';
}

/** Anything but a row id names nothing. */
function rowId(id: string): number { return /^\d{1,15}$/.test(id) ? Number(id) : -1; }

function toSubscription(row: SqlRow, section: DigestSection | null): ToolResult<'list_subscriptions'>['subscriptions'][number] {
  return {
    id: String(row['id']), account_id: String(row['account_id']), list_key: wrapTruncated(String(row['list_key']), LIMITS.outAddress).text,
    display_name: wrapNullable(row['display_name'], LIMITS.outName), sender_address: wrapNullable(row['sender_address'], LIMITS.outAddress),
    has_unsubscribe: row['has_unsubscribe'] === 1, message_count: Number(row['message_count']),
    first_seen_at: Number(row['first_seen_at']), last_seen_at: Number(row['last_seen_at']), section: section && { id: section.id, title: section.title },
  };
}
