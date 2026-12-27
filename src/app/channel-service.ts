import { randomUUID } from 'node:crypto';
import type { OutboundChannelKind } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { channelSecretSchemas, type TelegramSecret, type UrlSecret } from '../domain/contracts/oauth.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ChannelConfig, ChannelSettings, NotificationPayload } from '../domain/types.ts';
import { sendOutbound } from '../notify/channels/index.ts';
import { parseChannelUrl, parseFeishuUrl } from '../notify/channels/url.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { deleteChannel, getChannel, insertChannel, listChannels, updateChannel } from '../storage/channel-store.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { dropChannelFromSchedules } from '../storage/schedules.ts';
import { immediateBlocking, immediateWithRetry } from '../storage/transaction.ts';
import { isPublicAddress, literalAddress } from './address-guard.ts';
import { loadChannelSecret, registerChannelSecret } from './channel-loader.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { ChannelSecret, Services } from './services.ts';
import { validChannel, validChannelChange } from './validation.ts';

export function channelService(context: ServiceContext): Services['channels'] {
  const { db, lifecycle, redactor, clock, now, http } = context;
  const channel = (id: string): ChannelConfig => required(getChannel(db, id), 'channel');
  const outbound = (id: string, what: string): ChannelConfig => {
    if (id === NATIVE_CHANNEL_ID) throw new MailtrixError('invalid_input', `the native channel cannot be ${what}`);
    return channel(id);
  };
  const accountsExist = (ids: string[] | null) => { for (const id of ids ?? []) required(getAccount(db, id), 'account'); };
  const audit = (event: Parameters<typeof writeAudit>[1]['event'], detail: Record<string, string | boolean | null>) => writeAudit(db, { at: now(), actor: 'cli', event, detail });
  /** A restriction withdraws what is waiting, in the same transaction. */
  const change = (id: string, next: (current: ChannelConfig) => ChannelConfig) => immediateBlocking(db, () => {
    const changed = next(channel(id));
    accountsExist(changed.accountIds);
    updateChannel(db, changed);
    audit('channel.changed', { channel: id, enabled: changed.enabled, min_severity: changed.minSeverity, content: changed.content });
  });

  return {
    async add(input, secret) {
      const config = validChannel(input);
      const checked = checkSecret(config.kind, secret, config.settings);
      registerChannelSecret(redactor, config.id, checked.value);
      const settings = { ...config.settings, ...checked.settings };
      const refuse = () => {
        if (getChannel(db, config.id)) throw new MailtrixError('conflict', 'a channel with this id already exists');
        accountsExist(config.accountIds);
      };
      refuse();
      await lifecycle.exclusive((steps) => steps.storeBundle('channel', checked.value, (ref) => {
        refuse();
        insertChannel(db, { ...config, settings, credentialRef: ref }, now());
        audit('channel.added', { channel: config.id, kind: config.kind, min_severity: config.minSeverity, content: config.content });
        audit('credential.stored', { ref, kind: 'channel' });
      }));
    },
    list: () => listChannels(db),
    update(id, input) {
      const valid = validChannelChange(input);
      change(id, (current) => ({ ...current, ...valid }));
    },
    setEnabled(id, enabled) { change(id, (current) => ({ ...current, enabled })); },
    async remove(id) {
      const seen = outbound(id, 'removed');
      await lifecycle.exclusive((steps) => steps.release(() => {
        const current = channel(id);
        if (current.credentialRef !== seen.credentialRef) throw new MailtrixError('conflict', 'the channel changed while it was being removed');
        deleteChannel(db, id);
        dropChannelFromSchedules(db, id, now());
        setRefState(db, current.credentialRef!, 'deleting', now());
        audit('channel.removed', { channel: id });
      }));
    },
    async test(id) {
      const config = outbound(id, 'tested');
      const secret = await loadChannelSecret(context, config);
      // As for a notification, the request is recorded before it is sent, and only while the channel is still the same.
      await immediateWithRetry(db, () => {
        if (channel(id).credentialRef !== config.credentialRef) throw new MailtrixError('conflict', 'the channel changed while it was being tested');
        audit('channel.request', { channel: id, kind: config.kind, content: config.content, notification: null });
      });
      const outcome = await sendOutbound({ http, clock, timeoutMs: LIMITS.channelTimeoutMs }, config, secret, testMessage(clock.now()), new AbortController().signal);
      if (outcome.kind === 'rejected') throw new MailtrixError('channel_rejected', 'the service refused the message');
      if (outcome.kind === 'unknown') throw new MailtrixError('timeout', 'the service did not answer in time');
      if (outcome.kind === 'retry') throw new MailtrixError(outcome.code, 'the message could not be delivered now');
    },
  };
}

function testMessage(createdAt: Date): NotificationPayload {
  return {
    id: `test:${randomUUID()}`, kind: 'system', severity: 'important', title: 'Mailtrix', body: 'This is a test message from Mailtrix.', sound: false,
    accountId: null, accountLabel: null, createdAt,
  };
}

/** The secret as it is stored, and what the database may know of it. */
function checkSecret(kind: OutboundChannelKind, secret: ChannelSecret, settings: ChannelSettings): { value: UrlSecret | TelegramSecret; settings: ChannelSettings } {
  const parsed = channelSecretSchemas[kind].safeParse(secret);
  if (!parsed.success) throw new MailtrixError('invalid_input', kind === 'telegram' ? 'the bot token is not valid' : 'the URL or the signing secret is not valid');
  if ('token' in parsed.data) return { value: parsed.data, settings: {} };
  const url = kind === 'feishu' ? parseFeishuUrl(parsed.data.url) : parseChannelUrl(parsed.data.url, { allowHttpLoopback: settings.allowLocalNetwork === true });
  const literal = literalAddress(url);
  if (literal !== null && !settings.allowLocalNetwork && !isPublicAddress(literal, false)) throw new MailtrixError('invalid_input', 'the channel URL leads to an address that is not public');
  return { value: parsed.data, settings: { displayHost: url.hostname } };
}
