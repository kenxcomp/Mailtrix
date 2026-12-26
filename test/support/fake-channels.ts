import { FEISHU_HOSTS, TELEGRAM_API } from '../../src/domain/contracts/oauth.ts';
import type { VendorHost, VendorNet, VendorReply } from './vendor-net.ts';

export const TELEGRAM_TOKEN = '123456789:telegram-token-fixture_AAAA';
export const FEISHU_TOKEN = 'feishu-token-fixture-0001';
export const WEBHOOK_ORIGIN = 'https://hooks.example.test';
export const WEBHOOK_URL = `${WEBHOOK_ORIGIN}/services/webhook-token-fixture`;
export const FEISHU_URL = `https://${FEISHU_HOSTS[0]}/open-apis/bot/v2/hook/${FEISHU_TOKEN}`;

/** The three outbound services, each answering as documented when a message was accepted. Use `intercept` for errors. */
export class FakeChannels {
  readonly telegram: VendorHost;
  readonly feishu: VendorHost;
  readonly lark: VendorHost;
  readonly webhook: VendorHost;
  private constructor(hosts: { telegram: VendorHost; feishu: VendorHost; lark: VendorHost; webhook: VendorHost }) {
    this.telegram = hosts.telegram; this.feishu = hosts.feishu; this.lark = hosts.lark; this.webhook = hosts.webhook;
  }
  static async start(net: VendorNet): Promise<FakeChannels> {
    const feishu = (): VendorReply => ({ json: { code: 0, msg: 'success', data: {} } });
    return new FakeChannels({
      telegram: await net.host(TELEGRAM_API, ({ url }) => (url.pathname === `/bot${TELEGRAM_TOKEN}/sendMessage`
        ? { json: { ok: true, result: { message_id: 1 } } } : { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } })),
      feishu: await net.host(`https://${FEISHU_HOSTS[0]}`, feishu),
      lark: await net.host(`https://${FEISHU_HOSTS[1]}`, feishu),
      webhook: await net.host(WEBHOOK_ORIGIN, () => ({ status: 204, headers: { 'content-type': '' } })),
    });
  }
}
/** Telegram's answer to too many messages. The wait is in the body, not in a header. */
export const telegramLimited = (seconds: number): VendorReply => ({ status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: seconds } } });
/** Feishu reports errors in a 200 answer. */
export const feishuRefused = (code = 19021): VendorReply => ({ json: { code, msg: 'sign match fail', data: {} } });
