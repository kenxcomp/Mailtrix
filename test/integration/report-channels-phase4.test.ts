import assert from 'node:assert/strict';
import test from 'node:test';
import { answer } from './harness.ts';
import { channels, hub } from './hub-harness.ts';
import { reportAccount } from './report-harness.ts';
import { hourly, model, question } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

for (const level of ['minimal', 'metadata', 'full'] as const) {
  for (const scope of ['all', 'some', 'none'] as const) {
    test(`REPORT-02 ${level} across every channel with ${scope} scheduled accounts eligible`, bounded, async (t) => {
      const r = await hub(t);
      const second = await reportAccount(t, r, 'second');
      const scopeIds = scope === 'all' ? [r.account.id, second.config.id] : scope === 'some' ? [r.account.id] : [];
      const fake = await channels(t, r, level, scopeIds);
      r.services.channels.update('native', { accountIds: scopeIds });
      await r.run();
      const http = await model(t, r);
      r.services.llm.assign(second.config.id, 'model');
      second.append('Second subject marker', 'Second email body marker');
      await r.receive({ subject: 'Primary subject marker', text: 'Primary email body marker' });
      http.reply = ({ body }) => ({ body: answer({ noteworthy: true, text: question(body).user.includes('Second subject marker') ? 'Second template marker' : 'Primary template marker' }) });
      const before = [fake.webhook.requests.length, fake.telegram.requests.length, fake.feishu.requests.length];
      const nativeBefore = r.notifier.delivered.length;
      const id = r.services.schedules;
      id.add({ ...hourly, title: 'Scoped Report', channelIds: ['native', 'hook', 'bot', 'team'] });
      id.run(hourly.id);
      await r.run();
      const web = fake.webhook.requests.slice(before[0]);
      const bot = fake.telegram.requests.slice(before[1]);
      const team = fake.feishu.requests.slice(before[2]);
      const native = r.notifier.delivered.slice(nativeBefore).filter(({ kind }) => kind === 'report');
      const count = scope === 'none' ? 0 : 1;
      assert.deepEqual([web.length, bot.length, team.length, native.length], [count, count, count, count]);
      if (scope === 'none') {
        assert.deepEqual(r.rows("SELECT DISTINCT state, reason FROM schedule_deliveries"), [{ state: 'suppressed', reason: 'obsolete' }]);
        return;
      }
      // A webhook has a field of its own for the title.
      assert.equal(JSON.parse(web[0]!.body).title, 'Scoped Report');
      const bodies = [`${JSON.parse(web[0]!.body).title}\n${JSON.parse(web[0]!.body).body}`, JSON.parse(bot[0]!.body).text, JSON.parse(team[0]!.body).content.text];
      assert.match(native[0]!.body, /mailtrix schedule show morning/);
      assert.doesNotMatch(native[0]!.body, /[\r\n]/);
      for (const body of bodies) {
        assert.match(body, /Scoped Report/);
        assert.doesNotMatch(body, /email body marker/);
        if (scope === 'some') assert.doesNotMatch(body, /Second (subject|template) marker/);
        if (level === 'minimal') assert.doesNotMatch(body, /subject marker|template marker/);
        if (level === 'metadata') {
          assert.match(body, /Primary subject marker/);
          assert.doesNotMatch(body, /template marker/);
          if (scope === 'all') assert.match(body, /Second subject marker/);
        }
        if (level === 'full') {
          assert.match(body, /Primary template marker/);
          if (scope === 'all') assert.match(body, /Second template marker/);
        }
      }
    });
  }
}

test('REPORT-02 long sections share room in one delivery and outbound adapters clean active text', bounded, async (t) => {
  const r = await hub(t);
  const accounts = await Promise.all(['report-two', 'report-three', 'report-short'].map((id) => reportAccount(t, r, id)));
  const fake = await channels(t, r, 'full', [r.account.id, ...accounts.map(({ config }) => config.id)]);
  await r.run();
  const http = await model(t, r);
  for (const { config, append } of accounts) {
    r.services.llm.assign(config.id, 'model');
    append(config.id);
  }
  await r.receive({ subject: 'report-primary' });
  http.reply = ({ body }) => {
    const source = question(body).user.match(/report-(primary|two|three|short)/)?.[1];
    assert.ok(source);
    return { body: answer({ noteworthy: true, text: source === 'short'
      ? 'SHORT-SECTION'
      : `BEGIN-${source} @everyone /command https://example.test/path\u0001\n${(source + ' ').repeat(800).slice(0, 2850)} END-${source}` }) };
  };
  const counts = [fake.webhook.requests.length, fake.telegram.requests.length, fake.feishu.requests.length];
  r.services.schedules.add({ ...hourly, title: 'Shared Report', channelIds: ['hook', 'bot', 'team'] });
  r.services.schedules.run(hourly.id);
  await r.run();
  const requests = [fake.webhook, fake.telegram, fake.feishu].map((channel, index) => channel.requests.slice(counts[index]));
  assert.deepEqual(requests.map(({ length }) => length), [1, 1, 1]);
  const web = JSON.parse(requests[0]![0]!.body).body;
  const bot = JSON.parse(requests[1]![0]!.body).text;
  const team = JSON.parse(requests[2]![0]!.body).content.text;
  for (const [body, cap] of [[web, 8000], [bot, 4000], [team, 4000]] as const) {
    assert.ok(body.length <= cap);
    for (const marker of ['BEGIN-primary', 'BEGIN-two', 'BEGIN-three', 'SHORT-SECTION', '[link]']) assert.ok(body.includes(marker), marker);
    assert.doesNotMatch(body, /https:\/\/example\.test\/path|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    assert.ok(!['primary', 'two', 'three'].every((id) => body.includes(`END-${id}`)), 'cap leaves at least one long section truncated');
  }
  assert.doesNotMatch(bot, /@everyone|\/command/);
});
