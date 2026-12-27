import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram } from '../support/fake-telegram.ts';
import { mail } from '../support/mail.ts';
import { botId, chatTimeout, until } from './chat-harness.ts';
import { vendorMail } from './rich-harness.ts';

for (const provider of ['gmail', 'outlook'] as const) {
  for (const capability of ['CLASS-02', 'CDEL-01'] as const) {
    test(`${capability} ${provider} applies confirmed changes and refuses unsupported actions`, chatTimeout, async (t) => {
      const r = await vendorMail(t, provider);
      const telegram = await FakeTelegram.start(r.net, r.clock);
      const tg = telegram.add();
      const label = 'Chat classification';
      const labelId = 'createLabel' in r.api ? r.api.createLabel(label) : label;
      const second = r.api.deliver(mail({ subject: 'Permanent fixture', to: r.api.address }));
      const archive = capability === 'CDEL-01' ? Array.from({ length: 11 }, (_, i) => {
        const subject = `Archive vendor fixture F${i}Z`;
        return { subject, remote: r.api.deliver(mail({ subject, to: r.api.address })) };
      }) : [];
      await r.engine.runOnce({ force: true });
      await r.services.chats.add({ id: botId, kind: 'telegram', content: 'full', accountIds: [provider], userIds: ['42'], chatIds: ['42'] }, { token: CHAT_TELEGRAM_TOKEN });
      r.services.chats.enable(botId);
      await r.engine.start();
      const tick = () => r.clock.advance(1_000);
      await until('Telegram polling', () => tg.polls.length, tick);
      const talk = async (message: string, predicate: (text: string) => boolean = () => true) => {
        const start = tg.sent.length;
        await tick();
        tg.say(message);
        return until(`vendor chat reply for ${message.split(' ')[0]}`, () => tg.texts().slice(start).find(predicate), tick);
      };
      const confirm = async (command: string) => {
        const preview = await talk(command, (text) => CODE_LINE.test(text));
        await until('confirmation waiting', () => r.rows("SELECT id FROM chat_confirmations WHERE state='waiting'").length, tick);
        await talk(`/confirm ${CODE_LINE.exec(preview)![1]}`, (text) => text.includes(CHAT_TEXT.finished.done));
      };
      const found = await talk('/search Vendor original', (text) => /\bm\d+\b/.test(text));
      const target = /\bm\d+\b/.exec(found)![0];
      if (capability === 'CLASS-02') {
        assert.ok(!CODE_LINE.test(await talk(`/move ${target} Inbox`)));
        await confirm(`/label ${target} ${label}`);
        const original = r.first;
        assert.ok('labels' in original ? original.labels.has(labelId) : original.categories.includes(label));
        return;
      }
      const original = r.first;
      await confirm(`/delete ${target}`);
      if ('labels' in original) assert.ok(original.labels.has('TRASH'));
      else {
        assert.ok(r.api.host.requests.some(({ url, body }) => url.pathname.endsWith('/move') && body.includes('destinationId')));
      }
      const visible = await talk('/search Permanent fixture', (text) => /\bm\d+\b/.test(text));
      const permanent = /\bm\d+\b/.exec(visible)![0];
      if (provider === 'gmail') {
        assert.ok(!CODE_LINE.test(await talk(`/delete ${permanent} permanent`)));
        assert.ok('labels' in second && !second.labels.has('TRASH'));
      } else {
        await confirm(`/delete ${permanent} permanent`);
        assert.ok(r.api.host.requests.some(({ url }) => url.pathname.endsWith('/permanentDelete')));
      }
      const handles: string[] = [];
      for (const { subject } of archive) {
        const result = await talk(`/search ${subject}`, (text) => /\bm[1-9]\d*\b/.test(text));
        handles.push(/\bm[1-9]\d*\b/.exec(result)![0]);
      }
      assert.equal(new Set(handles).size, archive.length);
      await confirm(`/archive ${handles[0]}`);
      await confirm(`/archive ${handles.slice(1).join(' ')}`);
      assert.equal(r.rows("SELECT id FROM operations WHERE kind='archive' AND state='done'").length, 11);
      if ('createLabel' in r.api) {
        assert.ok(archive.every(({ remote }) => 'labels' in remote && !remote.labels.has('INBOX')));
      } else {
        const moves = r.api.host.requests.filter(({ url }) => url.pathname.endsWith('/move'));
        assert.ok(moves.length >= 12, 'archive moves plus the separate trash move');
      }
      assert.equal(r.services.audit.verify().ok, true);
    });
  }
}
