import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteTarget } from '../../src/domain/contracts/write-schemas.ts';
import { isMoved } from '../../src/domain/place.ts';

const gmail = (inbox: boolean | null, ...places: string[]): RemoteTarget => ({ provider: 'gmail', id: 'm', places, inbox });
const outlook = (...places: string[]): RemoteTarget => ({ provider: 'outlook', id: 'm', places });
const imap = (...locations: [string, number, string?][]): RemoteTarget => ({ provider: 'imap', locations: locations.map(([mailbox, uid, uidValidity = '1']) => ({ mailbox, uidValidity, uid })), destination: 'Junk' });

test('what counts as moved', () => {
  const cases: [string, RemoteTarget, RemoteTarget, boolean][] = [
    ['unchanged', gmail(true, 'INBOX'), gmail(true, 'INBOX'), false],
    ['left the inbox with its label', gmail(true, 'INBOX', 'Work'), gmail(false, 'Work'), true],
    ['entered the inbox with its label', gmail(false, 'Work'), gmail(true, 'INBOX', 'Work'), true],
    ['entered an inbox that is not synced', gmail(false, 'Work'), gmail(true, 'Work'), true],
    ['a label more in the inbox', gmail(true, 'INBOX'), gmail(true, 'INBOX', 'Work'), false],
    ['another label in an inbox that is not synced', gmail(true, 'Work'), gmail(true, 'Else'), false],
    ['one of the labels outside the inbox', gmail(false, 'Work', 'Other'), gmail(false, 'Other', 'Else'), false],
    ['none of the labels outside the inbox', gmail(false, 'Work'), gmail(false, 'Else'), true],
    ['in no mailbox, as spam or trash', gmail(false, 'Work'), gmail(false), true],
    ['inbox not known then', gmail(null, 'Work'), gmail(true, 'INBOX', 'Work'), false],
    ['inbox not known now', gmail(false, 'Work'), gmail(null, 'Work'), false],
    ['inbox not known and no label left', gmail(null, 'Work'), gmail(true, 'INBOX'), true],
    ['the same folder', outlook('in'), outlook('in'), false],
    ['one of two folders', outlook('in', 'work'), outlook('work'), false],
    ['another folder', outlook('in'), outlook('junk'), true],
    ['in no folder that is synced', outlook('in'), outlook(), true],
    ['the same copies in another order', imap(['INBOX', 1], ['Work', 2]), imap(['Work', 2], ['INBOX', 1]), false],
    ['another mailbox', imap(['INBOX', 1]), imap(['Work', 1]), true],
    ['another number', imap(['INBOX', 1]), imap(['INBOX', 2]), true],
    ['another life of the mailbox', imap(['INBOX', 1]), imap(['INBOX', 1, '2']), true],
    ['a copy more', imap(['INBOX', 1]), imap(['INBOX', 1], ['Work', 2]), true],
    ['a copy less', imap(['INBOX', 1], ['Work', 2]), imap(['INBOX', 1]), true],
    ['no copy left', imap(['INBOX', 1]), imap(), true],
  ];
  for (const [name, then, now, expected] of cases) assert.equal(isMoved(then, now), expected, name);
});
