import type { DatabaseSync } from 'node:sqlite';
import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';

/** `authorization`: an acting rule counts only with one. It names the user's confirmation, and everything the rule makes holds it. */
export interface StoredRule { id: number; position: number; name: string; enabled: boolean; match: RuleMatch; action: RuleAction; authorization: string | null }
export interface Rulebook { version: number; rules: StoredRule[]; preferences: { id: number; text: string }[] }

export function rulebookVersion(db: DatabaseSync): number {
  return Number(db.prepare('SELECT version FROM rulebook_meta WHERE id = 1').get()?.['version'] ?? 0);
}

export function loadRulebook(db: DatabaseSync): Rulebook {
  return {
    version: rulebookVersion(db),
    rules: db.prepare('SELECT * FROM rules ORDER BY position').all().map((r) => ({
      id: Number(r['id']), position: Number(r['position']), name: String(r['name']), enabled: r['enabled'] === 1,
      match: JSON.parse(String(r['match_json'])) as RuleMatch, action: JSON.parse(String(r['action_json'])) as RuleAction,
      authorization: r['authorization'] as string | null,
    })),
    preferences: db.prepare('SELECT id, text FROM preferences ORDER BY id').all().map((r) => ({ id: Number(r['id']), text: String(r['text']) })),
  };
}

/** Call in the same transaction as the change. */
export function bumpRulebook(db: DatabaseSync): void {
  db.prepare('UPDATE rulebook_meta SET version = version + 1 WHERE id = 1').run();
}

/** Inserts at `position` and shifts later rules, or appends. */
export function insertRule(db: DatabaseSync, rule: { name: string; match: RuleMatch; action: RuleAction; position?: number }): number {
  const last = Number(db.prepare('SELECT coalesce(max(position), 0) AS p FROM rules').get()?.['p']);
  const position = Math.min(rule.position ?? last + 1, last + 1);
  // Through negative values, because UNIQUE is checked row by row while the update runs.
  db.prepare('UPDATE rules SET position = -(position + 1) WHERE position >= ?').run(position);
  db.prepare('UPDATE rules SET position = -position WHERE position < 0').run();
  return Number(db.prepare('INSERT INTO rules (position, name, match_json, action_json) VALUES (?, ?, ?, ?)')
    .run(position, rule.name, JSON.stringify(rule.match), JSON.stringify(rule.action)).lastInsertRowid);
}

/** After the statement that enables the rule, because a trigger takes the authorization away with every change of a rule. */
export function authorizeRule(db: DatabaseSync, id: number, authorization: string): void {
  db.prepare('UPDATE rules SET authorization = ? WHERE id = ?').run(authorization, id);
}
