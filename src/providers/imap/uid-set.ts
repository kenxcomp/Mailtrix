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
