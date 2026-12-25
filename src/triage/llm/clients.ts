import { notImplemented } from '../../domain/errors.ts';
import type { LlmClientFactory } from '../../domain/ports.ts';

/** Clients for all four providers. Throws `llm_unavailable` (network, 429, 5xx) or `llm_invalid_output` (anything else). */
export const createLlmClient: LlmClientFactory = () => notImplemented('createLlmClient');
