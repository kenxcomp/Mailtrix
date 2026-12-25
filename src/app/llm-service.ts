import { randomUUID } from 'node:crypto';
import { assertStorable } from '../credentials/keychain.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount, getProfile, insertProfile, listProfiles } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { immediateBlocking, immediateWithRetry } from '../storage/transaction.ts';
import { parseAnswer } from '../triage/llm/answer.ts';
import { createLlmClient } from '../triage/llm/clients.ts';
import { runsOnThisMachine } from '../triage/llm/locality.ts';
import { syntheticPrompt } from '../triage/prompt.ts';
import { auditDetail } from '../triage/runner.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validProfile } from './validation.ts';

export function llmService({ db, lifecycle, credentials, http, now }: ServiceContext): Services['llm'] {
  const profile = (id: string) => required(getProfile(db, id), 'model profile');

  return {
    async add(input, apiKey) {
      const valid = validProfile(input);
      if (apiKey) assertStorable(apiKey);
      const refuseTaken = () => { if (getProfile(db, valid.id)) throw new MailtrixError('conflict', 'a model profile with this id already exists'); };
      refuseTaken();
      const insert = (credentialRef: string | null) => {
        refuseTaken();
        insertProfile(db, { ...valid, generation: randomUUID(), credentialRef });
        writeAudit(db, { at: now(), actor: 'cli', event: 'llm_profile.added', detail: { profile: valid.id, provider: valid.provider, host: new URL(valid.baseUrl).host, runs_locally: valid.runsLocally } });
        if (credentialRef !== null) writeAudit(db, { at: now(), actor: 'cli', event: 'credential.stored', detail: { ref: credentialRef, kind: 'llm', profile: valid.id } });
      };
      if (apiKey) await lifecycle.exclusive((steps) => steps.store('llm', apiKey, insert));
      else await immediateWithRetry(db, () => insert(null));
    },
    list: () => listProfiles(db),
    assign(accountId, profileId) {
      immediateBlocking(db, () => {
        required(getAccount(db, accountId), 'account');
        if (profileId !== null) profile(profileId);
        db.prepare('UPDATE accounts SET llm_profile_id = ? WHERE id = ?').run(profileId, accountId);
        writeAudit(db, { at: now(), actor: 'cli', event: 'llm_profile.assigned', accountId, detail: { profile: profileId } });
      });
    },
    async remove(id) {
      const seen = profile(id);
      await lifecycle.exclusive((steps) => steps.release(() => {
        const current = profile(id);
        if (current.generation !== seen.generation) throw new MailtrixError('conflict', 'the model profile changed while it was being removed');
        db.prepare('DELETE FROM llm_profiles WHERE id = ?').run(id);
        if (current.credentialRef !== null) setRefState(db, current.credentialRef, 'deleting', now());
        writeAudit(db, { at: now(), actor: 'cli', event: 'llm_profile.removed', detail: { profile: id } });
      }));
    },
    async test(id) {
      const tested = profile(id);
      const key = tested.credentialRef === null ? null : await credentials.get(tested.credentialRef);
      const signal = AbortSignal.timeout(LIMITS.llmTimeoutMs);
      const request = syntheticPrompt();
      const local = await runsOnThisMachine(tested, key, http, signal);
      await immediateWithRetry(db, () => writeAudit(db, {
        at: now(), actor: 'cli', event: 'llm.request', detail: { message_id: null, ...auditDetail(tested, 'test', local, request) },
      }));
      parseAnswer(await createLlmClient(tested, key, http).complete(request, signal));
    },
  };
}
