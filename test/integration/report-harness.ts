import type { TestContext } from 'node:test';
import { Secret } from '../../src/domain/secret.ts';
import { mail } from '../support/mail.ts';
import { mailboxServer } from './harness.ts';
import type { Hub } from './schedule-harness.ts';

export async function reportAccount(t: TestContext, r: Hub, id: string) {
  const { server, cert } = await mailboxServer(t);
  const address = `${id}@example.test`;
  const config = { ...r.account, id, address, host: server.host, port: server.port, username: server.user, trustedCertPem: cert.cert };
  const password = new Secret(server.password);
  await r.services.accounts.add(config, password);
  const append = (subject: string, text = subject) => server.inbox.append(
    mail({ subject, text, to: address, date: r.clock.now() }), { internalDate: r.clock.now() },
  );
  return { server, config, password, append };
}
