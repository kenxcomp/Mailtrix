const MAX_UID = 0xffff_ffff;

/** `[1, 2, 3, 7]` as `1:3,7`. */
export function compressUids(uids: readonly number[]): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const start = sorted[i]!;
    while (sorted[i + 1] === sorted[i]! + 1) i += 1;
    ranges.push(sorted[i] === start ? String(start) : `${start}:${sorted[i]}`);
  }
  return ranges.join(',');
}

/**
 * Expands a positive UID sequence-set such as `1:3,7` into sorted unique UIDs.
 * Returns null if any entry is malformed, zero/out-of-range, a wildcard, or exceeds `maxCount`.
 */
export function expandUidSet(spec: string, maxCount: number): number[] | null {
  if (!spec || maxCount < 0) return null;
  const found = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^([1-9]\d*)(?::([1-9]\d*))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a > MAX_UID || b > MAX_UID) return null;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi - lo + 1 > maxCount) return null;
    for (let uid = lo; uid <= hi; uid += 1) {
      found.add(uid);
      if (found.size > maxCount) return null;
    }
  }
  return [...found].sort((a, b) => a - b);
}
