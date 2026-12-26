import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Dispatch, OutgoingMessage } from '../../domain/ports.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, SmtpConfig } from '../../domain/types.ts';
import { SmtpConnection, unexpected, type Reply } from './connection.ts';

/** Fixed, so that the name of the computer does not leave it (plan 3, section 6.6). */
const GREETING_NAME = '[127.0.0.1]';
/** After the text a server may check the mail before it answers. RFC 5321 suggests 10 minutes; an operation has only 5. */
const TEXT_REPLY_MS = 4 * 60 * 1000;

const isGood = ({ code }: Reply) => code >= 200 && code < 300;

/** A complete 4xx or 5xx answer is certain in every phase. */
function refused({ code }: Reply, what: string): MailtrixError {
  if (code >= 400 && code < 500) return new MailtrixError('rate_limited', `the mail server refuses ${what} at the moment`);
  if (code >= 500 && code < 600) return new MailtrixError('send_rejected', `the mail server refused ${what}`);
  return unexpected();
}
const assertGood = (reply: Reply, what: string): void => { if (!isGood(reply)) throw refused(reply, what); };

/** Logged in, over TLS in any case. Nothing was sent yet. */
export async function openSmtp(smtp: SmtpConfig, password: Secret, signal: AbortSignal, timings: EngineTimings): Promise<SmtpConnection> {
  const connection = await SmtpConnection.open(smtp, timings, signal);
  try {
    // A server that is busy or serves nobody says so here (RFC 5321, 3.1).
    assertGood(await connection.read(timings.greetingTimeoutMs ?? LIMITS.greetingTimeoutMs), 'the connection');
    let offers = await greet(connection);
    if (smtp.tlsMode === 'starttls') {
      if (!offers.has('STARTTLS') || !isGood(await connection.command('STARTTLS'))) throw new MailtrixError('starttls_unavailable', 'the mail server does not offer STARTTLS');
      await connection.secure(smtp, timings);
      offers = await greet(connection);
    }
    await login(connection, offers.get('AUTH') ?? [], smtp.username, password);
    return connection;
  } catch (error) { connection.destroy(); throw error; }
}

/** The extensions with their parameters. */
async function greet(connection: SmtpConnection): Promise<Map<string, string[]>> {
  const reply = await connection.command(`EHLO ${GREETING_NAME}`);
  assertGood(reply, 'the connection');
  return new Map(reply.lines.slice(1).map((line) => {
    const [name = '', ...parameters] = line.toUpperCase().trim().split(/[\s=]+/);
    return [name, parameters];
  }));
}

async function login(connection: SmtpConnection, mechanisms: string[], username: string, password: Secret): Promise<void> {
  const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  let reply: Reply;
  if (mechanisms.includes('PLAIN')) reply = await connection.command(`AUTH PLAIN ${base64(`\0${username}\0${password.reveal()}`)}`);
  else if (mechanisms.includes('LOGIN')) {
    reply = await connection.command('AUTH LOGIN');
    for (const answer of [username, password.reveal()]) if (reply.code === 334) reply = await connection.command(base64(answer));
  } else throw new MailtrixError('unsupported', 'the mail server offers no login with a password');
  if (isGood(reply)) return;
  if (reply.code >= 400 && reply.code < 500) throw new MailtrixError('auth_temporarily_refused', 'the mail server refuses logins at the moment');
  if (reply.code >= 500) throw new MailtrixError('auth_failed', 'the mail server rejected the user name or password');
  throw unexpected();
}

/**
 * Sends one message and returns the recipients that the server did not accept. Every error before the text is certain.
 * From then on only a complete refusal is, and everything else is `outcome_unknown`.
 */
export async function sendMail(connection: SmtpConnection, { mime, from, recipients }: Pick<OutgoingMessage, 'mime' | 'from' | 'recipients'>, dispatch: Dispatch, timings: EngineTimings): Promise<string[]> {
  for (const address of [from, ...recipients]) if (!/^[\x21-\x3b\x3d\x3f-\x7e]+$/.test(address)) throw new MailtrixError('invalid_input', 'an address cannot be sent to a mail server');
  const text = Buffer.from(`${Buffer.from(mime).toString('latin1').replace(/^\./gm, '..').replace(/(?:\r\n)?$/, '\r\n')}.\r\n`, 'latin1');
  await dispatch();
  assertGood(await connection.command(`MAIL FROM:<${from}>`), 'the sender');
  const refusals: { address: string; reply: Reply }[] = [];
  for (const address of recipients) {
    const reply = await connection.command(`RCPT TO:<${address}>`);
    // The server is about to close the connection.
    if (reply.code === 421) throw refused(reply, 'the message');
    if (!isGood(reply)) refusals.push({ address, reply });
  }
  if (refusals.length === recipients.length) throw refused((refusals.find(({ reply }) => reply.code < 500) ?? refusals[0]!).reply, 'every recipient');
  const ready = await connection.command('DATA');
  if (ready.code !== 354) throw refused(ready, 'the message');
  const answer = await sendText(connection, text, timings.socketIdleTimeoutMs ?? TEXT_REPLY_MS);
  if (isGood(answer)) return refusals.map(({ address }) => address);
  if (answer.code >= 400 && answer.code < 600) throw refused(answer, 'the message');
  throw unclear();
}

async function sendText(connection: SmtpConnection, text: Buffer, waitMs: number): Promise<Reply> {
  // What the server has said without being asked is found before the first byte of the text, so that this error is certain.
  connection.assertQuiet();
  try { return await connection.write(text, waitMs); } catch { throw unclear(); }
}
const unclear = () => new MailtrixError('outcome_unknown', 'the mail server may have accepted the message');
