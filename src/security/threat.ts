import type { SignalCode } from '../domain/contracts/enums.ts';
import type { Threat } from '../domain/contracts/writes.ts';
import type { SecuritySignals } from '../domain/types.ts';

const MALWARE: readonly SignalCode[] = ['attachment_dangerous', 'attachment_disguised'];

/** What kind of danger the signals stand for. Only level `high` is a threat. */
export function threatOf({ level, codes }: Pick<SecuritySignals, 'level' | 'codes'>): Threat | null {
  if (level !== 'high') return null;
  return codes.some((code) => MALWARE.includes(code)) ? 'malware' : 'phishing';
}

/** Signals as they are stored. Those from before Phase 3 and those of an analyzer that does not tell have no `threat`. */
export function readSignals(json: string): SecuritySignals {
  const signals = JSON.parse(json) as SecuritySignals;
  return signals.threat === undefined ? { ...signals, threat: threatOf(signals) } : signals;
}
