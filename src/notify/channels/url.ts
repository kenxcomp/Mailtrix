import { LIMITS } from '../../domain/contracts/limits.ts';
import { FEISHU_HOSTS, FEISHU_PATH_PREFIX } from '../../domain/contracts/oauth.ts';
import { MailtrixError } from '../../domain/errors.ts';

/** The rules of plan 2, section 6.8, for what can be seen in the address itself. A message never repeats it. */
export function parseChannelUrl(text: string, options: { allowHttpLoopback: boolean }): URL {
  if (text.length > LIMITS.channelUrlMaxChars || !URL.canParse(text)) throw invalid(`must be a complete address with at most ${LIMITS.channelUrlMaxChars} characters`);
  const url = new URL(text);
  if (url.username !== '' || url.password !== '') throw invalid('must not contain a user name or password');
  if (url.hash !== '' || text.includes('#')) throw invalid('must not contain a fragment');
  if (url.protocol === 'https:' || (url.protocol === 'http:' && options.allowHttpLoopback && isLoopback(url.hostname))) return url;
  throw invalid('must start with https://');
}

/** Only the two documented hosts and their path for bots. */
export function parseFeishuUrl(text: string): URL {
  const url = parseChannelUrl(text, { allowHttpLoopback: false });
  const token = url.pathname.startsWith(FEISHU_PATH_PREFIX) ? url.pathname.slice(FEISHU_PATH_PREFIX.length) : '';
  if (!FEISHU_HOSTS.some((host) => host === url.host) || !/^[A-Za-z0-9_-]+$/.test(token) || url.search !== '') {
    throw invalid(`must be https://${FEISHU_HOSTS.join(' or https://')} followed by ${FEISHU_PATH_PREFIX}<token>`);
  }
  return url;
}

/** Literal addresses only: a name could lead anywhere. */
function isLoopback(hostname: string): boolean { return /^127(\.\d{1,3}){3}$/.test(hostname) || hostname === '[::1]'; }

function invalid(rule: string): MailtrixError { return new MailtrixError('invalid_input', `the channel URL ${rule}`); }
