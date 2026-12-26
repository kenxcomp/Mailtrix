import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createMessageReader } from '../../src/app/message-reader.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { createContentParser } from '../../src/content/parser.ts';
import type { ErrorCode } from '../../src/domain/contracts/enums.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { FeedSession } from '../../src/domain/ports.ts';
import type { FeedItem, OAuthAccountConfig } from '../../src/domain/types.ts';
import { createStaticSecurityAnalyzer } from '../../src/security/analyzer.ts';
import { insertAccount } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FeedStorage } from '../../src/storage/feed-store.ts';
import { IS_VISIBLE } from '../../src/storage/visibility.ts';
import { Writer } from '../../src/storage/writer.ts';
import { runFeedCycle } from '../../src/sync/feed/cycle.ts';
import { newFeedMemory } from '../../src/sync/feed/ports.ts';
import { windowAfterExpiry } from '../../src/sync/feed/window.ts';
import { FakeClock } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
interface Stored { id: string; at: number; boxes: string[]; seen: boolean; thread: string | null }

/** A mail service in memory. Its cursors are `list:<offset>:<change>` and `change:<n>`. */
class Service {
  readonly mails = new Map<string, Stored>();
  readonly changes: string[] = [];
  readonly calls: string[] = [];
  readonly faults = new Map<string, ErrorCode>();
  pageSize = 100;
  /** Listings carry the state, as Graph's do. */
  complete = false;
  /** Called before each request. */
  before: (call: string) => void = () => {};
  #ids = 0;
  readonly #clock: FakeClock;
  constructor(clock: FakeClock) { this.#clock = clock; }

  add(ago = 0, boxes = ['INBOX'], thread: string | null = null): string {
    const id = `m${++this.#ids}`;
    this.mails.set(id, { id, at: this.#clock.now().getTime() - ago, boxes, seen: false, thread });
    this.changes.push(id);
    return id;
  }
  move(id: string, boxes: string[]): void { this.mails.get(id)!.boxes = boxes; this.changes.push(id); }
  remove(id: string): void { this.mails.delete(id); this.changes.push(id); }
  count(kind: string): number { return this.calls.filter((call) => call.startsWith(kind)).length; }

  session(): FeedSession {
    const reach = (call: string) => {
      this.calls.push(call);
      this.before(call);
      const code = this.faults.get(call) ?? this.faults.get(call.split(' ')[0]!);
      if (code) throw new MailtrixError(code);
    };
    const state = (id: string) => {
      const stored = this.mails.get(id);
      return stored ? { threadId: stored.thread, receivedAt: new Date(stored.at), size: null, seen: stored.seen, flagged: false, mailboxIds: stored.boxes, inInbox: stored.boxes.includes('INBOX') } : null;
    };
    return {
      resolveMailbox: async (path) => { reach(`resolve ${path}`); return path; },
      begin: async (box, since) => { reach(`begin ${box}`); return { cursor: `list:${since.getTime()}:0:${this.changes.length}`, serverTime: this.#clock.now() }; },
      page: async (box, cursor) => {
        reach(`page ${cursor}`);
        const parts = cursor.split(':');
        if (parts[0] === 'change') {
          const from = Number(parts[1]);
          const named = this.changes.slice(from, from + this.pageSize);
          return { items: named.map((id): FeedItem => ({ id, state: null })), next: `change:${from + named.length}`, done: from + named.length >= this.changes.length };
        }
        const [, since, offset, change] = parts.map(Number) as [number, number, number, number];
        const all = [...this.mails.values()].filter((m) => m.boxes.includes(box) && m.at >= since).sort((a, b) => b.at - a.at);
        const done = offset + this.pageSize >= all.length;
        return {
          items: all.slice(offset, offset + this.pageSize).map(({ id }) => ({ id, state: this.complete ? state(id) : null })),
          next: done ? `change:${change}` : `list:${since}:${offset + this.pageSize}:${change}`, done,
        };
      },
      state: async (id) => { reach(`state ${id}`); return state(id); },
      source: async (id) => { reach(`source ${id}`); return this.mails.has(id) ? { bytes: Buffer.from(mail({ subject: id, text: id })), complete: true } : null; },
    };
  }
}

function setup(t: test.TestContext, { mailboxes = ['INBOX'], complete = false } = {}) {
  const db = openDatabase(prepareHome(join(tempDir(t), 'home')), 'readwrite');
  const parser = createContentParser();
  t.after(async () => { await parser.close(); db.close(); });
  const clock = new FakeClock();
  const service = new Service(clock);
  service.complete = complete;
  const account: OAuthAccountConfig = {
    id: 'a', generation: 'g', credentialRef: 'r', label: 'A', provider: 'gmail', address: 'user@example.test', clientId: 'c', tenant: null, remoteIdentity: null,
    pollSeconds: 120, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
  };
  db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('r', 'oauth', 'active', 0)");
  insertAccount(db, account, mailboxes, clock.now().getTime());
  const deps = {
    store: new FeedStorage(db, new Writer(db, () => {}), 'gmail'), now: () => clock.now(), checkpoint: async () => {}, newestFirst: !complete, refusesAccount: () => false,
    ...createMessageReader(parser, createStaticSecurityAnalyzer()),
  };
  let memory = newFeedMemory();
  const progress = { stored: 0, committed: false };
  const cycle = () => runFeedCycle(deps, () => service.session(), account, memory, Object.assign(progress, { stored: 0, committed: false }), { signal: new AbortController().signal });
  const rows = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row).join(' '));
  return {
    db, clock, service, cycle, progress, rows,
    restart: () => { memory = newFeedMemory(); },
    failed: () => [...memory.failed],
    visible: () => rows(`SELECT substr(m.content_key, 7) FROM messages m WHERE ${IS_VISIBLE} ORDER BY m.id`),
    states: () => rows('SELECT remote_id, state FROM remote_items ORDER BY epoch_id, uid'),
    origins: () => rows('SELECT substr(content_key, 7), origin FROM messages ORDER BY id'),
  };
}

test('a first listing takes old mail as backfill, later mail as live, and leaves out what is older than the window', async (t) => {
  for (const complete of [false, true]) {
    const f = setup(t, { complete });
    f.service.add(20 * DAY);
    f.service.add(3 * DAY);
    f.service.add(2 * DAY);
    assert.deepEqual(await f.cycle(), { stored: 2, more: false });
    assert.deepEqual(f.origins(), ['m2 backfill', 'm3 backfill']);
    f.clock.advance(HOUR);
    f.service.add();
    await f.cycle();
    assert.deepEqual(f.origins(), ['m2 backfill', 'm3 backfill', 'm4 live']);
    assert.deepEqual(f.rows('SELECT listing, is_first, round FROM mailbox_epochs'), ['done 0 1']);
  }
});

test('the newest 500 old messages are taken, live mail comes on top, and no state is read twice', async (t) => {
  for (const complete of [false, true]) {
    const f = setup(t, { complete });
    for (let i = 0; i < 510; i += 1) f.service.add(DAY + i * 60_000);
    f.service.before = (call) => { if (call.startsWith('begin')) { f.service.before = () => {}; f.service.add(-1000); f.service.add(-2000); } };
    while ((await f.cycle()).more);
    assert.deepEqual(f.rows('SELECT origin, count(*) FROM messages GROUP BY origin'), ['backfill 500', 'live 2']);
    assert.deepEqual(f.rows("SELECT count(*) FROM remote_items WHERE state = 'skipped'"), ['10']);
    assert.deepEqual(f.rows("SELECT remote_id FROM remote_items WHERE state = 'skipped' ORDER BY uid LIMIT 1"), ['m501']);
    assert.equal(f.service.count('state') <= (complete ? 2 : 504), true);
  }
});

test('a move between mailboxes never hides the message, in either order', async (t) => {
  for (const [from, to] of [['A', 'B'], ['B', 'A']] as const) {
    const f = setup(t, { mailboxes: ['A', 'B'] });
    const id = f.service.add(HOUR, [from]);
    await f.cycle();
    f.service.move(id, [to]);
    f.service.faults.set(`state ${id}`, 'network_error');
    await assert.rejects(f.cycle(), { code: 'network_error' });
    assert.deepEqual(f.visible(), [id]);
    f.service.faults.clear();
    await f.cycle();
    assert.deepEqual(f.visible(), [id]);
    assert.equal(f.service.count('source'), 1);
    assert.deepEqual(f.states().sort(), [`${id} absent`, `${id} stored`]);
    f.service.remove(id);
    await f.cycle();
    assert.deepEqual(f.visible(), []);
  }
});

test('an expired cursor starts a new listing that hides nothing, loads nothing twice and finds what is gone', async (t) => {
  const f = setup(t);
  const [kept, gone] = [f.service.add(2 * DAY), f.service.add(DAY)];
  await f.cycle();
  f.clock.advance(3 * DAY);
  f.service.remove(gone!);
  const missed = f.service.add(2.5 * DAY);
  const older = f.service.add(4.5 * DAY);
  f.service.before = (call) => { if (call.startsWith('page change')) { f.service.before = () => {}; throw new MailtrixError('cursor_expired'); } };
  await f.cycle();
  assert.deepEqual(f.visible(), [kept, older, missed]);
  // Live is what arrived up to 24 hours before the last success.
  assert.deepEqual(f.origins().slice(2), [`${older} backfill`, `${missed} live`]);
  assert.equal(f.service.count(`source ${kept}`), 1);
  assert.deepEqual(f.rows('SELECT listing, round FROM mailbox_epochs'), ['done 2']);

  f.service.before = (call) => { if (call.startsWith('page')) throw new MailtrixError('cursor_expired'); };
  await assert.rejects(f.cycle(), { code: 'protocol_error' });
});

test('a feed that goes in a circle counts as expired', async (t) => {
  const f = setup(t);
  f.service.add(HOUR);
  await f.cycle();
  const session = f.service.session.bind(f.service);
  let circles = 0;
  f.service.session = () => ({
    ...session(),
    page: async (box, cursor) => (cursor.startsWith('list') ? session().page(box, cursor) : { items: [], next: cursor === 'change:1' ? 'change:x' : 'change:1', done: (circles += 1) > 100 }),
  });
  await assert.rejects(f.cycle(), { code: 'protocol_error' });
  assert.equal(circles, 4);
});

test('a failure counts only while the same request works for another message', async (t) => {
  const f = setup(t);
  const good = f.service.add(2 * HOUR);
  await f.cycle();
  f.clock.advance(HOUR);
  const bad = f.service.add();
  const failures = () => f.rows(`SELECT failures FROM remote_items WHERE remote_id = '${bad}'`);
  f.service.faults.set('source', 'network_error');
  await assert.rejects(f.cycle(), { code: 'network_error' });
  assert.deepEqual(failures(), ['0']);

  f.service.faults.clear();
  f.service.faults.set(`source ${bad}`, 'timeout');
  await f.cycle();
  await f.cycle();
  assert.deepEqual(failures(), ['2']);
  const next = f.service.add();
  f.service.calls.length = 0;
  await f.cycle();
  assert.deepEqual(f.service.calls.filter((call) => call.startsWith('source')), [`source ${next}`, `source ${bad}`]);
  assert.deepEqual(f.rows('SELECT substr(content_key, 7), parse_status FROM messages ORDER BY id'), [`${good} ok`, `${next} ok`, `${bad} failed`]);
  assert.equal(f.visible().includes(bad), true);
  await f.cycle();
  assert.equal(f.service.count(`source ${bad}`), 1);
});

test('a message is tried once in a cycle, so three cycles in a row give it up', async (t) => {
  for (const kind of ['state', 'source']) {
    const f = setup(t);
    f.service.add(2 * HOUR);
    await f.cycle();
    const bad = f.service.add();
    f.service.faults.set(`${kind} ${bad}`, 'timeout');
    for (const failures of [1, 2]) {
      f.service.calls.length = 0;
      await f.cycle();
      assert.equal(f.service.count(`${kind} ${bad}`), 1, kind);
      assert.deepEqual(f.rows(`SELECT failures FROM remote_items WHERE remote_id = '${bad}'`), [String(failures)]);
    }
    await f.cycle();
    assert.equal(f.visible().includes(bad), true);
  }
});

test('login problems and limits end the cycle and never count, and what was loaded is kept', async (t) => {
  const f = setup(t);
  const [first, second] = [f.service.add(2 * HOUR), f.service.add(HOUR)];
  f.service.faults.set(`source ${second}`, 'rate_limited');
  await assert.rejects(f.cycle(), { code: 'rate_limited' });
  assert.equal(f.progress.committed, true);
  assert.deepEqual(f.visible(), [first]);
  assert.deepEqual(f.states(), [`${second} pending`, `${first} stored`]);
  assert.deepEqual(f.rows('SELECT max(failures) FROM remote_items'), ['0']);
});

const asksToWait = (code: ErrorCode = 'network_error') => new MailtrixError(code, code, { retryAfterMs: HOUR });

test('a request to wait ends the cycle at once, whichever request it answers', async (t) => {
  for (const kind of ['state', 'source']) {
    const f = setup(t);
    const stored = f.service.add(2 * HOUR);
    await f.cycle();
    const [first, second] = [f.service.add(HOUR), f.service.add()];
    f.service.before = (call) => { if (call === `${kind} ${first}`) throw asksToWait('timeout'); };
    f.service.calls.length = 0;
    await assert.rejects(f.cycle(), { code: 'timeout', retryAfterMs: HOUR });
    assert.equal(f.service.calls.at(-1), `${kind} ${first}`);
    assert.deepEqual(f.failed(), [first]);
    // It always gets this answer, and the others are loaded all the same.
    await assert.rejects(f.cycle(), { code: 'timeout' });
    assert.deepEqual(f.visible(), [stored, second], kind);
    assert.deepEqual(f.rows('SELECT max(failures) FROM remote_items'), ['0']);
    f.service.before = () => {};
    await f.cycle();
    assert.deepEqual(f.visible(), [stored, second, first]);

    // Five failures in a row lead to a trial request for the stored message, which is not to blame for the answer.
    const more = Array.from({ length: 6 }, () => f.service.add());
    f.service.before = (call) => {
      if (!call.startsWith(kind)) return;
      throw more.some((id) => call.endsWith(` ${id}`)) ? new MailtrixError('network_error') : asksToWait();
    };
    f.service.calls.length = 0;
    await assert.rejects(f.cycle(), { code: 'network_error', retryAfterMs: HOUR });
    assert.equal(f.service.count(kind), 6);
    assert.deepEqual(f.failed(), more.slice(0, 5));
    assert.deepEqual(f.rows('SELECT max(failures) FROM remote_items'), ['0']);
  }
});

test('a message that always gets a request to wait does not hold up others that failed', async (t) => {
  for (const kind of ['state', 'source']) {
    const f = setup(t);
    f.service.add(3 * HOUR);
    await f.cycle();
    const [first, second] = [f.service.add(2 * HOUR), f.service.add(HOUR)];
    const waiting = new Set([first, second]);
    f.service.before = (call) => { const [name, id] = call.split(' '); if (name === kind && waiting.has(id!)) throw asksToWait(); };
    for (let i = 0; i < 2; i += 1) await assert.rejects(f.cycle(), { retryAfterMs: HOUR });
    waiting.delete(second);
    // One that `first` ends, one that reads the state of `second`, and one that loads it.
    for (let i = 0; i < 3; i += 1) await assert.rejects(f.cycle(), { retryAfterMs: HOUR });
    assert.equal(f.visible().includes(second), true, kind);
  }
});

test('a state that always gets a request to wait does not hold up a download that failed', async (t) => {
  const f = setup(t);
  f.service.add(3 * HOUR);
  await f.cycle();
  const download = f.service.add();
  f.service.faults.set(`source ${download}`, 'timeout');
  await f.cycle();
  f.service.faults.clear();
  const state = f.service.add();
  f.service.before = (call) => { if (call === `state ${state}`) throw asksToWait(); };
  for (let i = 0; i < 2; i += 1) await assert.rejects(f.cycle(), { retryAfterMs: HOUR });
  assert.equal(f.visible().includes(download), true);
});

test('a request to wait during a listing ends the cycle before the next mailbox', async (t) => {
  const f = setup(t, { mailboxes: ['A', 'B'] });
  f.service.before = (call) => { if (call === 'resolve A') throw asksToWait('protocol_error'); };
  await assert.rejects(f.cycle(), { code: 'protocol_error', retryAfterMs: HOUR });
  assert.deepEqual(f.service.calls, ['resolve A']);
  assert.deepEqual(f.rows('SELECT error_code FROM mailboxes WHERE error_code IS NOT NULL'), []);
});

test('a missing mailbox marks only itself, and another remote id replaces the epoch', async (t) => {
  const f = setup(t, { mailboxes: ['A', 'B'] });
  f.service.add(HOUR, ['A']);
  f.service.add(HOUR, ['B']);
  f.service.faults.set('resolve B', 'mailbox_missing');
  await f.cycle();
  assert.deepEqual(f.visible(), ['m1']);
  assert.deepEqual(f.rows("SELECT path, coalesce(error_code, '-'), last_success_at IS NULL FROM mailboxes ORDER BY path"), ['A - 0', 'B mailbox_missing 1']);
  f.service.faults.clear();
  await f.cycle();
  assert.deepEqual(f.visible(), ['m1', 'm2']);

  const session = f.service.session.bind(f.service);
  f.service.session = () => ({ ...session(), resolveMailbox: async (path) => (path === 'A' ? 'B' : path) });
  await f.cycle();
  assert.deepEqual(f.visible(), ['m2']);
});

test('only the thread of the provider decides', async (t) => {
  const f = setup(t);
  f.service.add(3 * HOUR, ['INBOX'], 't1');
  f.service.add(2 * HOUR, ['INBOX'], 't1');
  f.service.add(HOUR, ['INBOX'], null);
  await f.cycle();
  assert.deepEqual(f.rows('SELECT dense_rank() OVER (ORDER BY thread_id) FROM messages ORDER BY id'), ['1', '1', '2']);
});

test('the window after an expired cursor', () => {
  const epoch = { id: 1, mailboxId: 1, remoteMailboxId: 'x', cursor: '', since: 5, liveAfter: 7, first: false, round: 1, listing: 'done' as const };
  const now = 100 * DAY;
  assert.deepEqual(windowAfterExpiry(epoch, null, 1, now), { since: 5, liveAfter: 7 });
  assert.deepEqual(windowAfterExpiry(epoch, 99 * DAY, null, now), { since: 86 * DAY, liveAfter: 98 * DAY });
  assert.deepEqual(windowAfterExpiry(epoch, 99 * DAY, 60 * DAY, now), { since: 60 * DAY, liveAfter: 98 * DAY });
  assert.deepEqual(windowAfterExpiry(epoch, 40 * DAY, 60 * DAY, now), { since: 39 * DAY, liveAfter: 39 * DAY });
});
