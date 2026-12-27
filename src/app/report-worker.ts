import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import type { LocalZone } from '../domain/ports.ts';
import type { ClaimStore, Claimed, DeliveryPoint } from '../notify/delivery.ts';
import { formatReport } from '../notify/report.ts';
import type { ClaimedReport, ReportStorage } from '../storage/report-claim.ts';
import type { Vitals } from './vitals.ts';
import { deliverHere, deliverOutside, type DeliverDeps } from './channel-worker.ts';
import type { EngineCheckpoint } from './engine.ts';

export interface ReportDeps extends DeliverDeps {
  store: ReportStorage; zone: LocalZone; vitals: Pick<Vitals, 'stop' | 'abort'>;
  reach: (name: EngineCheckpoint, accountId: string, channelId: string, scheduleId?: string) => Promise<void>;
}

/** Deliveries of the reports of all schedules, one channel at a time. */
export interface ReportDelivery {
  /** `stop` ends it before the next one. */
  deliver(channelId: string, stop?: AbortSignal): Promise<void>;
  nextDue(channelId: string): number | null;
}

export function createReportDelivery(deps: ReportDeps): ReportDelivery {
  const { store, vitals, zone, reach } = deps;
  type Report = Claimed & Pick<ClaimedReport, 'runId' | 'generations'>;
  return {
    nextDue: (channelId) => store.nextDue(channelId),
    deliver(channelId, stop = vitals.stop) {
      // The claim comes first, and one loop does one after the other.
      let scheduleId = '';
      const checkpoint = async (point: DeliveryPoint) => { if (point !== 'suppressed') await reach(`report.${point}`, '', channelId, scheduleId); };
      /** The text is made here and never stored, so it always fits the setup that the claim found. */
      const claim: ClaimStore<Report>['claim'] = async () => {
        const found = await store.claim(channelId);
        if (found?.kind !== 'claimed') return found;
        const { id, runId, generations, channel, definition, createdAt, parts } = found;
        scheduleId = found.scheduleId;
        return {
          kind: 'claimed', id, runId, generations, channel,
          payload: formatReport({
            runId, scheduleId, title: definition.title, kind: definition.kind, createdAt, zone: definition.timezone ?? zone(),
            parts: parts.map(({ section, ...part }) => ({ ...part, text: section.text, items: section.items })),
          }, channel),
        };
      };
      const common = { claim, markSent: (id: number) => store.markSent(id), authorize: (claimed: Report) => store.authorize(claimed) };
      if (channelId === NATIVE_CHANNEL_ID) return deliverHere<Report>(deps, { ...common, markFailed: (id) => store.markFailed(id) }, checkpoint, vitals.abort, stop);
      return deliverOutside<Report>(deps, {
        ...common, retryLater: (id, askedMs) => store.retryLater(id, askedMs), postpone: (id, waitMs) => store.postpone(id, waitMs), reject: (id, reason) => store.reject(id, reason),
      }, checkpoint, vitals.abort, stop);
    },
  };
}
