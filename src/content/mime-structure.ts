/**
 * A small scan of the MIME structure. The mail parser accepts almost anything silently, so this decides
 * whether a source is malformed, and whether a source that was cut ended inside an attachment.
 */
export interface MimeStructure {
  malformed: boolean;
  /** A multipart without its closing line. Expected when the source was cut. */
  unterminated: boolean;
  /** The source ends inside an attachment, after a complete text part. */
  endsInAttachment: boolean;
}

const MAX_DEPTH = 50;
const MAX_HEADER_BYTES = 256 * 1024;

type Leaf = 'text' | 'attachment' | 'message';

export function scanMime(source: Buffer): MimeStructure {
  const open: { boundary: string; parts: number }[] = [];
  let malformed = !startsWithHeader(source);
  let leaf: Leaf | null = null;
  let textDone = false;
  let inHeaders = true;
  let headers: string[] = [];
  let headerBytes = 0;

  const endHeaders = () => {
    inHeaders = false;
    const type = header(headers, 'content-type');
    const disposition = header(headers, 'content-disposition');
    headers = [];
    headerBytes = 0;
    const kind = /^\s*([\w.+-]+\/[\w.+-]+)/.exec(type)?.[1]?.toLowerCase() ?? 'text/plain';
    leaf = null;
    if (kind.startsWith('multipart/')) {
      const boundary = parameter(type, 'boundary');
      if (!boundary || open.length >= MAX_DEPTH) malformed = true;
      else open.push({ boundary, parts: 0 });
    } else if (kind.startsWith('message/')) leaf = 'message';
    else leaf = /^text\/(plain|html)$/.test(kind) && !/^\s*attachment\b/i.test(disposition) ? 'text' : 'attachment';
  };

  let offset = 0;
  while (offset < source.length) {
    const newline = source.indexOf(10, offset);
    const next = newline < 0 ? source.length : newline + 1;
    if (source[offset] === 45 && source[offset + 1] === 45) {
      const line = source.toString('latin1', offset, Math.min(next, offset + 300)).trimEnd();
      const level = open.findLastIndex((m) => line === `--${m.boundary}` || line === `--${m.boundary}--`);
      if (level >= 0) {
        if (level < open.length - 1) malformed = true;
        if (leaf === 'text' && !inHeaders) textDone = true;
        leaf = null;
        open.length = level + 1;
        const closing = line === `--${open[level]!.boundary}--`;
        if (closing) { if (open[level]!.parts === 0) malformed = true; open.pop(); } else open[level]!.parts += 1;
        inHeaders = !closing;
        headers = [];
        headerBytes = 0;
        offset = next;
        continue;
      }
    }
    if (inHeaders) {
      headerBytes += next - offset;
      if (headerBytes > MAX_HEADER_BYTES) return { malformed: true, unterminated: open.length > 0, endsInAttachment: false };
      const line = source.toString('latin1', offset, next).replace(/\r?\n$/, '');
      if (line === '') endHeaders();
      else if (/^[ \t]/.test(line) && headers.length > 0) headers.push(`${headers.pop()} ${line.trim()}`);
      else headers.push(line);
    }
    offset = next;
  }
  if (inHeaders && headers.length > 0) endHeaders();
  return { malformed, unterminated: open.length > 0, endsInAttachment: !malformed && !inHeaders && leaf === 'attachment' && textDone };
}

function startsWithHeader(source: Buffer): boolean {
  const lines = source.toString('latin1', 0, Math.min(source.length, 4096)).split(/\r?\n/, 2);
  const first = lines[0]?.startsWith('From ') ? lines[1] : lines[0];
  return /^[!-9;-~]+[ \t]*:/.test(first ?? '');
}

function header(lines: string[], name: string): string {
  const line = lines.find((l) => l.slice(0, name.length).toLowerCase() === name && /^\s*:/.test(l.slice(name.length)));
  return line ? line.slice(line.indexOf(':') + 1) : '';
}

function parameter(value: string, name: string): string | null {
  const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s;]+))`, 'i').exec(value);
  return match ? (match[1]?.replace(/\\(.)/g, '$1') ?? match[2] ?? null) : null;
}
