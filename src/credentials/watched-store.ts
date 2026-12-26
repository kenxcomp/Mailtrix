import type { CredentialStore } from '../domain/ports.ts';
import type { Redactor } from './redactor.ts';

/** The name of one part of a bundle: a UUID and a number. */
const PART = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}-\d+$/;

/**
 * Every secret that passes through is known to the redactor from then on. Parts of a bundle are left out: they are cut at
 * any place, so whoever reads or creates a bundle registers each secret in it.
 */
export function watchCredentials(store: CredentialStore, redactor: Redactor): CredentialStore {
  return {
    set: (ref, secret) => { redactor.register(secret); return store.set(ref, secret); },
    setParts: (parts) => store.setParts(parts),
    get: async (ref) => {
      const secret = await store.get(ref);
      if (!PART.test(ref)) redactor.register(secret);
      return secret;
    },
    delete: (ref) => store.delete(ref),
  };
}
