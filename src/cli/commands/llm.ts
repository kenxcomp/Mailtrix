import { createHttpTransport } from '../../app/http.ts';
import type { NewLlmProfile } from '../../app/services.ts';
import { validProfile } from '../../app/validation.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { LlmProviderKind } from '../../domain/contracts/enums.ts';
import type { Secret } from '../../domain/secret.ts';
import type { LlmProfile } from '../../domain/types.ts';
import { mayRunHere, runsOnThisMachine } from '../../triage/llm/locality.ts';
import { given, usage, type Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { table } from '../format.ts';
import { confirm } from '../secret-input.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;

const LOCAL_EXPLANATION = `--local declares that text sent to this endpoint stays on this computer. Mail then goes to it
in full, under every privacy policy. A service on this computer can still pass mail on to others,
for example a proxy or a program that signs in to a cloud service. Mailtrix cannot see that.`;

export const llmCommands: Record<string, Command> = {
  'llm add': {
    options: { id: text, provider: text, 'base-url': text, model: text, local: flag, yes: flag, 'daily-limit': text, 'key-stdin': flag, 'no-key': flag },
    async run(context, args) {
      const profile = newProfile(args);
      if (args.flag('key-stdin') && args.flag('no-key')) throw usage('use either --key-stdin or --no-key');
      if (args.flag('yes') && !args.flag('local')) throw usage('--yes belongs to --local');
      if (args.flag('local')) {
        if (args.flag('yes')) context.note(LOCAL_EXPLANATION);
        else if (!(await confirm(`${LOCAL_EXPLANATION}\nDeclare this endpoint as local?`, '--yes'))) throw usage('cancelled');
      }
      const key = args.flag('no-key') ? null : await context.secret(args.flag('key-stdin'), `API key for ${profile.id}: `, '--key-stdin or --no-key');
      await context.withServices(async (services) => {
        await services.llm.add(profile, key);
        const added = services.llm.list().find((p) => p.id === profile.id);
        if (added?.runsLocally) await warnIfCloud(context, added, key);
      });
      context.done(`Added model profile ${profile.id}. Use it with: mailtrix llm assign <account-id> ${profile.id}`, profile.id);
    },
  },
  'llm list': {
    async run(context) {
      const profiles = (await context.withServices((services) => services.llm.list())).map((p) => ({
        id: p.id, provider: p.provider, base_url: p.baseUrl, model: p.model, local: p.runsLocally, daily_limit: p.dailyLimit, has_key: p.credentialRef !== null,
      }));
      context.print({ profiles }, profiles.length === 0 ? 'No model profiles.' : table([
        ['ID', 'PROVIDER', 'MODEL', 'DECLARED LOCAL', 'DAILY LIMIT', 'BASE URL'],
        ...profiles.map((p) => [p.id, p.provider, p.model, p.local ? 'yes' : 'no', p.daily_limit, p.base_url]),
      ]));
    },
  },
  'llm test': change((services, args) => services.llm.test(args.positional(0)), ['<id>'], 'The model answered a synthetic test message correctly.'),
  'llm remove': change((services, args) => services.llm.remove(args.positional(0)), ['<id>'], 'Model profile removed, with its key.'),
  'llm assign': change((services, args) => {
    const profile = args.positional(1);
    services.llm.assign(args.positional(0), profile === 'none' ? null : profile);
  }, ['<account-id>', '<profile-id|none>'], 'Model assignment changed.'),
};

function newProfile(args: Args): NewLlmProfile {
  const profile: NewLlmProfile = {
    id: args.required('id'), provider: args.required('provider') as LlmProviderKind, baseUrl: args.required('base-url'), model: args.required('model'),
    ...given<Partial<NewLlmProfile>>({ runsLocally: args.flag('local') || undefined, dailyLimit: args.number('daily-limit') }),
  };
  validProfile(profile);
  return profile;
}

async function warnIfCloud(context: CommandContext, profile: LlmProfile, key: Secret | null): Promise<void> {
  if (await runsOnThisMachine(profile, key, createHttpTransport(), AbortSignal.timeout(LIMITS.connectTimeoutMs))) return;
  context.note(mayRunHere(profile)
    ? 'Note: the model details do not show that this model runs on this computer. Until they do, it is treated as a cloud model.'
    : 'Note: the endpoint or model name belongs to another machine, so --local has no effect. It is treated as a cloud model.');
}
