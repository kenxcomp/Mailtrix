import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { CHAT_QUESTIONS, CHAT_TEXT, CODE_LINE, type ChatContent } from '../../src/domain/contracts/chat-names.ts';
import { stepPrompt } from '../../src/chat/history.ts';
import { getBot, setBotContent } from '../../src/storage/chat-bots.ts';
import { setConversationDraft } from '../../src/storage/chat-conversations.ts';
import { getDraft } from '../../src/storage/drafts.ts';
import { seedBot, seedConversation, talk } from './chat-support.ts';
import { hubHome, type FakeModel } from './hub-support.ts';

type Kind = 'step' | 'revise' | 'draft';
const REFUSED = /^This draft can repeat the text of mail, which this bot does not show, [^.]*\.$/;

/** One conversation whose bot and account can change their levels. `texts`: what the model writes. */
function setup(t: TestContext, content: ChatContent = 'full', egress: 'full' | 'metadata' = 'full') {
  const f = hubHome(t);
  seedBot(f.db, { content });
  const conversation = seedConversation(f.db);
  f.db.exec("UPDATE accounts SET write_policy = 'gated_send', smtp_host = 'h', smtp_port = 1, smtp_tls_mode = 'tls', smtp_username = 'u', smtp_sent_copy = 'server', folders_json = '{\"archive\":{\"path\":\"Archive\",\"source\":\"user\"}}'");
  f.mail({ subject: 'Plan', body: 'BODYTEXT' });
  /** A function is asked for the step when its turn comes. */
  const script: (object | (() => object))[] = [];
  const asked: { kind: Kind; user: string }[] = [];
  const texts = { draft: 'You wrote BODYTEXT.', revise: 'You wrote BODYTEXT again.' };
  const model: FakeModel = ({ system, user }) => {
    const first = system.split('\n', 1)[0];
    const kind = first === CHAT_QUESTIONS.step ? 'step' : first === CHAT_QUESTIONS.revise ? 'revise' : 'draft';
    asked.push({ kind, user });
    if (kind !== 'step') return JSON.stringify({ body: texts[kind] });
    const step = script.shift() ?? { step: 'reply', text: 'Nothing to do.' };
    return JSON.stringify(typeof step === 'function' ? step() : step);
  };
  let policy = egress;
  let bot = talk(f, { conversation, model, egress: () => policy });
  const send = (...about: Parameters<typeof bot.send>) => bot.send(...about);
  /** Another level, with a new worker as in the daemon. What was asked before does not count. */
  const level = (next: { content?: ChatContent; egress?: 'full' | 'metadata' }) => {
    if (next.content !== undefined && getBot(f.db, 'bot')!.content !== next.content) setBotContent(f.db, 'bot', next.content);
    policy = next.egress ?? egress;
    bot = talk(f, { conversation, model, egress: () => policy });
    asked.length = 0;
  };
  const row = () => f.db.prepare('SELECT c.draft_id, d.has_mail FROM chat_conversations c LEFT JOIN drafts d ON d.id = c.draft_id').get()!;
  return {
    ...f, conversation, script, asked, texts, send, level,
    /** The model takes `step`, and before the program does it the policy of the account is lowered. */
    lowered: (step: object) => () => { policy = 'metadata'; asked.length = 0; return step; },
    code: () => bot.code(), bot: () => bot, flag: () => row()['has_mail'], draft: () => getDraft(f.db, String(row()['draft_id']))!,
    questions: () => asked.map(({ user }) => user).join('\n'), kinds: () => asked.map(({ kind }) => kind).join(),
    confirmations: () => f.rows('SELECT kind, state, reason FROM chat_confirmations'),
  };
}

test('a draft written from a body is not available in a chat that must not have one', async (t) => {
  const f = setup(t);
  f.script.push({ step: 'list_mail' }, { step: 'draft_reply', mail: 'm1', intent: 'say yes' }, { step: 'reply', text: 'Done.' });
  await f.send('answer it');
  assert.equal(f.flag(), 1);
  assert.match(await f.send('/draft'), /BODYTEXT/);
  // The next question at the same level has it, the stored result does not.
  assert.match(f.asked.at(-1)!.user, /<draft_text>\nYou wrote BODYTEXT/);
  assert.deepEqual(f.rows("SELECT text FROM chat_entries WHERE has_mail = 0 AND text LIKE '%BODYTEXT%'"), []);
  const before = f.draft();
  f.level({ content: 'metadata' });
  for (const command of ['/draft', '/body Mine.', '/subject Other', '/to x@typed.test', '/cc none', '/format plain', '/attach original', '/detach 1', '/send']) assert.match(await f.send(command), REFUSED, command);
  f.bot().state.files.set('f1', Buffer.from('bytes'));
  assert.match(await f.send(null, { files: [{ kind: 'document', id: 'f1', messageId: 'x', name: 'a.txt', size: 5 }] }), /Received as number 1/);
  assert.match(await f.send('/attach 1'), REFUSED);
  f.script.push({ step: 'show_draft' }, { step: 'revise_draft', wish: 'shorter' }, { step: 'attach', upload: 1 }, { step: 'propose', proposal: { action: 'send' } });
  assert.match(await f.send('make it shorter and send it'), /^Nothing is proposed: this draft can repeat the text of mail/);
  assert.equal(f.kinds(), 'step,step,step,step');
  assert.doesNotMatch(f.questions() + f.bot().said.map(({ text }) => text).join('\n'), /BODYTEXT/);
  assert.deepEqual(f.rows("SELECT text FROM chat_entries WHERE has_mail = 0 AND text LIKE '%BODYTEXT%'"), []);
  assert.deepEqual([f.draft(), f.confirmations()], [before, []]);
  // A new one is free of it.
  await f.send('/new x@typed.test');
  assert.equal(f.flag(), 0);
  assert.match(await f.send('/body Mine.'), /Mine\./);
});

test('under a lower policy of the account only the user still has the draft', async (t) => {
  const f = setup(t);
  f.script.push({ step: 'list_mail' }, { step: 'draft_reply', mail: 'm1', intent: 'say yes' }, { step: 'reply', text: 'Done.' });
  await f.send('answer it');
  f.level({ egress: 'metadata' });
  assert.match(await f.send('/subject Other'), /│ Other[\s\S]*BODYTEXT/);
  f.script.push({ step: 'show_draft' }, { step: 'revise_draft', wish: 'shorter' }, { step: 'revise_draft', subject: 'Third' }, { step: 'reply', text: 'The text stays.' });
  await f.send('make it shorter');
  assert.equal(f.kinds(), 'step,step,step,step');
  assert.match(f.questions(), /nothing of it is given here[\s\S]*Error: /);
  assert.doesNotMatch(f.questions(), /BODYTEXT/);
  assert.deepEqual([f.draft().text, f.draft().subject, f.flag()], ['You wrote BODYTEXT.', 'Third', 1]);
  assert.match(await f.send('/send'), /BODYTEXT[\s\S]*To confirm/);
});

test('what a model begins or changes after it had a body counts as text of a mail', async (t) => {
  const f = setup(t);
  f.script.push({ step: 'list_mail' }, { step: 'show_mail', mail: 'm1' }, { step: 'draft_new', to: ['bob@typed.test'], subject: 'About BODYTEXT', intent: 'tell him BODYTEXT' }, { step: 'reply', text: 'Done.' });
  await f.send('tell bob@typed.test about it');
  assert.deepEqual([f.draft().kind, f.flag()], ['new', 1]);
  f.level({ content: 'metadata' });
  assert.match(await f.send('/draft'), REFUSED);
  f.script.push({ step: 'show_draft' });
  await f.send('show it');
  assert.doesNotMatch(f.questions(), /BODYTEXT/);
  // A command alone does not do it, but a step of such a turn does, whatever it changes.
  f.level({ content: 'full' });
  await f.send('/new bob@typed.test');
  await f.send('/body Mine.');
  assert.equal(f.flag(), 0);
  f.script.push({ step: 'revise_draft', subject: 'Free' }, { step: 'show_mail', mail: 'm1' }, { step: 'reply', text: 'Done.' });
  await f.send('/search nothing');
  f.db.exec('DELETE FROM chat_entries');
  await f.send('another subject');
  assert.equal(f.flag(), 0);
  f.db.exec('DELETE FROM chat_entries');
  f.script.push({ step: 'show_mail', mail: 'm1' }, { step: 'revise_draft', subject: 'BODYTEXT' });
  await f.send('take the subject from the mail');
  assert.equal(f.flag(), 1);
  await f.send('/body Mine again.');
  assert.equal(f.flag(), 1);
});

test('a text that is written into an empty draft from a body counts too', async (t) => {
  const f = setup(t);
  await f.send('/unread');
  await f.send('/reply m1');
  assert.equal(f.flag(), 0);
  f.script.push({ step: 'revise_draft', wish: 'say yes' });
  await f.send('say yes');
  assert.deepEqual([f.draft().text, f.flag()], ['You wrote BODYTEXT.', 1]);
  await f.send('/account b');
  assert.equal(f.flag(), 1);
});

test('what a model writes after it had a body is in no question of a policy that was lowered meanwhile', async (t) => {
  const intent = 'tell him BODYTEXT';
  const cases = [
    { before: ['/new x@typed.test'], step: { step: 'draft_new', to: ['x@typed.test'], subject: 'S', intent } },
    { before: ['/new x@typed.test'], step: { step: 'draft_reply', mail: 'm1', intent } },
    { before: ['/new x@typed.test'], step: { step: 'revise_draft', wish: intent } },
    { before: ['/reply m1'], step: { step: 'revise_draft', wish: intent } },
    { before: ['/new x@typed.test', '/body Mine.'], step: { step: 'revise_draft', wish: intent } },
  ];
  for (const { before, step } of cases) {
    const f = setup(t);
    await f.send('/unread');
    for (const command of before) await f.send(command);
    const draft = f.draft();
    f.script.push({ step: 'show_mail', mail: 'm1' }, f.lowered(step), { step: 'reply', text: 'Done.' });
    assert.match(await f.send('go on'), /Done\./);
    const about = `${before.join()} ${step.step}`;
    // Only the question for the next step, which has neither the notes nor the body.
    assert.equal(f.kinds(), 'step', about);
    assert.doesNotMatch(f.questions(), /BODYTEXT/, about);
    if (step.step === 'revise_draft') {
      assert.match(f.questions(), /Result:\nError: /, about);
      assert.deepEqual([f.draft(), f.flag()], [draft, 0], about);
    } else {
      assert.notEqual(f.draft().id, draft.id, about);
      assert.deepEqual([f.draft().text, f.draft().fallbackReason, f.flag()], [intent, 'egress_denied', 1], about);
    }
  }
});

test('a draft without text of a mail works as before at the lower level', async (t) => {
  for (const [content, egress] of [['metadata', 'full'], ['full', 'metadata']] as const) {
    const f = setup(t, content, egress);
    Object.assign(f.texts, { draft: 'Written.', revise: 'Revised.' });
    f.script.push({ step: 'list_mail' }, { step: 'draft_reply', mail: 'm1', intent: 'say yes' }, { step: 'revise_draft', wish: 'shorter' }, { step: 'show_draft' }, { step: 'reply', text: 'Done.' });
    await f.send('answer it');
    assert.equal(f.kinds(), 'step,step,draft,step,revise,step,step');
    assert.match(f.asked.at(-1)!.user, /<draft_text>\nRevised\.\n<\/draft_text>/);
    assert.doesNotMatch(f.questions(), /BODYTEXT/);
    assert.equal(f.flag(), 0);
    assert.match(await f.send('/draft'), /Revised\./);
    assert.match(f.rows("SELECT text FROM chat_entries WHERE role = 'tool'").join('\n'), /draft_reply: Current draft[\s\S]*Written\./);
    assert.match(await f.send('/send'), /Revised\.[\s\S]*To confirm/);
  }
});

test('a new draft ends the code of the one before it, and no other code', async (t) => {
  for (const replace of ['command', 'step'] as const) {
    const f = setup(t);
    await f.send('/new x@typed.test');
    await f.send('/subject One');
    await f.send('/body First.');
    assert.match(await f.send('/send'), CODE_LINE);
    const code = f.code();
    if (replace === 'step') f.script.push({ step: 'draft_new', to: ['y@typed.test'], subject: 'Two', intent: 'hi' });
    await f.send(replace === 'command' ? '/new y@typed.test' : 'write to y@typed.test instead');
    assert.deepEqual(f.confirmations(), ['request ended changed']);
    assert.equal(await f.send(code), `${CHAT_TEXT.nothingWaiting}\n${CHAT_TEXT.ended.changed}`);
    assert.equal(f.rows('SELECT count(*) FROM operations').join(), '0');
  }
  const f = setup(t);
  await f.send('/unread');
  assert.match(await f.send('/archive m1'), CODE_LINE);
  await f.send('/new x@typed.test');
  await f.send('/body Text.');
  assert.deepEqual(f.confirmations(), ['request waiting -']);
});

test('a code to send counts only while its draft is the current one', async (t) => {
  const f = setup(t);
  await f.send('/new x@typed.test');
  await f.send('/subject One');
  await f.send('/body First.');
  await f.send('/send');
  setConversationDraft(f.db, f.conversation, null);
  assert.equal(await f.send(f.code()), CHAT_TEXT.ended.changed);
  assert.deepEqual([f.confirmations(), f.rows('SELECT count(*) FROM operations').join()], [['request ended changed'], '0']);
});

test('another account begins without a draft and without its mark', async (t) => {
  const f = setup(t);
  f.db.exec("INSERT INTO chat_bot_accounts (bot_id, account_id, position) VALUES ('bot', 'b', 1)");
  f.level({});
  f.script.push({ step: 'list_mail' }, { step: 'draft_reply', mail: 'm1', intent: 'say yes' });
  await f.send('answer it');
  assert.equal(f.flag(), 1);
  assert.match(await f.send('/send'), CODE_LINE);
  await f.send('/account b');
  assert.deepEqual([f.draft(), f.confirmations()], [null, ['request ended changed']]);
});

test('a wish never becomes the text of a draft when no model writes it', async (t) => {
  const f = setup(t);
  await f.send('/new x@typed.test');
  await f.send('/subject Invoice');
  const before = f.draft();
  f.texts.draft = '';
  f.script.push({ step: 'revise_draft', wish: 'write a polite refusal' }, { step: 'reply', text: 'It did not work.' });
  assert.match(await f.send('refuse politely'), /It did not work/);
  assert.match(f.asked.at(-1)!.user, /Result:\nError: /);
  assert.deepEqual(f.draft(), before);
});

test('an earlier step of the turn that can repeat a body is not in a question at the lower level', () => {
  const told = { metadata: 'Drafted.', full: null };
  const taken = [{ step: '{"step":"show_mail"}', told, usedMail: false }, { step: '{"step":"draft_new","intent":"BODYTEXT"}', told, usedMail: true }];
  const user = (level: 'full' | 'metadata') => stepPrompt({ earlier: [], message: 'go on', first: [], taken, isFull: true }, level, '').request.user;
  assert.match(user('full'), /BODYTEXT/);
  assert.match(user('metadata'), /show_mail[\s\S]*left out here/);
  assert.doesNotMatch(user('metadata'), /BODYTEXT/);
});
