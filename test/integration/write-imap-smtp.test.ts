import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import test from 'node:test';
import type { SmtpFault } from '../support/fake-smtp.ts';
import { bounded, outgoing, writeRig } from './write-harness.ts';

test('WIMAP-01 keyword and targeted move/erase with and without MOVE or UIDPLUS', bounded, async (t) => {
  for (const extensions of [['MOVE', 'UIDPLUS'], ['UIDPLUS'], []] as ('MOVE' | 'UIDPLUS')[][]) {
    await t.test(extensions.join(',') || 'neither extension', bounded, async (sub) => {
      const r = await writeRig(sub, { imap: { extensions: [...extensions, 'SPECIAL-USE'] } });
      await r.configureSmtp(await r.smtp());
      await r.policy('gated_send');
      const marked = await r.receive({ subject: 'Other client marked this' });
      const sources = [];
      for (const action of ['label', 'archive', 'quarantine', 'trash', 'erase'] as const) {
        sources.push({ action, ...(await r.receive({ subject: action })) });
      }
      marked.remote.flags.add('\\Deleted');
      for (const { action, id, remote } of sources) {
        const requests = r.services.mail;
        const receipt = action === 'label' ? requests.label(id, 'Later')
          : action === 'archive' ? requests.archive(id)
          : action === 'quarantine' ? requests.quarantine(id)
          : requests.delete(id, { permanent: action === 'erase' });
        const result = await r.approve(receipt.approvalId);
        assert.equal(result.outcome, action === 'label' || extensions.length > 0 ? 'done' : 'failed:unsupported');
        if (action === 'label') assert.ok(remote.flags.has('Later'));
      }
      assert.ok(r.server.inbox.messages.includes(marked.remote));
      const names = r.changes().map(({ name }) => name);
      assert.equal(names.includes('UID MOVE'), extensions.includes('MOVE'));
      assert.equal(names.includes('UID COPY'), extensions.length === 1);
      assert.ok(!names.includes('EXPUNGE') && !names.includes('CLOSE'));
      for (const folder of ['archive', 'junk', 'trash'] as const) assert.equal(r.server.mailbox(r.folders[folder]).messages.length, extensions.length ? 1 : 0);
    });
  }
});

test('WIMAP-02 requested destination stays fixed, gone targets and unsupported keywords cause no mutation', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const source = await r.receive({ subject: 'Fixed destination' });
  const old = r.services.mail.archive(source.id);
  r.server.mailbox('Alternate archive');
  await r.services.accounts.setFolder(r.account.id, 'archive', 'Alternate archive');
  assert.equal((await r.approve(old.approvalId)).outcome, 'done');
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
  assert.equal(r.server.mailbox('Alternate archive').messages.length, 0);
  const gone = await r.receive({ subject: 'Gone source' });
  const request = r.services.mail.label(gone.id, 'Later');
  r.server.inbox.messages.splice(r.server.inbox.messages.indexOf(gone.remote), 1);
  const previous = r.changes().length;
  assert.equal((await r.approve(request.approvalId)).outcome, 'gone');
  const noKeyword = await r.receive({ subject: 'No keywords' });
  r.server.inbox.keywords = false;
  assert.equal((await r.approve(r.services.mail.label(noKeyword.id, 'Later').approvalId)).outcome, 'failed:unsupported');
  assert.equal(r.changes().length, previous);
});

test('WIMAP-02 loss after COPY is unclear even with an untagged NO, and leaves one copy', bounded, async (t) => {
  const r = await writeRig(t, { imap: { extensions: ['UIDPLUS', 'SPECIAL-USE'] } });
  const message = await r.receive();
  await r.policy('triage_actions');
  r.server.fault = ({ name }) => name === 'UID COPY' ? { kind: 'broken', effect: true, untagged: ['NO slow down'], then: 'close' } : undefined;
  const request = r.services.mail.archive(message.id);
  assert.equal((await r.approve(request.approvalId)).state, 'unknown');
  await r.run();
  assert.equal(r.changes().filter(({ name }) => name === 'UID COPY').length, 1);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
});

test('WSMTP-01 TLS and STARTTLS keep the exact envelope and a parseable outgoing MIME', bounded, async (t) => {
  for (const security of ['tls', 'starttls'] as const) {
    await t.test(security, bounded, async (sub) => {
      const r = await writeRig(sub);
      const smtp = await r.smtp({ security });
      if (security === 'starttls') {
        const plain = await r.smtp({ security, hideStarttls: true });
        await assert.rejects(r.configureSmtp(plain, security));
        assert.equal(plain.count('AUTH'), 0);
      }
      await r.configureSmtp(smtp, security);
      assert.equal(smtp.count('MAIL'), 0);
      await r.policy('gated_send');
      const draft = await r.services.drafts.create(outgoing);
      const receipt = r.services.drafts.send(draft.id);
      assert.equal((await r.approve(receipt.approvalId)).outcome, 'done');
      const [sent] = smtp.deliveries;
      assert.ok(sent);
      assert.equal(sent.from, r.account.address);
      assert.deepEqual(sent.recipients, outgoing.to);
      const parsed = await simpleParser(sent.data);
      assert.equal(parsed.subject, outgoing.subject);
      assert.equal(parsed.from?.value[0]?.address, r.account.address);
      assert.equal(parsed.text?.trimEnd().replaceAll('\r\n', '\n'), outgoing.body);
      assert.match(parsed.messageId ?? '', /^<[0-9a-f-]{36}@example\.test>$/);
      assert.ok(!parsed.headers.has('bcc') && !parsed.headers.has('x-mailer'));
      assert.ok(smtp.commands.filter(({ name }) => name === 'AUTH' || name === 'MAIL').every(({ tls }) => tls));
      assert.ok(smtp.commands.filter(({ name }) => name === 'EHLO').every(({ line }) => line === 'EHLO [127.0.0.1]'));
      assert.ok(r.server.mailbox(r.folders.sent).messages[0]?.source.equals(sent.data));
      smtp.password = 'different';
      const refused = r.services.drafts.send((await r.services.drafts.create({ ...outgoing, subject: 'Login refusal' })).id);
      assert.equal((await r.approve(refused.approvalId)).state, 'failed');
      await r.receive({ subject: 'Sync continues' });
      assert.equal(smtp.deliveries.length, 1);
    });
  }
});

test('WSMTP-02 SMTP distinguishes certain refusals and unclear results and never retries', bounded, async (t) => {
  const cases: [string, SmtpFault, string, number][] = [
    ['MAIL', { kind: 'drop' }, 'failed', 0],
    ['DATA', { kind: 'cut-text', after: 5 }, 'unknown', 0],
    ['MESSAGE', { kind: 'drop' }, 'unknown', 0],
    ['MESSAGE', { kind: 'accepted', then: 'close' }, 'unknown', 1],
    ['MESSAGE', { kind: 'accepted', bytes: '250 unfinished', then: 'close' }, 'unknown', 1],
    ['DATA', { kind: 'raw', bytes: '451 later\r\n' }, 'failed:rate_limited', 0],
    ['MESSAGE', { kind: 'raw', bytes: '554 rejected\r\n' }, 'failed:send_rejected', 0],
  ];
  for (const [stage, fault, end, deliveries] of cases) {
    await t.test(`${stage} ${JSON.stringify(fault)}`, bounded, async (sub) => {
      const r = await writeRig(sub);
      const smtp = await r.smtp();
      await r.configureSmtp(smtp);
      await r.policy('gated_send');
      smtp.fault = ({ name }) => name === stage ? fault : undefined;
      const request = r.services.drafts.send((await r.services.drafts.create(outgoing)).id);
      const result = await r.approve(request.approvalId);
      assert.equal(end.includes(':') ? result.outcome : result.state, end);
      await r.run();
      assert.equal(smtp.count('MAIL'), 1);
      assert.equal(smtp.deliveries.length, deliveries);
    });
  }
});

test('WSMTP-02 accepted recipients receive one message even if appending Sent fails', bounded, async (t) => {
  for (const sentCopy of ['append', 'server'] as const) {
    await t.test(sentCopy, bounded, async (sub) => {
      const r = await writeRig(sub);
      const smtp = await r.smtp();
      await r.configureSmtp(smtp, 'tls', sentCopy);
      await r.policy('gated_send');
      smtp.refused.add('second@example.test');
      r.server.fault = ({ name }) => name === 'APPEND' ? { kind: 'reply', tagged: 'NO cannot store' } : undefined;
      const draft = await r.services.drafts.create({ ...outgoing, cc: ['second@example.test'] });
      const request = r.services.drafts.send(draft.id);
      const result = await r.approve(request.approvalId);
      assert.equal(result.state, 'done');
      assert.deepEqual(result.refusedRecipients, ['second@example.test']);
      assert.equal(result.sentCopy, sentCopy === 'append' ? 'failed' : 'provider');
      assert.deepEqual(smtp.deliveries.map(({ recipients }) => recipients), [outgoing.to]);
      assert.equal(r.changes().filter(({ name }) => name === 'APPEND').length, sentCopy === 'append' ? 1 : 0);
    });
  }
});

test('WSMTP-02 the Sent copy is the one of the approved request, even if the setting changes before the approval', bounded, async (t) => {
  for (const [before, after] of [['append', 'server'], ['server', 'append']] as const) {
    await t.test(`${before} to ${after}`, bounded, async (sub) => {
      const r = await writeRig(sub);
      const smtp = await r.smtp();
      await r.configureSmtp(smtp, 'tls', before);
      await r.policy('gated_send');
      const draft = await r.services.drafts.create(outgoing);
      const request = r.services.drafts.send(draft.id);
      await r.configureSmtp(smtp, 'tls', after);
      const result = await r.approve(request.approvalId);
      assert.equal(result.state, 'done');
      assert.equal(result.sentCopy, before === 'append' ? 'stored' : 'provider');
      assert.equal(smtp.deliveries.length, 1);
      assert.equal(r.changes().filter(({ name }) => name === 'APPEND').length, before === 'append' ? 1 : 0);
    });
  }
});

test('WIMAP-02 UIDVALIDITY, unavailable destination and late copies obey the frozen target', bounded, async (t) => {
  for (const scenario of ['uidvalidity', 'no junk', 'removed folder', 'late copy']) {
    await t.test(scenario, bounded, async (sub) => {
      const r = await writeRig(sub);
      if (scenario === 'no junk') r.server.mailbox(r.folders.junk).specialUse = null;
      await r.policy('triage_actions');
      const source = await r.receive();
      if (scenario === 'no junk') {
        assert.throws(() => r.services.mail.quarantine(source.id), { code: 'mailbox_missing' });
        assert.deepEqual(r.changes(), []);
        return;
      }
      if (scenario === 'late copy') {
        const later = r.server.mailbox('Other folder');
        r.services.accounts.addMailbox(r.account.id, 'Other folder');
        await r.run();
        const request = r.services.mail.quarantine(source.id);
        const late = later.append(source.remote.source, { internalDate: r.clock.now() });
        await r.run();
        assert.equal((await r.approve(request.approvalId)).state, 'done');
        assert.ok(later.messages.includes(late));
        assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
        return;
      }
      const request = r.services.mail.quarantine(source.id);
      if (scenario === 'uidvalidity') r.server.inbox.resetUids(r.server.inbox.uidValidity + 1);
      else r.server.mailboxes.delete(r.folders.junk);
      const result = await r.approve(request.approvalId);
      assert.equal(result.outcome, scenario === 'uidvalidity' ? 'gone' : 'failed:mailbox_missing');
      assert.ok(r.server.inbox.messages.includes(source.remote));
      assert.ok(!r.changes().some(({ name }) => name === 'CREATE' || name === 'UID COPY' || name === 'UID STORE' || name === 'UID EXPUNGE'));
    });
  }
});

test('WIMAP-02 a withdrawal between two locations leaves a partial result and no second move', bounded, async (t) => {
  let dispatches = 0;
  const r = await writeRig(t, { services: { checkpoint: async (point) => {
    if (point === 'operation.before_dispatch' && ++dispatches === 2) await r.policy('read_only');
  } } });
  const duplicates = r.server.mailbox('Tracked');
  r.services.accounts.addMailbox(r.account.id, 'Tracked');
  r.services.accounts.addMailbox(r.account.id, r.folders.junk);
  const { id, remote } = await r.receive();
  duplicates.append(remote.source, { internalDate: r.clock.now() });
  r.server.mailbox(r.folders.junk).append(remote.source, { internalDate: r.clock.now() });
  await r.run();
  await r.policy('triage_actions');
  const request = r.services.mail.quarantine(id);
  assert.equal((await r.approve(request.approvalId)).outcome, 'partial');
  assert.equal(r.changes().filter(({ name }) => name === 'UID MOVE').length, 1);
  await r.run();
  assert.equal(r.changes().filter(({ name }) => name === 'UID MOVE').length, 1);
});

test('WIMAP-02 a broken response before or after each move or erase step is never replayed', { timeout: 90_000 }, async (t) => {
  for (const [mode, commands] of [
    ['MOVE', ['UID MOVE']],
    ['COPY fallback', ['UID COPY', 'UID STORE', 'UID EXPUNGE']],
    ['erase', ['UID STORE', 'UID EXPUNGE']],
  ] as const) {
    await t.test(mode, bounded, async (sub) => {
      const r = await writeRig(sub, { imap: { extensions: mode === 'MOVE' ? ['MOVE', 'UIDPLUS', 'SPECIAL-USE'] : ['UIDPLUS', 'SPECIAL-USE'] } });
      if (mode === 'erase') await r.configureSmtp(await r.smtp());
      await r.policy(mode === 'erase' ? 'gated_send' : 'triage_actions');
      for (const command of commands) for (const effect of [false, true]) {
        const { id, remote } = await r.receive({ subject: `Fault ${command} ${effect}` });
        const before = r.changes().length;
        r.server.fault = ({ name }) => name === command ? { kind: 'broken', effect, untagged: ['NO interruption'], then: 'close' } : undefined;
        const request = mode === 'erase' ? r.services.mail.delete(id, { permanent: true }) : r.services.mail.archive(id);
        assert.equal((await r.approve(request.approvalId)).state, 'unknown', `${command} effect=${effect}`);
        r.server.fault = () => undefined;
        const after = r.changes().slice(before).map(({ name }) => name);
        assert.deepEqual(after, commands.slice(0, commands.findIndex((name) => name === command) + 1));
        await assert.rejects(r.approve(request.approvalId), { code: 'approval_invalid', refusal: 'not_pending' });
        const copies = r.server.mailbox(r.folders.archive).messages.filter(({ source }) => source.equals(remote.source)).length;
        const original = r.server.inbox.messages.includes(remote);
        if (mode !== 'erase') {
          assert.ok(original || copies === 1);
          assert.equal(copies, command === 'UID MOVE' || command === 'UID COPY' ? Number(effect) : 1);
        } else {
          assert.equal(original, command !== 'UID EXPUNGE' || !effect);
          assert.equal(copies, 0);
        }
        assert.deepEqual(r.changes().slice(before).map(({ name }) => name), after);
      }
    });
  }
});

test('WIMAP-02 a refused erase removes its own Deleted flag and verifies the restoration', bounded, async (t) => {
  const r = await writeRig(t);
  await r.configureSmtp(await r.smtp());
  await r.policy('gated_send');
  const target = await r.receive({ subject: 'Erase candidate' });
  const neighbor = await r.receive({ subject: 'Independently deleted' });
  neighbor.remote.flags.add('\\Deleted');
  r.server.fault = ({ name }) => name === 'UID EXPUNGE' ? { kind: 'reply', tagged: 'NO erase refused' } : undefined;
  const start = r.server.commands.length;
  const result = await r.approve(r.services.mail.delete(target.id, { permanent: true }).approvalId);
  assert.equal(result.state, 'failed');
  assert.ok(r.server.inbox.messages.includes(target.remote));
  assert.ok(r.server.inbox.messages.includes(neighbor.remote));
  assert.ok(!target.remote.flags.has('\\Deleted') && neighbor.remote.flags.has('\\Deleted'));
  const commands = r.server.commands.slice(start);
  const compensation = commands.findIndex(({ name, args }) => name === 'UID STORE' && /-FLAGS/i.test(args));
  assert.ok(compensation > commands.findIndex(({ name }) => name === 'UID EXPUNGE'));
  assert.ok(commands.slice(compensation + 1).some(({ name, args }) => name === 'UID FETCH' && /FLAGS/i.test(args)));
  assert.ok(!commands.some(({ name }) => name === 'EXPUNGE' || name === 'CLOSE'));
});

test('WIMAP-02 a tracked location already in the destination is left alone', bounded, async (t) => {
  const r = await writeRig(t);
  r.services.accounts.addMailbox(r.account.id, r.folders.junk);
  await r.run();
  const { id, remote } = await r.receive();
  const destination = r.server.mailbox(r.folders.junk);
  const existing = destination.append(remote.source, { internalDate: r.clock.now() });
  await r.run();
  await r.policy('triage_actions');
  assert.equal((await r.approve(r.services.mail.quarantine(id).approvalId)).state, 'done');
  assert.equal(r.changes().filter(({ name }) => name === 'UID MOVE').length, 1);
  assert.equal(destination.messages.length, 2);
  assert.ok(destination.messages.includes(existing));
});

test('WSMTP-01 a pinned certificate mismatch prevents SMTP authentication', bounded, async (t) => {
  const r = await writeRig(t);
  const { selfSignedCert } = await import('../support/certs.ts');
  const smtp = await r.smtp(selfSignedCert('wrong-certificate.example.test'));
  await assert.rejects(r.configureSmtp(smtp), (error: unknown) => {
    assert.ok(error instanceof Error && 'code' in error);
    return error.code === 'tls_untrusted_certificate' || error.code === 'tls_error';
  });
  assert.equal(smtp.count('AUTH'), 0);
  assert.equal(smtp.count('MAIL'), 0);
  assert.equal(r.services.accounts.writeSettings(r.account.id).smtp, null);
});
