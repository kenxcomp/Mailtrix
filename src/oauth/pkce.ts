import { createHash, randomBytes } from 'node:crypto';
import { Secret } from '../domain/secret.ts';

/** 256 bits each. The challenge is public, the verifier leaves this process only for the token endpoint. */
export function createPkce(): { state: string; verifier: Secret; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { state: randomBytes(32).toString('base64url'), verifier: new Secret(verifier), challenge: createHash('sha256').update(verifier).digest('base64url') };
}
