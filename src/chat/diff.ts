/** One line of a comparison: gone, new or the same in both. */
export interface DiffLine { mark: '-' | '+' | ' '; text: string }

/** Above this many pairs of lines a comparison costs too much, and everything between the equal ends counts as changed. */
const CELLS_MAX = 4_000_000;

/** The shortest way from one text to the other by whole lines. */
export function compareLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const same = (lines: string[]): DiffLine[] => lines.map((text) => ({ mark: ' ', text }));
  return [...same(a.slice(0, head)), ...between(a.slice(head, a.length - tail), b.slice(head, b.length - tail)), ...same(a.slice(a.length - tail))];
}

function between(a: readonly string[], b: readonly string[]): DiffLine[] {
  const width = b.length + 1;
  const gone = (text: string): DiffLine => ({ mark: '-', text });
  const added = (text: string): DiffLine => ({ mark: '+', text });
  if ((a.length + 1) * width > CELLS_MAX) return [...a.map(gone), ...b.map(added)];
  // `common[i * width + j]`: the length of the longest list of lines that the rests from i and j share.
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ mark: ' ', text: a[i]! }); i += 1; j += 1; }
    else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) lines.push(gone(a[i++]!));
    else lines.push(added(b[j++]!));
  }
  return [...lines, ...a.slice(i).map(gone), ...b.slice(j).map(added)];
}

/** Only the changes with `context` equal lines around each. A line of three dots stands for what is left out. */
export function shortDiff(lines: readonly DiffLine[], context: number): string[] {
  const near = new Uint8Array(lines.length);
  for (const [at, { mark }] of lines.entries()) if (mark !== ' ') near.fill(1, Math.max(0, at - context), at + context + 1);
  const shown: string[] = [];
  for (const [at, { mark, text }] of lines.entries()) {
    if (near[at]) shown.push(`${mark} ${text}`.trimEnd());
    else if (at === 0 || near[at - 1]) shown.push('...');
  }
  return shown;
}
