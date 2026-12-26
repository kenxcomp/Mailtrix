import { createHmac } from 'node:crypto';
import type { UrlSecret } from '../../domain/contracts/oauth.ts';
import { ANSWER_MAX_BYTES, bodyOf, type ChannelAdapter } from './outcome.ts';

/** Feishu and Lark. Errors come in a 200 answer with another `code`. */
export const feishu: ChannelAdapter<UrlSecret> = {
  request(message, { url, secret }, _settings, at) {
    const timestamp = String(Math.floor(at.getTime() / 1000));
    // As documented, the text to sign is the key, and the message is empty.
    const signed = secret === undefined ? {} : { timestamp, sign: createHmac('sha256', `${timestamp}\n${secret}`).digest('base64') };
    // `<at user_id="all">` would mention everyone.
    const text = `${message.title}\n${message.body}`.replaceAll('<', '＜').replaceAll('>', '＞');
    return {
      url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...signed, msg_type: 'text', content: { text } }),
      maxResponseBytes: ANSWER_MAX_BYTES, onLimit: 'truncate', direct: false,
    };
  },
  accepted: (response) => bodyOf(response)['code'] === 0,
};
