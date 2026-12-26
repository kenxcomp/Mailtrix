import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRules, decide, matches, type Rule, type TriageSubject } from '../../src/triage/rule-engine.ts';

const subject: TriageSubject = {
  accountId: 'a', accountAddress: 'me@corp.test', subject: 'Offer for Zoë', fromName: 'Billing Team', fromAddress: 'bob@shop.test', to: [], bodyText: 'Please pay the INVOICE', bodyMain: '',
  isBulk: true, hasAttachment: false, security: { level: 'suspicious', codes: ['link_mismatch'], verifiedAuthentication: [] } as unknown as TriageSubject['security'],
  priority: 'high', listKey: 'news.shop.test', threadSeverity: 'important', threadFlagged: true,
};
const rule = (name: string, match: Rule['match'], action: Rule['action'], enabled = true): Rule => ({ name, enabled, match, action });

test('the new conditions', () => {
  const code = subject.security.codes[0]!;
  const yes: Rule['match'][] = [
    { from_name_contains: 'billing' }, { keywords_any: ['nothing', 'zoë'] }, { keywords_any: ['invoice'] }, { category: 'work' }, { security_codes_any: [code] },
    { list_key: 'News.Shop.TEST' }, { min_thread_severity: 'normal' }, { min_thread_severity: 'important' }, { thread_flagged: true }, { priority: 'high' },
  ];
  const no: Rule['match'][] = [
    { from_name_contains: 'bob' }, { keywords_any: ['nothing'] }, { category: 'other' }, { security_codes_any: ['auth_unverified'] }, { list_key: 'shop.test' }, { min_thread_severity: 'urgent' },
    { thread_flagged: false }, { priority: 'low' }, { priority: 'high', category: 'other' },
  ];
  for (const m of yes) assert.ok(matches(m, subject, 'work'), JSON.stringify(m));
  for (const m of no) assert.ok(!matches(m, subject, 'work'), JSON.stringify(m));
  const bare = { ...subject, fromName: null, priority: null, listKey: null, threadSeverity: null };
  for (const m of [{ from_name_contains: 'x' }, { priority: 'normal' }, { list_key: 'x' }, { min_thread_severity: 'low' }] as Rule['match'][]) assert.ok(!matches(m, bare, null), JSON.stringify(m));
});

test('the category is decided first, then every rule sees it in position order', () => {
  const rules = [
    rule('by category', { category: 'transactional' }, { severity: 'urgent', digest_section: 'money' }),
    rule('off', { is_bulk: true }, { category: 'social' }, false),
    rule('sets category', { from_domain: 'shop.test' }, { category: 'transactional', severity: 'low' }),
    rule('later', { is_bulk: true }, { category: 'work', digest_section: 'rest', mute: true }),
  ];
  assert.deepEqual(applyRules(rules, subject, 'promotion'), { category: 'transactional', severity: 'urgent', mute: true, digestSection: 'money', ruleName: 'by category' });
  // Without a rule for it, the model or the stored result decides, and else the default.
  const [first] = rules;
  assert.equal(applyRules([first!], subject, 'transactional').severity, 'urgent');
  assert.equal(applyRules([first!], subject, 'work').severity, null);
  assert.equal(applyRules([rule('default', { category: 'newsletter' }, { severity: 'important' })], subject, null).severity, 'important');
  assert.equal(decide(subject, [first!], { category: 'transactional', severity: 'low', summary: 's', reason: '' }, null).severity, 'urgent');
});
