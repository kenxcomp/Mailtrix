import type { HttpTransport } from '../../domain/ports.ts';
import type { Secret } from '../../domain/secret.ts';
import type { LlmProfile } from '../../domain/types.ts';
import { ollamaBase, postJson, readJson } from './clients.ts';
import { parseEndpoint } from './endpoint.ts';

/** Ollama names of models that run on its servers: tag `cloud` or a tag that ends with `-cloud`. */
export function isCloudTagged(model: string): boolean { return /[:-]cloud$/i.test(model.trim()); }

/** What can be told without a request. The name counts for every provider: Ollama also speaks the OpenAI format. */
export function mayRunHere(profile: LlmProfile): boolean {
  return profile.runsLocally && parseEndpoint(profile.baseUrl).loopback && !isCloudTagged(profile.model);
}

/**
 * Whether text sent to this profile stays on this machine (plan section 6.7). Everything that cannot be
 * proven local is cloud. Ollama is asked every time, because a model can become remote after setup.
 */
export async function runsOnThisMachine(profile: LlmProfile, key: Secret | null, http: HttpTransport, signal: AbortSignal): Promise<boolean> {
  if (!mayRunHere(profile)) return false;
  if (profile.provider !== 'ollama') return true;
  try {
    const url = `${ollamaBase(profile.baseUrl.replace(/\/+$/, ''))}/api/show`;
    const response = await postJson(http, { url, headers: key ? { authorization: `Bearer ${key.reveal()}` } : {}, body: { model: profile.model } }, signal);
    const details = readJson(response.body);
    // A successful answer always has `details`, for local models too. Anything else proves nothing.
    const model = details.get('details').value;
    if (response.status !== 200 || details.get('error').value !== undefined || typeof model !== 'object' || model === null || Array.isArray(model)) return false;
    const parent = details.get('details').get('parent_model').string;
    return !isSet(details.get('remote_host').value) && !isSet(details.get('remote_model').value) && !(parent !== null && isCloudTagged(parent));
  } catch {
    // Unreadable details mean cloud. The caller applies the stricter rules.
    return false;
  }
}

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
