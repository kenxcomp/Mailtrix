import { createHash } from 'node:crypto';

/**
 * One request with the resource as JSON and the message as it is. Gmail takes larger messages only in this form. The
 * boundary depends on the message, which is base64 or short header lines throughout and so cannot hold it.
 */
export function multipartUpload(resource: object, mime: Uint8Array): { body: Uint8Array; contentType: string } {
  const boundary = `mailtrix-${createHash('sha256').update(mime).digest('hex')}`;
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(resource)}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`;
  return { body: Buffer.concat([Buffer.from(head), mime, Buffer.from(`\r\n--${boundary}--\r\n`)]), contentType: `multipart/related; boundary="${boundary}"` };
}
