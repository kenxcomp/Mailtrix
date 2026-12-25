export interface MailOptions {
  from?: string; to?: string; subject?: string; messageId?: string | null; date?: Date;
  references?: string[]; inReplyTo?: string;
  headers?: string[]; text?: string; html?: string;
  attachments?: { name: string; type?: string; content?: string | Buffer }[];
}
let counter = 0;

/**
 * Builds an RFC 822 source with CRLF line endings. A unique `Received` header is added first, as a real
 * server would. Header values are used as given, so tests can encode or break them.
 */
export function mail(options: MailOptions = {}): string {
  counter += 1;
  const lines: string[] = [`Received: from mx.example.test by mail.example.test with ESMTP id ${process.pid}-${counter}; Mon, 15 Jun 2026 12:00:00 +0000`];
  lines.push(...(options.headers ?? []));
  lines.push(`From: ${options.from ?? 'Alice Example <alice@example.test>'}`);
  lines.push(`To: ${options.to ?? 'user@example.test'}`);
  lines.push(`Subject: ${options.subject ?? `Message ${counter}`}`);
  lines.push(`Date: ${(options.date ?? new Date(Date.UTC(2026, 5, 15, 12))).toUTCString().replace('GMT', '+0000')}`);
  if (options.messageId !== null) lines.push(`Message-ID: ${options.messageId ?? `<m${process.pid}.${counter}@example.test>`}`);
  if (options.references) lines.push(`References: ${options.references.join(' ')}`);
  if (options.inReplyTo) lines.push(`In-Reply-To: ${options.inReplyTo}`);
  lines.push('MIME-Version: 1.0');
  const bodies: string[][] = [];
  const base64 = (value: string | Buffer) => (Buffer.from(value).toString('base64').match(/.{1,76}/g) ?? ['']);
  if (options.text !== undefined || options.html === undefined) {
    bodies.push(['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', ...base64(options.text ?? `Body ${counter}`)]);
  }
  if (options.html !== undefined) bodies.push(['Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', ...base64(options.html)]);
  const content = bodies.length === 1 ? bodies[0]! : multipart('alternative', bodies, `alt${counter}`);
  if (!options.attachments?.length) return [...lines, ...content, ''].join('\r\n');
  const parts = options.attachments.map((a) => [
    `Content-Type: ${a.type ?? 'application/octet-stream'}; name="${a.name}"`,
    `Content-Disposition: attachment; filename="${a.name}"`,
    'Content-Transfer-Encoding: base64', '', ...base64(a.content ?? 'data'),
  ]);
  return [...lines, ...multipart('mixed', [content, ...parts], `mix${counter}`), ''].join('\r\n');
}

function multipart(kind: string, parts: string[][], boundary: string): string[] {
  return [`Content-Type: multipart/${kind}; boundary="${boundary}"`, '', ...parts.flatMap((p) => [`--${boundary}`, ...p, '']), `--${boundary}--`];
}
