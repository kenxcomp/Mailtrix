import assert from 'node:assert/strict';
import test from 'node:test';
import { IMAP_COMMAND_ALLOWLIST } from '../../src/domain/contracts/enums.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { eventually } from '../support/system.ts';
import { mail } from '../support/mail.ts';
import { bounded, completed, cycle, force, login, mailboxServer, mockModel, rig, slowToParse, sourceFetch, subjects, visible } from './harness.ts';

test('SYNC-01 bounded first sync resumes with fixed bounds and handles an empty range', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  r.server.inbox.append(mail({ subject: 'too old' }), {
    internalDate: new Date(+r.clock.now() - (LIMITS.backfillDays + 2) * 86_400_000),
  });
  for (let i = 0; i <= LIMITS.backfillMaxMessages; i++) r.append('historical ' + i);
  r.server.inbox.uidNext += 3;
  const crash = new Error('simulated batch crash');
  let first = true;
  const interrupted = await r.engine({ checkpoint(name) {
    if (name === 'sync.after_commit' && first) {
      first = false;
      r.append('arrival during initial sync');
      throw crash;
    }
  } });
  await assert.rejects(interrupted.runOnce(force), (error) => error === crash);
  await interrupted.stop();
  const engine = await r.engine();
  await cycle(engine);
  assert.equal(r.rows("SELECT id FROM messages WHERE origin='backfill'").length, LIMITS.backfillMaxMessages);
  assert.ok(!subjects(r).includes('historical 0'));
  assert.ok(!subjects(r).includes('too old'));
  assert.deepEqual(r.rows("SELECT subject FROM messages WHERE origin='live'"), [{ subject: 'arrival during initial sync' }]);
  assert.equal(model.requests.length, 1);
  assert.equal(r.notifier.delivered.length, 1);
  assert.deepEqual(r.rows('SELECT state, last_uid FROM mailbox_epochs'), [{ state: 'active', last_uid: r.server.inbox.uidNext - 1 }]);
});

test('SYNC-02 incremental polling ignores the last UID returned from a reversed range', bounded, async (t) => {
  const r = await rig(t, { pollSeconds: 300 });
  const engine = await r.engine();
  await cycle(engine);
  assert.equal(r.rows("SELECT id FROM mailbox_epochs WHERE state='active'").length, 1);
  r.append('first');
  await r.clock.advance(299_000);
  await engine.runOnce();
  assert.deepEqual(subjects(r), []);
  await r.clock.advance(1_000);
  await engine.runOnce();
  assert.deepEqual(subjects(r), ['first']);
  const fetched = r.server.commands.filter(sourceFetch).length;
  assert.ok(fetched > 0);
  await cycle(engine);
  assert.equal(r.server.commands.filter(sourceFetch).length, fetched);
  r.append('second');
  await cycle(engine);
  assert.deepEqual(subjects(r), ['first', 'second']);
  assert.equal(r.server.commands.filter(sourceFetch).length, fetched + 1);
});

for (const fault of ['disconnect', 'omitted source', 'limited search'] as const) {
  test('SYNC-03 recovers from ' + fault, bounded, async (t) => {
    const r = await rig(t);
    const engine = await r.engine();
    await cycle(engine);
    r.append('A');
    const b = r.append('B');
    r.append('C');
    let injected = false;
    r.server.fault = (cmd) => {
      if (injected) return;
      if (fault === 'limited search' && cmd.name === 'UID SEARCH') {
        injected = true;
        return { kind: 'omit', uids: [b.uid], code: 'LIMIT' };
      }
      if (sourceFetch(cmd) && cmd.args.startsWith(b.uid + ' ')) {
        injected = true;
        return fault === 'disconnect' ? { kind: 'cut', bytes: 20 } : { kind: 'omit', uids: [b.uid] };
      }
    };
    await engine.runOnce(force);
    assert.ok(injected);
    await cycle(engine);
    assert.deepEqual(subjects(r), ['A', 'B', 'C']);
    assert.equal(r.rows('SELECT uid FROM message_locations').length, 3);
  });
}

for (const resetAgain of [false, true]) {
  test('SYNC-04 rebuild keeps old mail visible through interruption ' + (resetAgain ? 'and another UIDVALIDITY change' : 'and resumes the same epoch'), bounded, async (t) => {
    const r = await rig(t);
    const crash = new Error('rebuild interruption');
    let interrupt = false;
    const engine = await r.engine({ checkpoint(name) {
      if (interrupt && name === 'sync.before_commit') {
        assert.deepEqual(visible(r), ['known']);
        throw crash;
      }
    } });
    await cycle(engine);
    r.append('known');
    await cycle(engine);
    r.server.inbox.resetUids(2000);
    r.append('new while rebuilding');
    interrupt = true;
    await assert.rejects(engine.runOnce(force), (error) => error === crash);
    await engine.stop();
    assert.deepEqual(visible(r), ['known']);
    if (resetAgain) r.server.inbox.resetUids(3000);
    await cycle(await r.engine());
    assert.deepEqual(visible(r), ['known', 'new while rebuilding']);
    assert.deepEqual(r.rows('SELECT uid_validity, state FROM mailbox_epochs'), [{ uid_validity: resetAgain ? '3000' : '2000', state: 'active' }]);
    assert.equal(r.notifier.delivered.length, 2);
  });
}

test('SYNC-05 moves retain identity and flags, and tombstones are reversible', bounded, async (t) => {
  const r = await rig(t, { mailboxes: ['INBOX', 'Archive'] });
  const archive = r.server.mailbox('Archive');
  r.server.inbox.append(mail({ subject: 'outside window' }), { internalDate: new Date(+r.clock.now() - 25 * 86_400_000) });
  const engine = await r.engine();
  await cycle(engine);
  const original = r.append('tracked');
  await cycle(engine);
  const prior = r.rows("SELECT id FROM messages WHERE subject='tracked'");
  const moved = r.server.inbox.moveTo(original.uid, archive);
  moved.flags.add('\\Seen');
  moved.flags.add('\\Flagged');
  await cycle(engine);
  assert.deepEqual(subjects(r), ['tracked']);
  assert.deepEqual(r.rows("SELECT id FROM messages WHERE subject='tracked'"), prior);
  assert.deepEqual(r.rows('SELECT seen, flagged FROM message_locations WHERE removed_at IS NULL'), [{ seen: 1, flagged: 1 }]);
  archive.remove(moved.uid);
  await cycle(engine);
  assert.deepEqual(visible(r), []);
  archive.messages.push(moved);
  await cycle(engine);
  assert.deepEqual(visible(r), ['tracked']);
  assert.equal(r.notifier.delivered.length, 1);
});

test('SYNC-06 failed search preserves mail, while complete search survives a metadata failure', bounded, async (t) => {
  const r = await rig(t);
  const missing = r.append('A');
  const staying = r.append('B');
  const engine = await r.engine();
  await cycle(engine);
  r.server.inbox.remove(missing.uid);
  for (const tagged of ['NO refused', 'BAD broken', 'OK [LIMIT] limited']) {
    r.server.fault = (c) => c.name === 'UID SEARCH' && !c.args.includes('*')
      ? { kind: 'reply', tagged, untagged: ['SEARCH ' + staying.uid] } : undefined;
    await engine.runOnce(force);
    assert.deepEqual(visible(r), ['A', 'B']);
  }
  r.server.fault = (c) => c.name === 'UID FETCH' && !sourceFetch(c) ? { kind: 'reply', tagged: 'NO metadata unavailable' } : undefined;
  await engine.runOnce(force);
  assert.deepEqual(visible(r), ['B']);
  r.server.inbox.messages.unshift(missing);
  r.server.fault = (c) => c.name === 'UID FETCH' && !sourceFetch(c) ? { kind: 'omit', uids: [missing.uid] } : undefined;
  await cycle(engine);
  assert.deepEqual(visible(r), ['A', 'B']);
});

test('SYNC-07 a healthy account delivers while five other sessions are held on the wire', bounded, async (t) => {
  const r = await rig(t);
  const { server: blocked, cert } = await mailboxServer(t);
  const model = await mockModel(t, r);
  for (let i = 0; i < 6; i++) {
    await r.services.accounts.add({
      ...r.account, id: 'blocked-' + i, port: blocked.port, trustedCertPem: cert.cert, llmProfileId: 'model',
    }, r.password);
  }
  const release = Promise.withResolvers<void>();
  const held = new Set<number>();
  blocked.fault = (c) => {
    if (c.name !== 'EXAMINE') return;
    if (held.size >= 5) return { kind: 'drop' };
    held.add(c.connection);
    return { kind: 'wait', until: release.promise };
  };
  const runner = await r.engine({ timings: { socketIdleTimeoutMs: 15_000 } });
  await runner.start();
  try {
    await eventually(() => held.size === 5 && r.rows("SELECT id FROM mailbox_epochs WHERE state='active'").length === 1);
    r.append('healthy delivery');
    await r.clock.advance(120_000);
    await eventually(() => r.notifier.delivered.some((n) => n.kind === 'message'));
    assert.deepEqual(r.rows("SELECT account_id FROM messages WHERE subject='healthy delivery' AND origin='live'"), [{ account_id: 'primary' }]);
    assert.equal(model.requests.length, 1);
    assert.ok(blocked.openConnections >= 5);
  } finally {
    release.resolve();
  }
});

test('SYNC-07 a hanging parser and a hanging model of other accounts do not delay a healthy account', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  const answered = model.reply;
  model.reply = (request) => (request.body.includes('stuck model') ? 'hang' : answered(request));
  const others: Record<string, Awaited<ReturnType<typeof mailboxServer>>> = { parser: await mailboxServer(t), model: await mailboxServer(t) };
  for (const [id, { server, cert }] of Object.entries(others)) {
    await r.services.accounts.add({ ...r.account, id, port: server.port, trustedCertPem: cert.cert, llmProfileId: 'model' }, r.password);
  }
  const engine = await r.engine({ timings: { parseTimeoutMs: 250 } });
  await engine.start();
  await eventually(() => r.rows("SELECT id FROM mailbox_epochs WHERE state='active'").length === 3);
  const slowMails = 10;
  for (let i = 0; i < slowMails; i++) others.parser!.server.inbox.append(slowToParse('slow ' + i), { internalDate: r.clock.now() });
  others.model!.server.inbox.append(mail({ subject: 'stuck model' }), { internalDate: r.clock.now() });
  r.append('healthy');
  await r.clock.advance(120_000);
  await eventually(() => r.notifier.delivered.some((n) => n.kind === 'message'));
  const stored = () => r.rows("SELECT parse_status FROM messages WHERE account_id='parser'");
  assert.ok(stored().length < slowMails, 'the parser account must still be busy for this test to prove anything');
  assert.deepEqual(completed(r).map((x) => [x.subject, x.engine]).filter(([subject]) => !String(subject).startsWith('slow')), [['healthy', 'llm']]);
  await eventually(() => model.requests.some((request) => request.body.includes('stuck model')));
  await eventually(() => stored().length === slowMails, 20_000, 'the slow account to finish');
  assert.ok(stored().every((row) => row.parse_status === 'failed'));
});

test('SYNC-08 auth rejection stops retries, but a new generation and temporary rejection retry', bounded, async (t) => {
  const r = await rig(t);
  const engine = await r.engine();
  r.server.password = 'changed password';
  await engine.runOnce(force);
  const attempts = () => r.server.commands.filter((c) => login.test(c.name)).length;
  const rejected = attempts();
  assert.ok(rejected > 0);
  await r.clock.advance(300_000);
  await engine.runOnce(force);
  assert.equal(attempts(), rejected);
  assert.equal(r.notifier.delivered.filter((n) => n.kind === 'system').length, 1);
  await r.services.accounts.setPassword('primary', r.password);
  await engine.runOnce(force);
  assert.equal(r.notifier.delivered.filter((n) => n.kind === 'system').length, 2);
  r.server.password = r.password.reveal();
  r.services.accounts.resume('primary');
  let temporary = true;
  r.server.fault = (c) => temporary && login.test(c.name)
    ? { kind: 'reply', tagged: 'NO [UNAVAILABLE] try again' } : undefined;
  await engine.runOnce(force);
  assert.equal(r.rows('SELECT state FROM account_status')[0]?.state, 'backoff');
  temporary = false;
  await cycle(engine);
  assert.equal(r.rows('SELECT state FROM account_status')[0]?.state, 'ok');
});

test('SYNC-09 reused Message-ID cannot share identity or suppress the second delivery', bounded, async (t) => {
  const r = await rig(t);
  const engine = await r.engine();
  await cycle(engine);
  r.append('first payload', { messageId: '<same@example.test>' });
  await cycle(engine);
  r.append('second payload', { messageId: '<same@example.test>' });
  await cycle(engine);
  assert.deepEqual(subjects(r), ['first payload', 'second payload']);
  assert.equal(new Set(r.rows('SELECT thread_id FROM messages').map((x) => x.thread_id)).size, 2);
  assert.equal(r.notifier.delivered.length, 2);
});

test('SYNC-10 real account test, sync and teardown use only read-only commands', bounded, async (t) => {
  const r = await rig(t, { mailboxes: ['INBOX', 'Archive'] });
  r.server.mailbox('Archive').append(mail({ subject: 'archived' }), { internalDate: r.clock.now() });
  await r.services.accounts.test('primary');
  const engine = await r.engine();
  await cycle(engine);
  assert.deepEqual(subjects(r), ['archived']);
  r.server.fault = (c) => c.name === 'UID SEARCH' ? { kind: 'drop' } : undefined;
  await engine.runOnce(force);
  await engine.stop();
  assert.ok(r.server.commands.some(sourceFetch));
  for (const cmd of r.server.commands) {
    assert.ok((IMAP_COMMAND_ALLOWLIST as readonly string[]).includes(cmd.name), cmd.name);
    if (cmd.name === 'UID FETCH') assert.doesNotMatch(cmd.args, /\b(?:BODY(?!\.PEEK)|ENVELOPE|BODYSTRUCTURE|RFC822(?!\.SIZE))\b/i);
  }
});

test('SYNC-11 a poison UID becomes a placeholder after repeated isolated failures', bounded, async (t) => {
  const r = await rig(t);
  const engine = await r.engine();
  await cycle(engine);
  const poison = r.append('poison');
  r.append('survivor');
  r.server.fault = (c) => sourceFetch(c) && c.args.startsWith(poison.uid + ' ') ? { kind: 'drop' } : undefined;
  for (let i = 0; i < LIMITS.uidFailureLimit + 3; i++) await engine.runOnce(force);
  assert.deepEqual(r.rows('SELECT parse_status FROM messages JOIN message_locations ON messages.id=message_id ORDER BY uid'), [
    { parse_status: 'failed' }, { parse_status: 'ok' },
  ]);
  assert.ok(subjects(r).includes('survivor'));
});

for (const replace of [false, true]) {
  test('SYNC-12 discards paused work after ' + (replace ? 're-adding' : 'changing the password'), bounded, async (t) => {
    const r = await rig(t);
    r.append('old generation');
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const engine = await r.engine({ checkpoint(name) {
      if (name === 'sync.before_commit') {
        reached.resolve();
        return release.promise;
      }
    } });
    const run = engine.runOnce(force);
    try {
      await Promise.race([reached.promise, run.then(() => assert.fail('no batch checkpoint'))]);
      if (replace) {
        await r.services.accounts.remove('primary');
        await r.services.accounts.add(r.account, r.password);
      } else await r.services.accounts.setPassword('primary', r.password);
      r.server.inbox.messages.length = 0;
    } finally { release.resolve(); await run; }
    assert.deepEqual(subjects(r), []);
    assert.equal(r.rows('SELECT * FROM message_locations').length, 0);
    assert.equal(r.rows('SELECT last_success_at FROM account_status WHERE last_success_at IS NOT NULL').length, 0);
  });
}

test('SYNC-13 wall-clock wake bypasses a pending poll and drops a stale session', bounded, async (t) => {
  const r = await rig(t, { pollSeconds: 300 });
  const engine = await r.engine();
  await engine.start();
  await eventually(() => r.rows('SELECT last_success_at FROM account_status WHERE last_success_at IS NOT NULL').length);
  const connections = r.server.connections;
  r.append('during sleep');
  await r.clock.jump(180_000);
  await eventually(() => subjects(r).includes('during sleep'));
  assert.ok(r.server.connections > connections);
});

test('SYNC-13 a session that never answers again is destroyed on wake', bounded, async (t) => {
  const r = await rig(t);
  r.append('behind a dead session');
  let held = 0;
  r.server.fault = (c) => {
    if (c.name !== 'EXAMINE' || held !== 0) return;
    held = c.connection;
    return { kind: 'hang' };
  };
  const engine = await r.engine();
  await engine.start();
  await eventually(() => held);
  assert.equal(r.server.openConnections, 1);
  await r.clock.jump(180_000);
  await eventually(() => subjects(r).includes('behind a dead session'));
  await eventually(() => r.server.openConnections === 0, 5000, 'the dead session to be closed');
});

test('SYNC-14 a missing mailbox does not block healthy ingest or reconciliation', bounded, async (t) => {
  const r = await rig(t, { mailboxes: ['Missing', 'INBOX'] });
  const first = r.append('old');
  const engine = await r.engine();
  await engine.runOnce(force);
  assert.deepEqual(visible(r), ['old']);
  r.server.inbox.remove(first.uid);
  r.append('new');
  await engine.runOnce(force);
  assert.deepEqual(visible(r), ['new']);
  assert.deepEqual(r.rows("SELECT error_code FROM mailboxes WHERE path='Missing'"), [{ error_code: 'mailbox_missing' }]);
});

test('SYNC-09 oversized identical prefixes distinguish size and dates but survive a move', bounded, async (t) => {
  const r = await rig(t, { mailboxes: ['INBOX', 'Archive'] });
  const archive = r.server.mailbox('Archive');
  const engine = await r.engine();
  await cycle(engine);
  const head = Buffer.from('Subject: oversized identity\r\nContent-Type: text/plain\r\n\r\n');
  const prefix = Buffer.concat([head, Buffer.alloc(LIMITS.sourceMaxBytes - head.length, 65)]);
  const first = r.server.inbox.append(Buffer.concat([prefix, Buffer.from('x')]), { internalDate: r.clock.now() });
  r.server.inbox.append(Buffer.concat([prefix, Buffer.from('xx')]), { internalDate: r.clock.now() });
  r.server.inbox.append(first.source, { internalDate: new Date(+r.clock.now() - 60_000) });
  await cycle(engine);
  const ids = r.rows('SELECT id FROM messages ORDER BY id');
  assert.equal(ids.length, 3);
  const original = r.rows('SELECT message_id FROM message_locations WHERE uid=?', first.uid)[0]?.message_id;
  archive.uidNext = 20;
  const moved = r.server.inbox.moveTo(first.uid, archive);
  await cycle(engine);
  assert.deepEqual(r.rows('SELECT id FROM messages ORDER BY id'), ids);
  assert.deepEqual(r.rows('SELECT message_id FROM message_locations WHERE uid=? AND removed_at IS NULL', moved.uid), [{ message_id: original }]);
});

test('SYNC-11 shutdown interruptions do not count as poison source failures', bounded, async (t) => {
  const r = await rig(t);
  const healthy = r.append('interrupted healthy UID');
  for (let i = 0; i < LIMITS.uidFailureLimit; i++) {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    r.server.fault = (c) => {
      if (!sourceFetch(c)) return;
      reached.resolve();
      return { kind: 'wait', until: release.promise };
    };
    const engine = await r.engine({ timings: { shutdownMs: 150 } });
    const run = engine.runOnce(force);
    try {
      await Promise.race([reached.promise, run.then(() => assert.fail('source fetch did not start'))]);
      await engine.stop();
    } finally {
      release.resolve();
      await run.catch(() => {});
    }
  }
  r.server.fault = () => undefined;
  await cycle(await r.engine());
  assert.deepEqual(r.rows('SELECT subject, parse_status FROM messages JOIN message_locations ON messages.id=message_id WHERE uid=?', healthy.uid),
    [{ subject: 'interrupted healthy UID', parse_status: 'ok' }]);
});

test('SYNC-07 per-account failure backoff grows and resets after a successful poll', bounded, async (t) => {
  const r = await rig(t);
  r.server.fault = (c) => c.name === 'EXAMINE' ? { kind: 'drop' } : undefined;
  const engine = await r.engine();
  const offsets: number[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    await engine.runOnce(force);
    const status = r.rows('SELECT state, next_attempt_at FROM account_status')[0];
    assert.equal(status?.state, 'backoff');
    offsets.push(Number(status?.next_attempt_at) - +r.clock.now());
    await r.clock.advance(offsets.at(-1)!);
  }
  assert.ok(offsets[0]! > 0 && offsets[0]! <= LIMITS.backoffBaseMs);
  assert.ok(offsets[2]! > offsets[1]! && offsets[1]! > offsets[0]!);
  r.server.fault = () => undefined;
  await cycle(engine);
  const status = r.rows('SELECT state, failures FROM account_status')[0];
  assert.deepEqual(status, { state: 'ok', failures: 0 });
  r.server.fault = (c) => c.name === 'EXAMINE' ? { kind: 'drop' } : undefined;
  await engine.runOnce(force);
  assert.equal(Number(r.rows('SELECT next_attempt_at FROM account_status')[0]?.next_attempt_at) - +r.clock.now(), offsets[0]);
});

test('SYNC-13 wake clears active network backoff before its deadline', bounded, async (t) => {
  const r = await rig(t);
  r.server.fault = (c) => c.name === 'EXAMINE' ? { kind: 'drop' } : undefined;
  const engine = await r.engine();
  await engine.start();
  for (let count = 1; count <= 6; count++) {
    const retry = await eventually(() => {
      const status = r.rows('SELECT failures, next_attempt_at FROM account_status')[0];
      return status?.failures === count ? Number(status.next_attempt_at) : undefined;
    });
    if (count < 6) await r.clock.advance(retry - +r.clock.now());
    else assert.ok(retry - +r.clock.now() > 180_000);
  }
  r.server.fault = () => undefined;
  r.append('wake after failure');
  await r.clock.jump(180_000);
  await eventually(() => subjects(r).includes('wake after failure'));
  assert.equal(r.rows('SELECT state FROM account_status')[0]?.state, 'ok');
});

test('SYNC-01 empty first backfill activates and its next delivery is live', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  r.server.inbox.uidNext = 8;
  const engine = await r.engine();
  await cycle(engine);
  assert.deepEqual(r.rows('SELECT state, last_uid FROM mailbox_epochs'), [{ state: 'active', last_uid: 7 }]);
  assert.deepEqual(subjects(r), []);
  assert.equal(model.requests.length, 0);
  assert.equal(r.notifier.delivered.length, 0);
  r.append('first live message');
  await cycle(engine);
  assert.deepEqual(r.rows('SELECT origin FROM messages'), [{ origin: 'live' }]);
  assert.equal(model.requests.length, 1);
  assert.equal(r.notifier.delivered.length, 1);
});
