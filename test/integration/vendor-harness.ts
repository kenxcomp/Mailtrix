import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { SQLInputValue } from 'node:sqlite';
import { createEngine, type EngineDeps } from '../../src/app/engine.ts';
import type { OAuthLogin } from '../../src/app/login.ts';
import { createServices, type NewOAuthAccount, type ServiceDeps } from '../../src/app/services.ts';
import { GMAIL_API, GRAPH_API } from '../../src/domain/contracts/oauth.ts';
import { matchVendorRequest, matchVendorWrite } from '../../src/domain/contracts/vendor-requests.ts';
import { type WritePolicy } from '../../src/domain/contracts/writes.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeOAuth, type BrowserChoice } from '../support/fake-oauth.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { VendorNet } from '../support/vendor-net.ts';

/** Someone puts the message back. A request names the place where the message was, so a chain of approvals needs this between its steps. */
export function backToInbox(api: FakeGmail | FakeGraph, id: string): void {
  if (api instanceof FakeGraph) return void api.move(id, api.inbox.id);
  api.removeLabels(id, 'SPAM', 'TRASH');
  api.addLabels(id, 'INBOX');
}

export function vendorRig(t: TestContext, overrides: Partial<Omit<ServiceDeps, 'clock'>> & { clock?: FakeClock } = {}) {
  const clock = overrides.clock ?? new FakeClock();
  const credentials = new MemoryCredentialStore();
  const notifier = new RecordingNotifier();
  const home = mkdtempSync(join(tmpdir(), 'mailtrix-vendors-'));
  const { checkpoint, ...shared } = overrides;
  const engines: Awaited<ReturnType<typeof createEngine>>[] = [];
  const issued = new Map<string, FakeOAuth>();
  let closeServices = () => {};
  t.after(async () => {
    try {
      await Promise.all(engines.map((engine) => engine.stop()));
      assert.deepEqual(net.escaped, []);
      for (const request of net.sent) {
        const origin = new URL(request.url).origin;
        const provider = origin === GMAIL_API ? 'gmail' : origin === GRAPH_API ? 'outlook' : null;
        if (provider) assert.ok(matchVendorRequest(provider, request.method, request.url)
          || matchVendorWrite(provider, request.method, request.url, policies.get(request) ?? 'read_only'),
        `disallowed vendor request: ${request.method} ${new URL(request.url).pathname}`);
        const authorization = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        const token = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
        if (!token) continue;
        for (const [kind, oauth] of issued) {
          if (oauth.secrets.has(token)) assert.equal(origin, kind === 'gmail' ? GMAIL_API : GRAPH_API);
        }
      }
    } finally {
      closeServices();
      rmSync(home, { recursive: true, force: true });
    }
  });

  const net = new VendorNet(t, clock);
  const policies = new Map<object, WritePolicy>();
  const http: ServiceDeps['http'] = (request, signal) => {
    const origin = new URL(request.url).origin;
    const provider = origin === GMAIL_API ? 'gmail' : origin === GRAPH_API ? 'outlook' : null;
    if (provider && !matchVendorRequest(provider, request.method, request.url)) {
      const authorization = Object.entries(request.headers)
        .find(([name]) => name.toLowerCase() === 'authorization')?.[1];
      const address = issued.get(provider)?.mailboxOf(authorization);
      const accounts = rows('SELECT write_policy FROM accounts WHERE provider = ? AND lower(address) = lower(?)',
        provider, address ?? '');
      if (accounts.length === 1) policies.set(request, accounts[0]!.write_policy as WritePolicy);
    }
    return net.transport(request, signal);
  };
  const deps = { home, clock, credentials, http, ...shared };
  const services = createServices({ ...deps, ...(checkpoint ? { checkpoint } : {}) });
  closeServices = () => services.close();

  function rows(sql: string, ...params: SQLInputValue[]) {
    const db = openDatabase(deps.home, 'readonly');
    try { return db.prepare(sql).all(...params).map((row) => ({ ...row })); }
    finally { db.close(); }
  }

  async function engine(options: Partial<EngineDeps> = {}) {
    const instance = await createEngine({ ...deps, notifier, random: () => 0.5, ...options });
    engines.push(instance);
    return instance;
  }

  async function gmail(address?: string) {
    const oauth = await FakeOAuth.start(net, 'gmail', clock);
    issued.set('gmail', oauth);
    return { oauth, api: await FakeGmail.start(net, oauth, clock, address) };
  }

  async function graph(address?: string) {
    const oauth = await FakeOAuth.start(net, 'outlook', clock);
    issued.set('outlook', oauth);
    return { oauth, api: await FakeGraph.start(net, oauth, clock, address) };
  }

  function input(oauth: FakeOAuth, address: string, options: Partial<NewOAuthAccount> = {}): NewOAuthAccount {
    return { id: oauth.provider, provider: oauth.provider, address, clientId: 'client-fixture', ...options };
  }

  async function login(oauth: FakeOAuth, action: (login: OAuthLogin) => Promise<unknown>, choice?: BrowserChoice) {
    const browser: Array<ReturnType<FakeOAuth['browse']>> = [];
    const abort = new AbortController();
    let authorize: URL | undefined;
    await action({
      method: 'loopback', signal: abort.signal,
      prompt(p) {
        if (p.kind !== 'url') return;
        authorize = new URL(p.url);
        const page = oauth.browse(p.url, choice);
        browser.push(page);
        void page.catch(() => abort.abort());
      },
      clientSecret: async () => oauth.clientSecret === null ? null : new Secret(oauth.clientSecret),
    });
    assert.ok(authorize);
    assert.equal(browser.length, 1);
    const page = await browser[0]!;
    assert.equal(page.status, 200);
    return { authorize, page };
  }

  const add = (oauth: FakeOAuth, address: string, options?: Partial<NewOAuthAccount>, choice?: BrowserChoice) =>
    login(oauth, (flow) => services.accounts.addOAuth(input(oauth, address, options), flow), choice);
  const reauth = (oauth: FakeOAuth, id = oauth.provider as string, choice?: BrowserChoice) =>
    login(oauth, (flow) => services.accounts.reauth(id, flow), choice);
  const visible = () => rows(
    'SELECT subject FROM messages WHERE id IN (SELECT message_id FROM message_locations WHERE removed_at IS NULL) ORDER BY subject',
  ).map((row) => row.subject);

  return { ...deps, clock, credentials, notifier, services, net, rows, engine, gmail, graph, input, login, add, reauth, visible };
}

export type VendorRig = ReturnType<typeof vendorRig>;

export async function sourceOutage(t: TestContext, provider: 'gmail' | 'outlook', fault: 'status' | 'connection') {
  const { mail } = await import('../support/mail.ts');
  const r = vendorRig(t);
  const fixture = await (provider === 'gmail' ? r.gmail() : r.graph());
  const { api, oauth } = fixture;
  await r.add(oauth, api.address);
  const engine = await r.engine();
  const first = await engine.runOnce({ force: true });
  assert.equal(first.accounts.find(({ accountId }) => accountId === provider)?.ok, true);
  await r.clock.advance(1000);
  const names = ['first during outage', 'second during outage', 'third during outage'];
  for (const subject of names) api.deliver(mail({ subject, to: api.address }));
  const isSource = (url: URL) => url.pathname.endsWith('/$value') || url.searchParams.get('format') === 'raw';
  api.host.intercept = ({ url }) => isSource(url) ? (fault === 'status' ? { status: 503 } : 'drop') : undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await engine.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT parse_status FROM messages'), []);
  }
  const failed = api.host.count(({ url }) => isSource(url));
  assert.ok(failed >= names.length);
  assert.equal(r.notifier.delivered.length, 0);
  api.host.intercept = () => undefined;
  const resumed = await engine.runOnce({ force: true });
  assert.equal(resumed.accounts.find(({ accountId }) => accountId === provider)?.ok, true);
  assert.deepEqual(r.visible(), names);
  assert.deepEqual(r.rows('SELECT DISTINCT parse_status FROM messages'), [{ parse_status: 'ok' }]);
  assert.equal(api.host.count(({ url }) => isSource(url)) - failed, names.length);
  assert.equal(r.notifier.delivered.length, names.length);
}

export async function firstListingExpiry(t: TestContext, provider: 'gmail' | 'outlook', phase: 'choosing' | 'done') {
  const { mail } = await import('../support/mail.ts');
  const r = vendorRig(t);
  const fixture = await (provider === 'gmail' ? r.gmail() : r.graph());
  const { api, oauth } = fixture;
  await r.add(oauth, api.address);
  const at = r.clock.now().getTime();
  const old = Array.from({ length: phase === 'choosing' ? 501 : 2 }, (_, i) => {
    const subject = `old-${String(i).padStart(3, '0')}`;
    api.deliver(mail({ subject }), { receivedAt: new Date(at - 600_000 + i * 1000) });
    return subject;
  });
  api.deliver(mail({ subject: 'live', to: api.address }));
  const crash = new Error('first listing checkpoint');
  let expired = false;
  const engine = await r.engine({ checkpoint(name) {
    if (name !== 'sync.after_commit' || expired) return;
    if (!r.rows('SELECT id FROM mailbox_epochs WHERE listing=?', phase).length) return;
    if ('expireHistory' in api) api.expireHistory();
    else api.expireDelta('syncStateNotFound');
    expired = true;
    throw crash;
  } });
  const isStart = (url: URL) => provider === 'gmail'
    ? url.pathname.endsWith('/messages') && !url.searchParams.has('pageToken')
    : url.pathname.toLowerCase().endsWith('/delta') && url.searchParams.has('$select');
  await assert.rejects(engine.runOnce({ force: true }), (error) => error === crash);
  assert.ok(expired);
  await engine.stop();
  const previous = api.host.count(({ url }) => isStart(url));
  await r.clock.advance(60_000);
  const recovered = await r.engine();
  const ticker = setInterval(() => { void r.clock.advance(1000); }, 10);
  try {
    const result = await recovered.runOnce({ force: true });
    assert.equal(result.accounts.find(({ accountId }) => accountId === provider)?.ok, true);
  } finally { clearInterval(ticker); }
  assert.ok(api.host.count(({ url }) => isStart(url)) > previous);
  assert.deepEqual(r.visible(), ['live', ...old.slice(phase === 'choosing' ? 1 : 0)]);
  assert.deepEqual(r.rows("SELECT subject FROM messages WHERE origin='live'"), [{ subject: 'live' }]);
  assert.equal(r.notifier.delivered.length, 1);
}
