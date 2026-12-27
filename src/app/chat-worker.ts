import type { DatabaseSync } from 'node:sqlite';
import type { ChatCheckpoint } from '../chat/context.ts';
import { Slots } from '../chat/slots.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { EngineTimings } from '../domain/types.ts';
import { getBot, listBots, type BotRow } from '../storage/chat-bots.ts';
import type { LlmRunner } from '../triage/runner.ts';
import type { ApprovingContext } from './action-ports.ts';
import { createChatPorts } from './chat-ports.ts';
import { hasSweep, sweepConfirmations } from './chat-recovery.ts';
import { ChatRunner, type RunnerContext } from './chat-runner.ts';
import { carryOutConfirmed } from './confirmed.ts';

/** Runs the enabled bots of a daemon (plan 4B, section 4). Each is one task with its own backoff. */
export interface ChatBots {
  /** Brings the running bots in line with the stored ones. Called at every tick of the supervisor. Takes no time itself. */
  reload(): void;
  /** The computer slept: every connection and poll starts again. */
  wake(): void;
  /** Whether this process has stored something that other loops wait for. */
  onWork: () => void;
}
export interface ChatBotDeps extends Omit<RunnerContext, 'timings' | 'ports' | 'slots' | 'confirming' | 'reach'>, Pick<ApprovingContext, 'tokens' | 'pacers' | 'kenotexDir'> {
  db: DatabaseSync; timings: EngineTimings; runnerFor: (accountId: string) => LlmRunner;
  reach: (name: ChatCheckpoint, botId: string) => Promise<void>;
  operationReach: ApprovingContext['checkpoint'];
  /** Keeps a background task, so that stopping can wait for it. */
  track: (task: Promise<void>) => void;
}

const isSame = (a: BotRow, b: BotRow): boolean => a.revision === b.revision && a.createdAt === b.createdAt && a.credentialRef === b.credentialRef;

export function createChatBots(deps: ChatBotDeps): ChatBots {
  const { home, db, writer, clock, vitals, logger, timings, reach, track } = deps;
  const now = () => clock.now().getTime();
  const runners = new Map<string, ChatRunner>();
  /** Confirmed work that runs in this process, and how many codes are being decided, which may lead to more. */
  const active = new Set<string>();
  let deciding = 0;
  let isSweeping = false;

  const approving: ApprovingContext = { home, db, now, clock, credentials: deps.credentials, tokens: deps.tokens, http: deps.http, timings, pacers: deps.pacers, kenotexDir: deps.kenotexDir, redactor: deps.redactor, checkpoint: deps.operationReach };
  const logFailure = (event: string, error: unknown) => {
    if (!vitals.cause) logger.log('error', event, { code: error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown' });
  };
  const lookAll = () => { for (const runner of runners.values()) runner.look(); };

  /** Beside everything of the bot: it goes on after a change of its settings, which each request asks for again. */
  const carryOut = async (id: string): Promise<void> => {
    try {
      await carryOutConfirmed({ approving, writer, checkpointNow: () => {}, stop: vitals.stop, abort: vitals.abort, assertAlive: vitals.assertAlive, reach }, id);
    } catch (error) {
      logFailure('chat.confirmed_failed', error);
    } finally {
      // If it was not finished, the next sweep says what has become of it.
      active.delete(id);
      lookAll();
      bots.onWork();
    }
  };
  const confirming: RunnerContext['confirming'] = async (decide) => {
    deciding += 1;
    try {
      const decision = await decide();
      if (decision) { active.add(decision.accepted); track(carryOut(decision.accepted)); }
    } finally {
      deciding -= 1;
    }
  };

  const context: RunnerContext = {
    ...deps, confirming, slots: new Slots(LIMITS.chatTurnsParallel), ports: createChatPorts({ ...deps, onWork: () => { bots.onWork(); } }),
    timings: { pollMs: timings.chatPollMs ?? LIMITS.chatPollMs, turnMs: timings.chatTurnMs ?? LIMITS.chatTurnMs, answerMs: timings.chatEventAnswerMs ?? LIMITS.chatEventAnswerMs },
  };

  const sweep = async (): Promise<void> => {
    isSweeping = true;
    try {
      const isActive = (id: string) => deciding > 0 || active.has(id);
      if (!hasSweep(db, now(), isActive)) return;
      await writer.runShared(() => { sweepConfirmations(db, home, now(), isActive); });
      lookAll();
    } catch (error) {
      logFailure('chat.sweep_failed', error);
    } finally {
      isSweeping = false;
    }
  };

  const bots: ChatBots = {
    reload() {
      if (vitals.stop.aborted) return;
      const wanted = new Map(listBots(db).filter(({ enabled }) => enabled).map((bot) => [bot.id, bot]));
      for (const [id, runner] of runners) {
        const bot = wanted.get(id);
        if (bot && isSame(bot, runner.bot)) continue;
        runner.end();
        if (runner.hasEnded) runners.delete(id);
      }
      for (const bot of wanted.values()) {
        if (runners.has(bot.id)) continue;
        const runner = new ChatRunner(context, bot);
        runners.set(bot.id, runner);
        // Until it has ended completely there is no other one, so a message never has two workers.
        track(runner.run().finally(() => {
          const stored = getBot(db, bot.id);
          const isOld = !stored || !isSame(stored, bot);
          // One that was refused stays here, so that nobody asks again under the same settings.
          if (isOld || !runner.isRefused) runners.delete(bot.id);
          if (isOld) bots.reload();
        }));
      }
      lookAll();
      if (!isSweeping) track(sweep());
    },
    wake() { for (const runner of runners.values()) runner.wake(); },
    onWork: () => {},
  };
  return bots;
}
