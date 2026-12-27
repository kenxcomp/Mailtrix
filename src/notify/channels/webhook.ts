import { createHmac } from 'node:crypto';
import type { UrlSecret } from '../../domain/contracts/oauth.ts';
import { ANSWER_MAX_BYTES, type ChannelAdapter } from './outcome.ts';

/** The body and headers are a frozen contract (plan 2, section 8). The kinds of version 1 are closed, so a report has version 2 with the same fields (plan 4A, section 6.5). */
export const webhook: ChannelAdapter<UrlSecret> = {
  request(message, { url, secret }, { allowLocalNetwork }, at) {
    const body = JSON.stringify({
      version: message.kind === 'report' ? 2 : 1, id: message.id, kind: message.kind, severity: message.severity, account_id: message.accountId, account_label: message.accountLabel,
      title: message.title, body: message.body, created_at: message.createdAt.getTime(),
    });
    const timestamp = String(Math.floor(at.getTime() / 1000));
    const signature = secret === undefined ? {} : { 'x-mailtrix-signature': `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}` };
    return {
      url, method: 'POST', headers: { 'content-type': 'application/json', 'x-mailtrix-id': message.id, 'x-mailtrix-timestamp': timestamp, ...signature }, body,
      maxResponseBytes: ANSWER_MAX_BYTES, onLimit: 'truncate', direct: true, ...(allowLocalNetwork ? {} : { guard: 'public' as const }),
    };
  },
  accepted: () => true,
};
