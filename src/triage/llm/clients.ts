import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { HttpResponse, HttpTransport, LlmClient, LlmClientFactory } from '../../domain/ports.ts';
import type { LlmProfile, LlmRequest } from '../../domain/types.ts';
import { ANSWER_JSON_SCHEMA, invalidOutput } from './answer.ts';
import { parseEndpoint } from './endpoint.ts';

const ANTHROPIC_VERSION = '2026-10-21';

/** What differs between providers: where the request goes, its shape, and where the text is in the answer. */
interface Dialect {
  url(base: string, model: string): string;
  headers(key: string): Record<string, string>;
  body(model: string, request: LlmRequest, schema: object): unknown;
  /** The complete text of the answer, or null when it was cut, refused or has another shape. */
  text(answer: Json): string | null;
}

/** Untrusted JSON, read field by field. */
class Json {
  readonly value: unknown;
  constructor(value: unknown) { this.value = value; }
  get(key: string | number): Json {
    return new Json(typeof this.value === 'object' && this.value !== null && Object.hasOwn(this.value, key) ? (this.value as Record<string | number, unknown>)[key] : undefined);
  }
  get items(): Json[] { return Array.isArray(this.value) ? this.value.map((v) => new Json(v)) : []; }
  get string(): string | null { return typeof this.value === 'string' ? this.value : null; }
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
/** Appends an API path once, whether or not the base URL already ends with its version. */
const versioned = (base: string, version: string, path: string) => (base.endsWith(`/${version}`) ? `${base}${path}` : `${base}/${version}${path}`);

const DIALECTS: Record<LlmProfile['provider'], Dialect> = {
  'openai-compatible': {
    url: (base) => `${base}/chat/completions`,
    headers: bearer,
    body: (model, r) => ({
      model, messages: [{ role: 'system', content: r.system }, { role: 'user', content: r.user }],
      max_completion_tokens: r.maxOutputTokens, response_format: { type: 'json_object' },
    }),
    text(answer) {
      const choice = answer.get('choices').get(0);
      // Some compatible servers leave the reason out.
      const reason = choice.get('finish_reason').value ?? 'stop';
      return reason === 'stop' ? choice.get('message').get('content').string : null;
    },
  },
  anthropic: {
    url: (base) => versioned(base, 'v1', '/messages'),
    headers: (key) => ({ ...bearer(key), 'anthropic-version': ANTHROPIC_VERSION }),
    body: (model, r, schema) => ({
      model, max_tokens: r.maxOutputTokens, system: r.system, messages: [{ role: 'user', content: r.user }],
      output_config: { format: { type: 'json_schema', schema } },
    }),
    text(answer) {
      if (!['end_turn', 'stop_sequence'].includes(answer.get('stop_reason').string ?? '')) return null;
      // Other block types, such as thinking, may come first.
      return joined(answer.get('content').items.filter((block) => block.get('type').value === 'text'));
    },
  },
  gemini: {
    url: (base, model) => versioned(base, base.endsWith('/v1') ? 'v1' : 'v1beta', `/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`),
    // A key in the URL would end up in proxy and server logs.
    headers: (key) => ({ 'x-goog-api-key': key }),
    body: (_model, r) => ({
      systemInstruction: { parts: [{ text: r.system }] }, contents: [{ role: 'user', parts: [{ text: r.user }] }],
      generationConfig: { maxOutputTokens: r.maxOutputTokens, responseMimeType: 'application/json' },
    }),
    text(answer) {
      const candidate = answer.get('candidates').get(0);
      if (candidate.get('finishReason').value !== 'STOP') return null;
      return joined(candidate.get('content').get('parts').items.filter((part) => part.get('thought').value !== true));
    },
  },
  ollama: {
    url: (base) => `${ollamaBase(base)}/api/chat`,
    headers: bearer,
    body: (model, r, schema) => ({
      model, messages: [{ role: 'system', content: r.system }, { role: 'user', content: r.user }],
      stream: false, format: schema, options: { num_predict: r.maxOutputTokens },
    }),
    text: (answer) => (answer.get('done_reason').value === 'length' || answer.get('done').value === false ? null : answer.get('message').get('content').string),
  },
};

function joined(parts: Json[]): string | null {
  const texts = parts.map((part) => part.get('text').string).filter((t) => t !== null);
  return texts.length > 0 ? texts.join('') : null;
}

export function ollamaBase(base: string): string { return base.replace(/\/api$/, ''); }

/** `schema`: the form of the answer, that of triage if missing. */
export type ModelClientFactory = (...args: [...Parameters<LlmClientFactory>, schema?: object]) => LlmClient;
/** Clients for all four providers. Throws `llm_unavailable` (network, 429, 5xx) or `llm_invalid_output` (anything else). */
export const createLlmClient: ModelClientFactory = (profile, apiKey, http, schema = ANSWER_JSON_SCHEMA) => {
  const dialect = DIALECTS[profile.provider];
  const base = profile.baseUrl.replace(/\/+$/, '');
  return {
    async complete(request, signal) {
      const response = await postJson(http, {
        url: dialect.url(base, profile.model), headers: apiKey ? dialect.headers(apiKey.reveal()) : {}, body: dialect.body(profile.model, request, schema),
      }, signal);
      if (response.status === 429 || response.status >= 500) throw new MailtrixError('llm_unavailable', `the model service answered with status ${response.status}`);
      // Redirects are not followed, so neither the key nor mail reaches another host.
      if (response.status !== 200) throw invalidOutput(`the model service answered with status ${response.status}`);
      const text = dialect.text(readJson(response.body));
      if (text === null || text.trim() === '') throw invalidOutput('the model gave no complete answer');
      return text;
    },
  };
};

export async function postJson(http: HttpTransport, call: { url: string; headers: Record<string, string>; body: unknown }, signal: AbortSignal): Promise<HttpResponse> {
  const { loopback } = parseEndpoint(call.url);
  try {
    return await http({
      url: call.url, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...call.headers },
      body: JSON.stringify(call.body), maxResponseBytes: LIMITS.llmResponseMaxBytes, direct: loopback,
    }, signal);
  } catch (error) {
    if (error instanceof MailtrixError && error.code === 'protocol_error') throw invalidOutput('the model service answered with too much data');
    throw new MailtrixError('llm_unavailable', 'the model service could not be reached');
  }
}

export function readJson(body: string): Json {
  try { return new Json(JSON.parse(body)); } catch { throw invalidOutput('the model service did not answer with JSON'); }
}
