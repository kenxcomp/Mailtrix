import assert from 'node:assert/strict';
import test from 'node:test';
import { readCode, type CodeFacts } from '../../src/chat/gate.ts';

const facts = (more: Partial<CodeFacts> = {}): CodeFacts => ({ isOpen: false, isKnown: () => false, botName: 'fixture_bot', ...more });

test('with the word confirm it is always a code, whatever the spaces and the case', () => {
  for (const typed of ['confirm abcdef', ' CONFIRM  ABCDEF ', '/confirm abcdef', '/confirm@fixture_bot abcdef', '/Confirm@Fixture_Bot\nabcdef']) assert.deepEqual(readCode(typed, facts()), { code: 'abcdef' }, typed);
  assert.equal(readCode('/confirm@other_bot abcdef', facts({ isOpen: true })), 'foreign');
});

test('alone it is one only with a sign that it is meant so', () => {
  assert.equal(readCode('facade', facts()), null);
  assert.deepEqual(readCode('facade', facts({ isOpen: true })), { code: 'facade' });
  assert.deepEqual(readCode(' FACADE\n', facts({ isKnown: (code) => code === 'facade' })), { code: 'facade' });
  assert.deepEqual(readCode('12ab34', facts()), { code: '12ab34' });
});

test('nothing else is a code', () => {
  for (const typed of ['yes', 'ok', 'abcde', 'abcdefa', 'abc def', 'it is abc123', 'confirm', 'confirm it', 'confirm abc12', '/confirm', 'confirm abc123 please', '/confirmabc123', 'аbc123', 'abc123.']) {
    assert.equal(readCode(typed, facts({ isOpen: true })), null, typed);
  }
});
