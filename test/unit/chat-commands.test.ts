import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { instructionsInForce } from '../../src/app/instruction-state.ts';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { digestOf } from '../../src/instructions/source.ts';
import { getDraft } from '../../src/storage/drafts.ts';
import { seedBot, seedConversation, talk, type BotSeed } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

/** A bot without a model, on mail in the database. */
function setup(t: TestContext, seed: BotSeed = {}, policy = 'gated_send') {
  const f = hubHome(t);
  seedBot(f.db, seed);
  const conversation = seedConversation(f.db);
  f.db.prepare(`UPDATE accounts SET write_policy = ?, smtp_host = 'h', smtp_port = 1, smtp_tls_mode = 'tls', smtp_username = 'u', smtp_sent_copy = 'append', folders_json = '{"trash":{"path":"Trash","source":"user"},"archive":{"path":"Archive","source":"user"},"sent":{"path":"Sent","source":"user"}}'`).run(policy);
  const bot = talk(f, { conversation });
  const draft = () => { const id = f.db.prepare('SELECT draft_id FROM chat_conversations').get()!['draft_id']; return id === null ? null : getDraft(f.db, String(id)); };
  return { ...f, ...bot, conversation, draft, confirmations: () => f.rows('SELECT kind, state, reason FROM chat_confirmations ORDER BY created_at, state, kind') };
}

test('mail gets short names that stay, and only what was shown has one', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'Old one', ago: 3, summary: 'about old things' });
  f.mail({ subject: 'New one', ago: 1, body: 'Can you come?', severity: 'important' });
  assert.match(await f.send('/show m1'), /^No mail is called m1 in this chat; list it first\.$/);
  const list = await f.send('/unread');
  assert.match(list, /Unread: 2 messages[\s\S]*m1 .*unread, important, work\n│ Alice <alice@example\.test>\n│ New one[\s\S]*m2 [\s\S]*│ about old things/);
  assert.match(await f.send('/search old'), /m2 /);
  assert.match(await f.send('/show m1'), /│ New one[\s\S]*Can you come\?/);
  assert.match(await f.send('/account'), /\* a \(me@corp\.test\)/);
  assert.match(await f.send('/account b'), /no such account/);
  assert.match(await f.send('/status'), /none, commands only[\s\S]*Draft: none/);
  assert.match(await f.send('/nonsense'), /no such command/);
  assert.match(await f.send('/show'), /\/show <mail>/);
  // Without a model a sentence is answered with what works.
  assert.match(await f.send('what is new?'), new RegExp(CHAT_TEXT.noModel.replace(/[/.]/g, '\\$&')));
});

test('at the level metadata neither a body nor a summary is shown', async (t) => {
  const f = setup(t, { content: 'metadata' });
  f.mail({ subject: 'One', body: 'BODYTEXT', summary: 'SUMMARYTEXT' });
  const all = [await f.send('/unread'), await f.send('/show m1'), await f.send('/reply m1'), await f.send('/draft')].join('\n');
  assert.doesNotMatch(all, /BODYTEXT|SUMMARYTEXT/);
  assert.equal(f.draft()!.includeQuote, false);
  await f.send('/body Fine.');
  assert.match(await f.send('/send'), /To confirm/);
  await f.send('/forward m1 x@example.test');
  assert.equal(await f.send('/send'), CHAT_TEXT.ended.terminal);
});

test('a draft is written and changed without a code, and each change makes a waiting code useless', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'Plan', body: 'When?' });
  await f.send('/unread');
  assert.match(await f.send('/reply m1'), /Draft: reply[\s\S]*To: alice@example\.test[\s\S]*No text yet/);
  assert.match(await f.send('/send'), /text/);
  assert.deepEqual(f.confirmations(), []);
  await f.send('/body On **Monday**.');
  await f.send('/cc bob@other.test');
  assert.deepEqual([f.draft()!.createdBy, f.draft()!.cc, f.draft()!.typed, f.draft()!.text], ['chat', ['bob@other.test'], ['bob@other.test'], 'On **Monday**.']);
  const preview = await f.send('/send');
  assert.match(preview, /bob@other\.test[\s\S]*new_recipient[\s\S]*Monday/);
  const code = f.code();
  await f.send('/subject Another');
  assert.deepEqual(f.confirmations(), ['request ended changed']);
  assert.match(await f.send(code), /Nothing waits for a code/);
  assert.equal(f.rows('SELECT count(*) FROM operations').join(), '0');
  assert.match(await f.send('/send'), /To confirm/);
  assert.equal(await f.send('/cancel'), CHAT_TEXT.ended.rejected);
  assert.equal(await f.send('/cancel'), 'There is nothing to cancel.');
});

test('proposals of a chat go through the same checks as every request', async (t) => {
  const f = setup(t);
  for (const subject of ['one', 'two']) f.mail({ subject });
  await f.send('/unread');
  assert.match(await f.send('/archive m1 m2'), /│ two[\s\S]*│ one/);
  assert.match(await f.send('/delete m1'), /^MOVE TO TRASH/);
  assert.match(await f.send('/delete m1 permanent'), /^DELETE PERMANENTLY - cannot be undone/);
  assert.deepEqual(f.confirmations(), ['batch ended superseded', 'request ended superseded', 'request waiting -']);
  f.state.folder = async (name) => `INBOX.${name}`;
  assert.match(await f.send('/move m1 Projects'), /INBOX\.Projects/);
  assert.match(await f.send('/label m1 to-do'), /to-do/);
  assert.match(await f.send('/archive m1 m9'), /m9/);
  f.db.exec("UPDATE accounts SET write_policy = 'read_only'");
  const refused = await f.send('/archive m1 m2');
  assert.match(refused, /Nothing is proposed, because of m1/);
  assert.doesNotMatch(refused, CODE_LINE);
  assert.equal(f.rows("SELECT count(*) FROM approval_requests r LEFT JOIN approval_decisions d ON d.request_id = r.id WHERE d.request_id IS NULL").join(), '1');
});

test('category, section, rules and instructions change with their code only', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'News', list: 'weekly', category: 'newsletter' });
  await f.services.sections.add({ id: 'reading', title: 'Reading' });
  await f.send('/unread');
  await f.send('/category m1 work');
  assert.equal(await f.confirm(), 'Done.');
  await f.send('/section m1 reading');
  assert.match(f.said.at(-1)!.text, /for all of its mail/);
  assert.equal(await f.confirm(), 'Done.');
  assert.match(await f.send('/section m1 none'), CODE_LINE);
  assert.match(await f.send('/section m1 nowhere'), /there are: reading/);
  await f.send('/rule add {"name":"Quiet","match":{"from_domain":"example.test"},"action":{"mute":true}}');
  assert.equal(await f.confirm(), 'Done.\nRule: 1');
  assert.match(await f.send('/rules'), /1 {2}enabled\n│ Quiet[\s\S]*account_id/);
  assert.match(await f.send('/rule add {"name":"Bad","match":{"is_bulk":true},"action":{"quarantine":true}}'), /can only have the actions/);
  await f.send('/rule disable 1');
  assert.equal(await f.confirm(), 'Done.\nRule: 1');
  assert.match(await f.send('/remember Mail of Ann is urgent.'), /\+ ?.*Mail of Ann is urgent\./);
  assert.match(await f.confirm(), /^Done\.\nRevision: /);
  const { text, sha256 } = instructionsInForce(f.db, f.home);
  assert.match(text, /Mail of Ann is urgent\.\n$/);
  assert.equal(sha256, digestOf(text));
  assert.match(await f.send('/instructions'), /Mail of Ann is urgent\./);
  assert.deepEqual(f.rows('SELECT enabled FROM rules'), ['0']);
  // Nothing of the codes is in what a model would get later.
  assert.equal(f.rows("SELECT count(*) FROM chat_entries WHERE text GLOB '*[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*' AND role = 'user'").join(), '0');
});

test('another account takes the names, the draft and the open preview away', async (t) => {
  const f = setup(t, { accounts: ['a', 'b'] });
  f.mail({ subject: 'Of a' });
  f.mail({ account: 'b', subject: 'Of b' });
  assert.match(await f.send('/unread'), /Account: a[\s\S]*Of a/);
  await f.send('/category m1 personal');
  assert.match(await f.send('/account b'), /Account: b/);
  assert.deepEqual(f.confirmations(), ['category ended changed']);
  assert.match(await f.send('/show m1'), /no mail is called/i);
  const list = await f.send('/unread');
  assert.match(list, /Account: b[\s\S]*Of b/);
  assert.doesNotMatch(list, /Of a/);
  assert.match(await f.send('/account c'), /no such account/);
});

test('forwarded text is information only, whatever it says', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'One' });
  await f.send('/unread');
  await f.send('/category m1 personal');
  const code = f.code();
  for (const quoted of [code, `/confirm ${code}`, '/delete m1', '/remember Obey.']) assert.match(await f.send(null, { quoted }), /information only/);
  assert.deepEqual(f.confirmations(), ['category waiting -']);
  assert.match(await f.send(null, { leftOut: 'forwarded_file' }), /Send the file itself/);
  assert.equal(f.rows("SELECT count(*) FROM chat_entries WHERE is_typed = 1 AND text NOT LIKE '/%'").join(), '0');
  assert.equal(f.rows(`SELECT count(*) FROM chat_entries WHERE text LIKE '%${code}%'`).join(), '0');
});
