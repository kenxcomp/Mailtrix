import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, LocalZone, Logger, NotifierChannel, SecurityAnalyzer, SocketConnector } from '../domain/ports.ts';
import { createRedactor, type Redactor } from '../credentials/redactor.ts';
import type { AccountCycleReport, EngineTimings } from '../domain/types.ts';
import { GmailPacers } from '../providers/gmail/pacing.ts';
import { createImapProvider } from '../providers/imap/provider.ts';
import { systemZone } from '../schedule/zone.ts';
import { createStaticSecurityAnalyzer } from '../security/analyzer.ts';
import { listAccounts } from '../storage/accounts.ts';
import { sweepBackup } from '../storage/backup.ts';
import { watchChanges } from '../storage/change-watch.ts';
import { openDatabase } from '../storage/database.ts';
import { deleteOldChats } from '../storage/chat-retention.ts';
import { deleteOldDrafts, recoverDrafts } from '../storage/drafts.ts';
import { EgressStorage } from '../storage/egress.ts';
import { MailStore } from '../storage/mail-store.ts';
import { NotificationStorage } from '../storage/notification-claim.ts';
import { recoverNotifications } from '../storage/notification-store.ts';
import { recoverReports, ReportStorage } from '../storage/report-claim.ts';
import { deleteOldRuns, takeBack } from '../storage/schedule-runs.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { recoverJobs, TriageStorage } from '../storage/triage-store.ts';
import { Writer } from '../storage/writer.ts';
import { createLlmClient } from '../triage/llm/clients.ts';
import { applyRules } from '../triage/rule-engine.ts';
import { LlmRunner } from '../triage/runner.ts';
import { AccountWorker } from './account-worker.ts';
import { cleanAttachments } from './attachment-cleanup.ts';
import { createKenotexItems } from '../kenotex/client.ts';
import { kenotexOptions } from './action-ports.ts';
import { recoverChats } from './chat-recovery.ts';
import { createChatBots } from './chat-worker.ts';
import { connectSocket } from '../chat/socket.ts';
import { createChannelDelivery } from './channel-worker.ts';
import { CredentialLifecycle } from './credential-lifecycle.ts';
import { createFeedProviders, REQUEST_TIMEOUT_MS } from './feed-sessions.ts';
import { createHttpTransport } from './http.ts';
import { ensureInstructions, instructionsInForce } from './instruction-state.ts';
import { createInstructionWatch } from './instruction-watch.ts';
import { silentLogger } from './logger.ts';
import { createMailWriters } from './mail-writers.ts';
import { prepareHome } from './paths.ts';
import { actOnMail } from './rule-actions.ts';
import { createReportDelivery } from './report-worker.ts';
import { ScheduleWorker } from './schedule-worker.ts';
import { startScheduler } from './scheduler.ts';
import type { OperationCheckpoint } from './services.ts';
import { createTokenSource, type TokenCheckpoint } from './token-source.ts';
import { Vitals } from './vitals.ts';

/** How long a stop waits for work that was cut off. */
const CUT_OFF_MS = 2_000;

/** Points where a test may simulate a crash or pause. Production never sets a hook. */
export type EngineCheckpoint =
  | 'sync.before_commit' | 'sync.after_commit' | 'sync.epoch_activated'
  | 'triage.started' | 'triage.before_commit' | 'triage.after_commit'
  | 'llm.before_authorize' | 'llm.after_authorize'
  /** The `authorize` pair only for outbound channels, before and after the transaction directly before the request. */
  | 'notify.claimed' | 'notify.before_authorize' | 'notify.after_authorize' | 'notify.delivered' | 'notify.suppressed'
  /** A run was taken; the section of one account is stored; before and after the transaction that ends the run. */
  | 'schedule.claimed' | 'schedule.section_done' | 'schedule.before_commit' | 'schedule.after_commit'
  /** The `authorize` pair for every channel, also `native`. */
  | 'report.claimed' | 'report.before_authorize' | 'report.after_authorize' | 'report.delivered'
  /**
   * Chat bots (plan 4B), in this order. Messages arrived and nothing is stored; they are stored and the service has not been
   * told; a confirmation is `preparing`; one part of its preview was accepted; it is `waiting`; a code was recognized; the
   * deciding transaction is committed; one of its requests has ended; the confirmation is `finished` and its report waits;
   * the service took the report, which is not stored yet.
   */
  | 'chat.received' | 'chat.stored' | 'chat.proposed' | 'chat.part_sent' | 'chat.shown' | 'chat.before_decision' | 'chat.decided' | 'chat.request_done' | 'chat.finished' | 'chat.reported'
  /** For a draft: the attachments of the original have a temporary name; their rows are committed. */
  | 'attachments.fetched' | 'attachments.stored'
  | OperationCheckpoint
  | TokenCheckpoint;

export interface EngineDeps {
  home: string;
  clock: Clock;
  credentials: CredentialStore;
  /** Shows the notifications of the channel `native`. Outbound channels come from the database. */
  notifier: NotifierChannel;
  http?: HttpTransport;
  /** For the long connection of Feishu bots. The WebSocket client of Node if missing. */
  sockets?: SocketConnector;
  /** Judges every stored message. The built-in static analyzer if missing. */
  analyzer?: SecurityAnalyzer;
  /** Folder with the files of Kenotex. Without it Kenotex is `kenotex_unavailable`: only the entry points know the real folder. */
  kenotexDir?: string;
  logger?: Logger;
  /** Learns every secret the engine receives or reads. Share it with the logger. */
  redactor?: Redactor;
  /** The caller holds the daemon lock of this home, so an upgrade of the database does not take it. */
  holdsDaemonLock?: boolean;
  timings?: EngineTimings;
  /** The zone of this computer, asked at each tick. Defaults to what macOS says at that moment. */
  zone?: LocalZone;
  /** Backoff jitter in [0, 1). Defaults to Math.random. */
  random?: () => number;
  /**
   * For a feed account `sync.before_commit` and `sync.after_commit` enclose every transaction of the change-feed engine.
   * If it throws, the engine is dead: the pending call rejects with that error, no later step runs and
   * nothing more is written, as if the process had been killed. Open a new engine on the same home to recover.
   */
  checkpoint?: (name: EngineCheckpoint, context: { /** Empty where a run, a report or a chat belongs to no single account. */ accountId: string; channelId?: string; scheduleId?: string; botId?: string }) => void | Promise<void>;
}

export interface RunReport { accounts: AccountCycleReport[] }

export interface Engine {
  /**
   * One pass, then resolves: for every account that is due at `clock.now()`, sync until caught up, triage
   * every pending job, write waiting drafts, run waiting operations, look for notices and deliver notifications that
   * are due. Accounts run independently. Then the schedules that are due and the runs by hand, and their reports.
   * `force` ignores the poll interval and backoff, but never `auth_failed` or `credential_missing`, nor a time
   * until which the server asked to wait: such an account is reported with its stored error.
   */
  runOnce(options?: { force?: boolean }): Promise<RunReport>;
  /** Starts the scheduler and the chat bots, which `runOnce` never runs: a first cycle at once for each account, then by poll interval and backoff. */
  start(): Promise<void>;
  /** Stops new work, waits up to `shutdownMs`, destroys sessions, closes the database. Idempotent. */
  stop(): Promise<void>;
}

/** Opens and migrates the database, recovers interrupted work and cleans up credentials. Does not take the daemon lock. */
export async function createEngine(deps: EngineDeps): Promise<Engine> {
  const home = prepareHome(deps.home);
  const { clock, credentials } = deps;
  const logger = deps.logger ?? silentLogger;
  const timings = { ...LIMITS, ...deps.timings };
  const db = openDatabase(home, 'readwrite', undefined, { holdsDaemonLock: deps.holdsDaemonLock ?? false, now: () => clock.now() });
  try {
    await immediateWithRetry(db, () => { recoverJobs(db); recoverNotifications(db); recoverReports(db); recoverDrafts(db); recoverChats(db, home, clock.now().getTime()); takeBack(db, clock.now().getTime()); deleteOldDrafts(db, clock.now().getTime()); deleteOldRuns(db, clock.now().getTime()); deleteOldChats(db, clock.now().getTime()); });
    ensureInstructions(db, home, 'daemon', () => clock.now().getTime());
    // Mail does not wait for housekeeping. The next day or start tries again.
    await cleanAttachments(db, home, () => clock.now().getTime()).catch((error: unknown) => { logger.log('error', 'attachments.failed', { code: error instanceof MailtrixError ? error.code : 'unknown' }); });
    await new CredentialLifecycle({ home, db, clock, credentials, logger, actor: 'daemon' }).cleanupIfIdle();
  } catch (error) {
    db.close();
    throw error;
  }

  const vitals = new Vitals();
  const writer = new Writer(db, vitals.assertAlive);
  const now = () => clock.now();
  const reach = async (name: EngineCheckpoint, accountId: string, channelId?: string, scheduleId?: string, botId?: string): Promise<void> => {
    vitals.assertAlive();
    if (!deps.checkpoint) return;
    try {
      await deps.checkpoint(name, { accountId, ...(channelId === undefined ? {} : { channelId }), ...(scheduleId === undefined ? {} : { scheduleId }), ...(botId === undefined ? {} : { botId }) });
    } catch (error) {
      vitals.kill(error);
    }
    vitals.assertAlive();
  };
  const triage = new TriageStorage(db, writer, now, (messageId, rules, at) => actOnMail(db, messageId, rules, at));
  const notifications = new NotificationStorage(db, writer, now, (rules, subject, category, own) => applyRules(rules, subject, category, own).mute);
  const http = deps.http ?? createHttpTransport();
  const redactor = deps.redactor ?? createRedactor();
  const zone = deps.zone ?? systemZone;
  const delivery = { db, clock, http, credentials, redactor, notifier: deps.notifier, reach, timings: { nativeMs: timings.notifyTimeoutMs, outboundMs: timings.channelTimeoutMs } };
  const channels = createChannelDelivery({ ...delivery, store: notifications });
  const reports = createReportDelivery({ ...delivery, store: new ReportStorage(db, writer, now), zone, vitals });
  const egress = new EgressStorage(db, writer, now, 'daemon', () => instructionsInForce(db, home).text);
  const recordInstructions = createInstructionWatch({ db, home, writer, now, logger });
  // The runner's checkpoints belong to the account whose job is running.
  const runnerFor = (accountId: string) => new LlmRunner({
    egress, credentials, createClient: createLlmClient, http, clock,
    timings: { attemptMs: timings.llmTimeoutMs, totalMs: timings.llmTotalMs }, checkpoint: (name) => reach(name, accountId),
  });
  const tokens = createTokenSource({ home, db, clock, credentials, http, redactor, logger, actor: 'daemon', checkpoint: (name, accountId) => reach(name, accountId) });
  const pacers = new GmailPacers(clock);
  const shared = {
    home, db, writer, mail: new MailStore(db, writer), triage, channels, provider: createImapProvider(deps.timings), tokens,
    feeds: createFeedProviders({ http, clock, timeoutMs: deps.timings?.socketIdleTimeoutMs ?? REQUEST_TIMEOUT_MS, pacers }), analyzer: deps.analyzer ?? createStaticSecurityAnalyzer(),
    credentials, clock, logger, random: deps.random ?? Math.random, vitals, reach, originals: { clock, http, credentials, tokens, pacers, timings: deps.timings ?? {} },
    timings: { parseMs: timings.parseTimeoutMs, cycleMs: timings.cycleDeadlineMs },
    writers: createMailWriters({ credentials, tokens, http, clock, timings: deps.timings ?? {}, pacers }), kenotex: createKenotexItems(kenotexOptions({ kenotexDir: deps.kenotexDir ?? null, redactor, timings: deps.timings ?? {} })),
    actionTimings: { operationMs: timings.operationTimeoutMs, quarantineMs: timings.quarantineAttemptMs },
  };

  const workers = new Map<string, AccountWorker>();
  const tasks = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    const settled = task.then(() => {}, () => {}).finally(() => tasks.delete(settled));
    tasks.add(settled);
    return task;
  };
  /** One worker per generation. Work of an old generation is cut off at once and could not be stored anyway. */
  const reload = (): AccountWorker[] => {
    const accounts = new Map(listAccounts(db).filter((a) => a.enabled).map((a) => [a.id, a]));
    for (const [id, worker] of workers) {
      if (accounts.get(id)?.generation === worker.owner.generation) continue;
      workers.delete(id);
      void track(worker.dispose());
    }
    for (const account of accounts.values()) {
      if (!workers.has(account.id)) workers.set(account.id, new AccountWorker({ ...shared, runner: runnerFor(account.id) }, account));
    }
    return [...workers.values()];
  };

  const schedules = new ScheduleWorker({ db, writer, clock, zone, logger, vitals, workers: reload, reach });

  /** `isWanted`: a report needs its mail, so the poll interval does not count. */
  const pass = async (worker: AccountWorker, force: boolean, isWanted: boolean): Promise<AccountCycleReport | null> => {
    const due = worker.dueAt();
    // An account that needs the user is reported, not tried.
    const report = force || (isWanted && !worker.isHeldBack(now().getTime())) || due === null || due <= now().getTime() ? worker.heldBack() ?? await worker.sync() : null;
    try {
      await worker.triage();
      await worker.write();
      await worker.act();
      await worker.searchNotices();
      await worker.notifyAll();
      return report;
    } catch (error) {
      vitals.assertAlive();
      const code = error instanceof MailtrixError ? error.code : 'protocol_error';
      logger.log('error', 'pass.failed', { accountId: worker.owner.id, code });
      return { accountId: worker.owner.id, ok: false, errorCode: report?.errorCode ?? code, stored: report?.stored ?? 0 };
    }
  };

  let started = false;
  let stopping: Promise<void> | null = null;
  const assertUsable = () => {
    vitals.assertAlive();
    if (stopping) throw new MailtrixError('conflict', 'the engine was stopped');
  };

  return {
    async runOnce({ force = false } = {}) {
      assertUsable();
      const began = now().getTime();
      const guarded = (name: string, work: () => Promise<void>) => Promise.race([track(work()), vitals.death]).catch((error: unknown) => {
        vitals.assertAlive();
        logger.log('error', `${name}.failed`, { code: error instanceof MailtrixError ? error.code : 'unknown' });
      });
      await guarded('instructions', recordInstructions);
      await guarded('schedules', () => schedules.tick());
      const wanted = schedules.included();
      const results = await Promise.race([track(Promise.allSettled(reload().map((worker) => pass(worker, force, wanted.has(worker.owner.id))))), vitals.death]);
      const accounts = results.flatMap((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value ? [result.value] : [];
      });
      await guarded('schedules', () => schedules.workOff(began));
      await Promise.all(channels.enabled().map((id) => guarded('reports', () => reports.deliver(id))));
      return { accounts };
    },
    async start() {
      assertUsable();
      if (started) return;
      started = true;
      startScheduler({
        clock, logger, vitals, reloadMs: timings.accountReloadMs, reload, track: (task) => { void track(task); },
        chats: createChatBots({
          home, db, writer, clock, vitals, logger, http, credentials, redactor, tokens, pacers, runnerFor, sockets: deps.sockets ?? connectSocket, random: deps.random ?? Math.random, kenotexDir: deps.kenotexDir ?? null,
          timings: deps.timings ?? {}, reach: (name, botId) => reach(name, '', undefined, undefined, botId), operationReach: (name) => reach(name, ''), track: (task) => { void track(task); },
        }), channels, schedules, reports, changed: watchChanges(db), recordInstructions,
        daily: async () => {
          sweepBackup(db, home, now());
          await immediateWithRetry(db, () => { vitals.assertAlive(); deleteOldDrafts(db, now().getTime()); deleteOldRuns(db, now().getTime()); deleteOldChats(db, now().getTime()); });
          await cleanAttachments(db, home, () => now().getTime(), vitals.assertAlive);
        },
      });
    },
    stop() {
      return stopping ??= (async () => {
        vitals.requestStop();
        await settle(tasks, timings.shutdownMs);
        // Late results are thrown away. Unfinished work continues from the database at the next start.
        vitals.cutOff();
        await Promise.all([...workers.values()].map((worker) => worker.dispose()));
        await settle(tasks, CUT_OFF_MS);
        vitals.kill(new MailtrixError('conflict', 'the engine was stopped'));
        db.close();
      })();
    },
  };
}

/** Waits until every task has ended, but not longer than `ms` of real time. */
async function settle(tasks: ReadonlySet<Promise<unknown>>, ms: number): Promise<void> {
  if (tasks.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => { timer = setTimeout(() => resolve('expired'), ms); });
  try {
    // A task may start another one while it ends.
    while (tasks.size > 0 && (await Promise.race([Promise.all(tasks), expired])) !== 'expired');
  } finally {
    clearTimeout(timer);
  }
}
