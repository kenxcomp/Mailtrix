import { MailtrixError } from '../../domain/errors.ts';

/** `127.0.0.0/8`, `::1` or `localhost`, on a hostname as `URL` reports it. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** Validates a model endpoint. Mail and keys leave the machine only over HTTPS. */
export function parseEndpoint(baseUrl: string): { url: URL; loopback: boolean } {
  const url = URL.parse(baseUrl);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new MailtrixError('invalid_input', 'the base URL must be an http or https URL');
  if (url.username !== '' || url.password !== '') throw new MailtrixError('invalid_input', 'the base URL must not contain credentials');
  if (url.search !== '' || url.hash !== '') throw new MailtrixError('invalid_input', 'the base URL must not contain a query or fragment');
  const loopback = isLoopbackHost(url.hostname);
  if (!loopback && url.protocol !== 'https:') throw new MailtrixError('invalid_input', 'an endpoint on another machine must use https');
  return { url, loopback };
}
