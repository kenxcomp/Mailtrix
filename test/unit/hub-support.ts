import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { AccountWorker } from '../../src/app/account-worker.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { createReportDelivery } from '../../src/app/report-worker.ts';
import { ScheduleWorker } from '../../src/app/schedule-worker.ts';
import { createServices } from '../../src/app/services.ts';
import { Vitals } from '../../src/app/vitals.ts';
import { catalog } from '../../src/digest/catalog.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import type { Category, Severity } from '../../src/domain/contracts/enums.ts';
import type { HttpRequest, HttpResponse } from '../../src/domain/ports.ts';
import { untrustedText } from '../../src/domain/text.ts';
import { insertAccount } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { ReportStorage } from '../../src/storage/report-claim.ts';
import { Writer } from '../../src/storage/writer.ts';
import type { EgressState, Question } from '../../src/triage/ports.ts';
import type { RunResult } from '../../src/triage/runner.ts';
import { FakeClock, FakeZone, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { tempDir } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface MailSeed {
  account?: string; subject?: string; name?: string | null; from?: string; to?: string[]; body?: string; /** Hours before now. */ ago?: number;
  seen?: boolean; bulk?: boolean; list?: string; level?: 'none' | 'suspicious' | 'high'; thread?: number; waiting?: boolean;
  severity?: Severity; category?: Category; summary?: string;
}

/** A home with accounts `a` and `b`, services on it, and mail that is put into the database directly. No server and no model. */
export function hubHome(t: TestContext) {
  const clock = new FakeClock();
  const zone = new FakeZone('UTC');
  const home = prepareHome(join(tempDir(t), 'home'));
  const credentials = new MemoryCredentialStore();
  /** Reaches nothing but the fakes that a test adds to it. */
  const net = new VendorNet(t, clock);
  const services = createServices({ home, clock, zone: zone.read, credentials, http: net.transport });
  const db = openDatabase(home, 'readwrite');
  t.after(() => { services.close(); db.close(); });
  const now = () => clock.now().getTime();
  let uid = 0;
  const account = (id: string) => {
    const ref = randomUUID();
    db.prepare("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES (?, 'imap', 'active', 0)").run(ref);
    insertAccount(db, {
      id, generation: `g-${id}`, credentialRef: ref, label: `Label ${id}`, provider: 'imap', address: 'me@corp.test', host: 'h', port: 1, tlsMode: 'tls', trustedCertPem: null, username: 'x',
      pollSeconds: 60, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
    }, ['INBOX'], 0);
    db.prepare("INSERT INTO mailbox_epochs (mailbox_id, uid_validity, last_uid, backfill_through, since, live_after, is_first, state, created_at) SELECT id, '1', 0, 0, 0, 0, 1, 'active', 0 FROM mailboxes WHERE account_id = ?").run(id);
  };
  account('a');
  account('b');
  const mail = (seed: MailSeed = {}): number => {
    uid += 1;
    const { account: of = 'a', from = 'alice@example.test', ago = 0.5, severity = 'normal' } = seed;
    const at = now() - ago * HOUR;
    const thread = seed.thread ?? Number(db.prepare('INSERT INTO threads (account_id, last_message_at) VALUES (?, ?)').run(of, at).lastInsertRowid);
    const id = Number(db.prepare(`INSERT INTO messages (account_id, content_key, thread_id, subject, from_name, from_address, to_json, cc_json, received_at, size, body_text, body_main, parse_status, origin, is_bulk, security_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, 1, ?, ?, 'ok', 'live', ?, ?)`).run(of, randomUUID(), thread, seed.subject ?? `Subject ${uid}`, seed.name === undefined ? 'Alice' : seed.name, from, JSON.stringify(seed.to ?? ['me@corp.test']), at,
      seed.body ?? `body ${uid}`, seed.body ?? `body ${uid}`, seed.bulk || seed.list ? 1 : 0, JSON.stringify({ level: seed.level ?? 'none', codes: seed.level === 'high' ? ['display_name_spoof'] : [], verifiedAuthentication: [] })).lastInsertRowid);
    db.prepare('INSERT INTO message_locations SELECT e.id, ?, ?, ?, 0, NULL FROM mailbox_epochs e JOIN mailboxes b ON b.id = e.mailbox_id WHERE b.account_id = ?').run(uid, id, seed.seen ? 1 : 0, of);
    if (seed.waiting) db.prepare("INSERT INTO triage_jobs (message_id, state) VALUES (?, 'pending')").run(id);
    else db.prepare("INSERT INTO triage_results VALUES (?, 'llm', ?, ?, ?, 'because', NULL, 1, NULL, 0, 0, NULL)").run(id, seed.category ?? 'work', severity, seed.summary ?? 'a stored summary');
    if (seed.list) catalog(db, of, id, { key: untrustedText(seed.list), displayName: untrustedText(`List ${seed.list}`), hasUnsubscribe: true }, from, at);
    return id;
  };
  const rows = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row).map((value) => value ?? '-').join(' '));
  return { home, clock, zone, net, credentials, services, db, now, account, mail, rows };
}
export type HubHome = ReturnType<typeof hubHome>;

export const egressState = (more: Partial<EgressState> = {}): EgressState => ({ policy: 'cloud_full', profile: null, preferences: [], instructions: '', ...more });

/** The model of a test: it sees the prompt as it would be sent and gives the text of the answer, or none. */
export type FakeModel = (asked: { accountId: string; system: string; user: string }) => string | null | Promise<string | null>;
export async function askFake<T>(question: Question<T>, accountId: string, model: FakeModel, content: 'full' | 'metadata' = 'full'): Promise<RunResult<T>> {
  const request = question.prompt(content, egressState());
  // As the real runner: nothing leaves.
  if (request === null) return { answer: null, reason: 'egress_denied' };
  question.assertWanted?.();
  const text = await model({ accountId, ...request });
  return text === null ? { answer: null, reason: 'llm_unavailable' } : { answer: question.parse(text, (said) => said, egressState()), profileId: 'm' };
}

/** The real worker for schedules with workers for accounts that sync at once. */
export function scheduleWorker(f: HubHome, { model = () => null, checkpoint = async () => {} }: { model?: FakeModel; checkpoint?: (name: string, accountId: string) => Promise<void> } = {}) {
  const vitals = new Vitals();
  const synced: string[] = [];
  const state = { heldBack: new Set<string>(), hasSynced: (_id: string) => true, gone: new Set<string>() };
  const workerOf = (id: string, generation: string) => ({
    owner: { id, generation }, stopping: vitals.stop, isHeldBack: () => state.heldBack.has(id),
    requestSync: () => { synced.push(id); return () => { if (!state.hasSynced(id)) return false; f.db.prepare('UPDATE account_status SET last_success_at = ? WHERE account_id = ?').run(f.now(), id); return true; }; },
    ask: <T>(question: Question<T>) => askFake(question, id, model),
  }) as unknown as AccountWorker;
  const reports: number[] = [];
  const worker = new ScheduleWorker({
    db: f.db, writer: new Writer(f.db, vitals.assertAlive), clock: f.clock, zone: f.zone.read, logger: { log: () => {} }, vitals,
    workers: () => f.db.prepare('SELECT id, generation FROM accounts WHERE enabled = 1').all().filter(({ id }) => !state.gone.has(String(id))).map((row) => workerOf(String(row['id']), String(row['generation']))),
    reach: (name, accountId) => checkpoint(name, accountId),
  });
  worker.onReport = () => { reports.push(f.now()); };
  return { worker, vitals, synced, state, reports };
}
/** The real deliveries of reports. `state.http` answers for every service. */
export function reportDelivery(f: HubHome, checkpoint: (name: string, context: { accountId: string; channelId: string; scheduleId: string | undefined }) => void | Promise<void> = () => {}) {
  const vitals = new Vitals();
  const notifier = new RecordingNotifier();
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const state = { http: (_request: HttpRequest): HttpResponse => ({ status: 200, headers: {}, body: '{"ok":true,"code":0}' }) };
  const store = new ReportStorage(f.db, new Writer(f.db, vitals.assertAlive), () => f.clock.now());
  const delivery = createReportDelivery({
    db: f.db, clock: f.clock, credentials: f.credentials, redactor: createRedactor(), notifier, store, zone: f.zone.read, vitals, timings: { nativeMs: 1_000, outboundMs: 1_000 },
    http: async (request) => { requests.push({ url: request.url, body: JSON.parse(String(request.body)) as Record<string, unknown> }); return state.http(request); },
    reach: async (name, accountId, channelId, scheduleId) => checkpoint(name, { accountId, channelId, scheduleId }),
  });
  return { delivery, store, vitals, notifier, requests, state, deliveries: () => f.rows('SELECT channel, state, reason, attempts FROM schedule_deliveries ORDER BY id') };
}
export const says = (text: string, noteworthy = true): string => JSON.stringify({ noteworthy, text });
