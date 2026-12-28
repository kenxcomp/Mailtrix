import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { chatRig, chatTimeout, until, type ChatRig } from './chat-harness.ts';

async function confirm(r: ChatRig, message: string) {
  const { code } = await r.propose(message);
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
}

for (const transport of ['telegram', 'feishu'] as const) {
  test(`CLASS-01 ${transport} local category and account-owned rule lifecycle each require confirmation`, chatTimeout, async (t) => {
    const r = await chatRig(t, transport);
    await r.services.accounts.add({ ...r.account, id: 'secondary', address: 'secondary@example.test' }, r.password);
    const otherRule = r.services.rules.add({ name: 'Other account', match: { account_id: 'secondary', subject_contains: 'Fixture' }, action: { category: 'personal' } });
    const message = await r.receive({ subject: 'Classify fixture' });
    await r.ready();
    await r.command('/unread', (text) => text.includes('m1'));
    const category = () => r.rows('SELECT user_category FROM triage_results WHERE message_id=?', message.id)[0]?.user_category;
    const preview = await r.propose('/category m1 work');
    assert.equal(category(), null);
    await r.command(`/confirm ${preview.code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    assert.equal(category(), 'work');
    await confirm(r, '/category m1 reset');
    assert.equal(category(), null);
    await confirm(r, '/rule add ' + JSON.stringify({ name: 'Chat rule', match: { subject_contains: 'Classify fixture' }, action: { category: 'work' } }));
    const rule = r.rows("SELECT id, match_json, enabled FROM rules WHERE name='Chat rule'")[0]!;
    assert.equal(JSON.parse(String(rule.match_json)).account_id, 'primary');
    await confirm(r, `/rule disable ${rule.id}`);
    assert.equal(r.rows('SELECT enabled FROM rules WHERE id=?', rule.id!)[0]?.enabled, 0);
    await confirm(r, `/rule enable ${rule.id}`);
    assert.equal(r.rows('SELECT enabled FROM rules WHERE id=?', rule.id!)[0]?.enabled, 1);
    await confirm(r, `/rule remove ${rule.id}`);
    assert.deepEqual(r.rows('SELECT id FROM rules WHERE id=?', rule.id!), []);
    const response = await r.command(`/rule remove ${otherRule}`);
    assert.ok(!CODE_LINE.test(response));
    assert.equal(r.rows("SELECT COUNT(*) AS count FROM rules WHERE name='Other account'")[0]?.count, 1);
    assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  });
}

test('CLASS-01 move_to for new mail runs with a label and cannot be combined with archive', chatTimeout, async (t) => {
  const r = await chatRig(t);
  r.server.mailbox('Fixture Work');
  await r.policy('triage_actions');
  await r.ready();
  const rule = { name: 'Sorting fixture', match: { subject_contains: 'Move fixture' }, action: { move_to: 'Fixture Work', apply_label: 'Work' } };
  const bad = await r.command('/rule add ' + JSON.stringify({ ...rule, action: { ...rule.action, archive: true } }));
  assert.ok(!CODE_LINE.test(bad));
  await confirm(r, '/rule add ' + JSON.stringify(rule));
  await r.receive({ subject: 'Move fixture' });
  await until('acting rule moves the incoming mail', () => r.server.mailbox('Fixture Work').messages.length === 1, r.tick);
  const moved = r.server.mailbox('Fixture Work').messages[0]!;
  assert.ok(moved.flags.has('Work'));
  const operations = r.rows("SELECT kind FROM operations WHERE kind IN ('label','move') ORDER BY id");
  assert.deepEqual(operations.map(({ kind }) => kind), ['label', 'move']);
});

for (const move of [true, false]) {
  test(`CLASS-02 IMAP labels and folder moves ${move ? 'with' : 'without'} MOVE, under each write policy`, chatTimeout, async (t) => {
    const r = await chatRig(t, 'telegram', { extensions: move ? ['MOVE', 'UIDPLUS', 'SPECIAL-USE'] : ['UIDPLUS', 'SPECIAL-USE'] });
    const source = await r.receive({ subject: 'Move and label fixture' });
    const destination = r.server.mailbox('Work Folder');
    await r.ready();
    await r.command('/unread', (text) => text.includes('m1'));
    for (const command of ['/label m1 SeenByChat', '/move m1 Work Folder']) assert.ok(!CODE_LINE.test(await r.command(command)));
    assert.deepEqual(r.changes(), []);
    await r.policy('triage_actions');
    for (const folder of [r.folders.trash, r.folders.junk, r.folders.sent, r.folders.drafts, 'Missing Folder']) {
      assert.ok(!CODE_LINE.test(await r.command(`/move m1 ${folder}`)), folder);
    }
    await confirm(r, '/label m1 SeenByChat');
    assert.ok(source.remote.flags.has('SeenByChat'));
    await r.configureSmtp(await r.smtp());
    await r.policy('gated_send');
    await confirm(r, '/move m1 Work Folder');
    assert.equal(destination.messages.length, 1);
    assert.ok(r.changes().some(({ name }) => name === (move ? 'UID MOVE' : 'UID COPY')));
  });
}

test('CDEL-01 IMAP trash and permanent are separate single-target confirmations, and archive supports ten targets', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.configureSmtp(await r.smtp());
  await r.policy('gated_send');
  const subjects = Array.from({ length: 12 }, (_, i) => `Deletion fixture N${i}Z`);
  for (const subject of subjects) await r.receive({ subject, from: 'Source <source@example.test>' });
  await r.ready();
  const handles = [];
  for (const subject of subjects) {
    const response = await r.command(`/search ${subject}`, (text) => /\bm[1-9]\d*\b/.test(text));
    handles.push(/\bm[1-9]\d*\b/.exec(response)![0]);
  }
  assert.equal(new Set(handles).size, 12);
  assert.ok(!CODE_LINE.test(await r.command(`/delete ${handles[0]} ${handles[1]}`)));
  for (const [command, headline] of [[`/delete ${handles[0]}`, CHAT_TEXT.trash], [`/delete ${handles[1]} permanent`, CHAT_TEXT.erase]] as const) {
    const start = r.texts().length;
    const { code } = await r.propose(command);
    const parts = r.texts().slice(start);
    assert.equal(parts[0]?.split('\n')[0], headline);
    for (const fact of ['primary', 'source@example.test', 'Deletion fixture', 'INBOX']) assert.ok(parts.join('\n').includes(fact), fact);
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  }
  assert.equal(r.server.mailbox(r.folders.trash).messages.length, 1);
  assert.equal(r.server.inbox.messages.length, 10);
  await confirm(r, '/archive ' + handles.slice(2).join(' '));
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 10);
  assert.equal(r.server.inbox.messages.length, 0);
});

for (const transport of ['telegram', 'feishu'] as const) {
  test(`CLASS-01 ${transport} a section change previews the subscription and applies to all its messages only after confirmation`, chatTimeout, async (t) => {
    const r = await chatRig(t, transport);
    r.services.sections.add({ id: 'reading', title: 'Reading' });
    for (const subject of ['Section Alpha', 'Section Beta']) {
      await r.receive({ subject, headers: ['List-Id: Fixture digest <reading.example.test>'] });
    }
    await r.receive({ subject: 'Ordinary fixture' });
    await r.ready();
    const first = await r.command('/search Section Alpha', (text) => /\bm[1-9]\d*\b/.test(text));
    const handle = /\bm[1-9]\d*\b/.exec(first)![0];
    const start = r.texts().length;
    const { code } = await r.propose(`/section ${handle} reading`);
    const preview = r.texts().slice(start).join('\n');
    assert.match(preview, /reading/i);
    assert.match(preview, /subscription|fixture digest/i);
    const assigned = () => r.rows("SELECT section_id FROM subscriptions WHERE list_key LIKE '%reading.example.test%'")[0]?.section_id;
    assert.equal(assigned(), null);
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
    assert.equal(assigned(), 'reading');
    await confirm(r, `/section ${handle} none`);
    assert.equal(assigned(), null);
  });
}

test('CLASS-01 a move rule does not move high-severity incoming mail', chatTimeout, async (t) => {
  const { mail } = await import('../support/mail.ts');
  const r = await chatRig(t);
  r.server.mailbox('High Guard Folder');
  await r.policy('triage_actions');
  await r.ready({}, { analyzer: { analyze: () => ({ level: 'high', codes: [], verifiedAuthentication: [] }) } });
  await confirm(r, '/rule add ' + JSON.stringify({ name: 'High guard rule', match: { subject_contains: 'High guard fixture' }, action: { move_to: 'High Guard Folder' } }));
  r.server.inbox.append(mail({ to: r.account.address, subject: 'High guard fixture' }), { internalDate: r.clock.now() });
  await until('high fixture triaged', () => r.rows("SELECT t.message_id FROM triage_results t JOIN messages m ON m.id=t.message_id WHERE m.subject='High guard fixture'").length,
    () => r.clock.advance(5_000));
  assert.equal(r.server.mailbox('High Guard Folder').messages.length, 0);
  assert.deepEqual(r.rows("SELECT id FROM operations WHERE kind='move'"), []);
  assert.deepEqual(r.changes(), []);
});

test('CLASS-01 a user category wins over a rule and survives the actual triage worker', chatTimeout, async (t) => {
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  const subject = 'Owned category fixture';
  r.services.rules.add({ name: 'Fixture fallback category', match: { subject_contains: subject }, action: { category: 'newsletter' } });
  const source = await r.receive({ subject });
  const result = () => r.rows('SELECT category, user_category FROM triage_results WHERE message_id=?', source.id)[0];
  assert.equal(result()?.category, 'newsletter');
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  await confirm(r, '/category m1 work');
  using db = sql(r.home);
  const starts = Number(db.prepare('SELECT starts FROM triage_jobs WHERE message_id=?').get(source.id)?.starts);
  db.prepare("UPDATE triage_jobs SET state='pending' WHERE message_id=?").run(source.id);
  await r.run();
  await until('message triaged again', () => r.rows("SELECT starts FROM triage_jobs WHERE message_id=? AND state='done' AND starts>?", source.id, starts).length, r.tick);
  assert.deepEqual(result(), { category: 'newsletter', user_category: 'work' });
  await r.command('/show m1', (text) => /\bwork\b/i.test(text));
  await confirm(r, '/category m1 reset');
  assert.deepEqual(result(), { category: 'newsletter', user_category: null });
});

test('CLASS-01 quarantine wins over move and archive, and the first matching move wins without quarantine', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  const first = r.server.mailbox('First Match Folder');
  const second = r.server.mailbox('Second Match Folder');
  const match = { account_id: 'primary', subject_contains: 'Competing fixture' };
  await r.services.rules.addConfirmed({ name: 'Archive competitor', match, action: { archive: true } }, async () => 'Archive competitor');
  await r.services.rules.addConfirmed({ name: 'Quarantine competitor', match: { ...match, subject_contains: 'Competing fixture quarantine' },
    action: { quarantine: true } }, async () => 'Quarantine competitor');
  await r.ready();
  for (const [name, folder] of [['First move', 'First Match Folder'], ['Second move', 'Second Match Folder']]) {
    await confirm(r, '/rule add ' + JSON.stringify({ name, match: { subject_contains: match.subject_contains }, action: { move_to: folder } }));
  }
  const quarantine = await r.receive({ subject: 'Competing fixture quarantine' });
  const move = await r.receive({ subject: 'Competing fixture move' });
  await until('winning rules applied', () => r.server.mailbox(r.folders.junk).messages.length === 1 && first.messages.length === 1, r.tick);
  assert.deepEqual(r.rows("SELECT kind FROM operations WHERE message_id=? ORDER BY id", quarantine.id).map(({ kind }) => kind), ['quarantine']);
  assert.deepEqual(r.rows("SELECT kind FROM operations WHERE message_id=? ORDER BY id", move.id).map(({ kind }) => kind), ['move']);
  assert.equal(second.messages.length, 0);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 0);
});

for (const [name, action] of [
  ['Quarantine', { quarantine: true }],
  ['Kenotex', { kenotex: 'todo' }],
  ['Draft', { draft: { kind: 'reply', intent: 'Prepare a fixture reply.' } }],
] as const) {
  test(`CLASS-01 chat can disable or remove but cannot enable the existing ${name} rule`, chatTimeout, async (t) => {
    const { sql } = await import('./write-harness.ts');
    const r = await chatRig(t);
    await r.policy('triage_actions');
    using db = sql(r.home);
    const id = String(db.prepare("INSERT INTO rules(position,name,enabled,match_json,action_json,authorization) VALUES(100,?,1,?,?,?)")
      .run(name, JSON.stringify({ account_id: 'primary', subject_contains: 'No matching fixture' }), JSON.stringify(action),
        '00000000-0000-4000-8000-000000000066').lastInsertRowid);
    await r.ready();
    await confirm(r, `/rule disable ${id}`);
    assert.equal(r.rows('SELECT enabled FROM rules WHERE id=?', id)[0]?.enabled, 0);
    const response = await r.command(`/rule enable ${id}`);
    assert.ok(!CODE_LINE.test(response));
    assert.equal(r.rows('SELECT enabled FROM rules WHERE id=?', id)[0]?.enabled, 0);
    await confirm(r, `/rule remove ${id}`);
    assert.deepEqual(r.rows('SELECT id FROM rules WHERE id=?', id), []);
    assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  });
}

test('CLASS-02 a folder removed after preview is neither recreated nor used for a confirmed move', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  const target = await r.receive({ subject: 'Missing destination fixture' });
  const destination = 'Disappearing Folder';
  r.server.mailbox(destination);
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  const { code, requests, confirmation } = await r.propose(`/move m1 ${destination}`);
  r.server.mailboxes.delete(destination);
  const start = r.texts().length;
  r.say(`/confirm ${code}`);
  await until('move confirmation resolved', () => r.rows("SELECT id FROM chat_confirmations WHERE id=? AND state IN ('ended','finished')", confirmation.id!).length, r.tick);
  const outcome = r.rows('SELECT outcome FROM operations WHERE approval_id=?', requests[0]!.id!)[0]?.outcome;
  const reason = r.rows('SELECT reason FROM chat_confirmations WHERE id=?', confirmation.id!)[0]?.reason;
  assert.ok(outcome === 'failed:mailbox_missing' || reason === 'changed');
  await until('move failure reported', () => r.texts().slice(start).length > 0, r.tick);
  assert.ok(!r.server.mailboxes.has(destination));
  assert.ok(r.server.inbox.messages.includes(target.remote));
  assert.deepEqual(r.changes(), []);
});
