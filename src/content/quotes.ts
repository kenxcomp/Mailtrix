/** Longer lines are text, not separators. Also bounds the cost of the patterns below. */
const MAX_SEPARATOR_CHARS = 400;
const MAX_SIGNATURE_LINES = 12;
const MAX_SIGNATURE_CHARS = 800;

const ORIGINAL_MESSAGE = /^[>\s]*-{2,}\s*(original (message|appointment)|原始邮件|原始郵件|原邮件|原郵件)\s*-{2,}\s*$/i;
const WROTE = /(\bwrote|写道|寫道)\s*[:：]\s*$/i;
const WROTE_START = /^\s*(on\b|在|于|於)|(于|於|在)\s*\d{4}/i;
const HEADER_FROM = /^\s*\**(from|发件人|寄件人|寄件者)\**\s*[:：]/i;
const HEADER_OTHER = /^\s*\**(sent|date|to|cc|subject|发送时间|发送日期|日期|时间|收件人|抄送|主题|寄件日期|收件者|副本|主旨)\**\s*[:：]/i;
const DEVICE_LINE = /^\s*(sent from (my|mail for|outlook|yahoo|proton)\b.*|sent via .{1,40}|get outlook for .{1,40}|(发自|發自|发送自|來自|来自)我的.{1,40}|从我的.{1,30}发送|從我的.{1,30}傳送|(发自|发送自)\s?(网易|qq|foxmail|企业微信).{0,40})\s*$/i;
const RULE = /^\s*[_\-—=]{5,}\s*$/;

/**
 * Removes quoted history and signatures in English, Chinese and Outlook forms. Answers written between
 * quoted lines stay. Returns the input when nothing would be left.
 */
export function stripQuotes(text: string): string {
  let lines = text.split('\n');
  const history = historyStart(lines);
  if (history >= 0) lines = lines.slice(0, history);
  lines = removeSignature(removeDeviceLines(removeQuotedLines(lines)));
  while (lines.length > 0 && (lines.at(-1)!.trim() === '' || RULE.test(lines.at(-1)!))) lines.pop();
  const main = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return main === '' ? text : main;
}

const isQuoted = (line: string | undefined): boolean => line !== undefined && /^\s{0,3}>/.test(line);
const short = (line: string): boolean => line.length <= MAX_SEPARATOR_CHARS;

/** First line from which everything is history, or -1. */
function historyStart(lines: string[]): number {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!short(line) || line.trim() === '') continue;
    if (ORIGINAL_MESSAGE.test(line)) return i;
    if (HEADER_FROM.test(line) && !isQuoted(line)) {
      const next = lines.slice(i + 1, i + 9).filter((l) => l.trim() !== '').slice(0, 5);
      if (next.filter((l) => short(l) && HEADER_OTHER.test(l)).length >= 2) return i;
    }
    const length = attributionLength(lines, i);
    if (length > 0) {
      // Followed by `>` lines, only those are removed, because an answer may follow them.
      const next = lines.slice(i + length).find((l) => l.trim() !== '');
      if (!isQuoted(next)) return i;
    }
  }
  return -1;
}

/** Number of lines of an "On ... wrote:" introduction that starts at `index`, which mail programs may wrap. 0 if none. */
function attributionLength(lines: string[], index: number): number {
  const first = lines[index]!;
  if (isQuoted(first) || first.trim() === '') return 0;
  let joined = '';
  for (let count = 1; count <= 3; count += 1) {
    const line = lines[index + count - 1];
    if (line === undefined || line.trim() === '' || isQuoted(line) || !short(line)) return 0;
    joined += ` ${line.trim()}`;
    if (WROTE.test(line)) return (count === 1 || WROTE_START.test(first)) && WROTE_START.test(joined.trim()) && /[\d@]/.test(joined) ? count : 0;
  }
  return 0;
}

function removeQuotedLines(lines: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (isQuoted(lines[i])) continue;
    const length = attributionLength(lines, i);
    if (length > 0) i += length - 1;
    else kept.push(lines[i]!);
  }
  return kept;
}

function removeDeviceLines(lines: string[]): string[] {
  return lines.filter((line) => !(short(line) && DEVICE_LINE.test(line)));
}

/** Everything after `-- `, if it is short enough to be a signature. */
function removeSignature(lines: string[]): string[] {
  const start = lines.findLastIndex((line) => /^\s?--\s*$/.test(line));
  if (start < 0) return lines;
  const tail = lines.slice(start + 1).filter((l) => l.trim() !== '');
  return tail.length <= MAX_SIGNATURE_LINES && tail.join('').length <= MAX_SIGNATURE_CHARS ? lines.slice(0, start) : lines;
}
