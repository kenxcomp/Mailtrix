import { LIMITS } from '../domain/contracts/limits.ts';

/** How long moving this many bytes may take over a slow line (plan 4A, section 6.9). `baseMs` is the limit of an ordinary request. */
export const transferTime = (bytes: number, baseMs: number = LIMITS.transferBaseMs): number => baseMs + Math.ceil((bytes / LIMITS.transferBytesPerSecond) * 1000);
