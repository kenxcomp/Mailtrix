import assert from 'node:assert/strict';
import type { LookupFunction } from 'node:net';
import test from 'node:test';
import { guardedLookup, isPublicAddress, literalAddress } from '../../src/app/address-guard.ts';

test('only public addresses pass', () => {
  const refused = [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.9.9.9', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.168.1.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.7', '224.0.0.1', '239.1.1.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fe80::1%en0', '2606:4700::1111%en0', 'fc00::1', 'fd12::1', 'ff02::1', '4000::1', '2001::1', '2001:1ff::1', '2001:db8::1', '2002:7f00:1::',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:10.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b::a00:1', '64:ff9b:1::1', '::ffff:198.18.0.1', '::8.8.8.8', 'localhost', '',
  ];
  for (const address of refused) assert.equal(isPublicAddress(address, false), false, address);
  const accepted = ['8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '198.17.0.1', '198.20.0.1', '223.255.255.255', '2606:4700::1111', '2001:4860:4860::8888', '2001:200::1', '::ffff:8.8.8.8', '64:ff9b::808:808'];
  for (const address of accepted) assert.equal(isPublicAddress(address, false), true, address);
  for (const address of ['198.18.0.1', '198.19.1.1', '::ffff:198.18.0.1']) assert.equal(isPublicAddress(address, true), true, address);
  assert.equal(isPublicAddress('10.0.0.1', true), false);
});

test('a literal address is recognized in every spelling', () => {
  for (const url of ['https://127.0.0.1/', 'https://0x7f.1/', 'https://2130706433/', 'https://0177.0.0.1/']) assert.equal(literalAddress(new URL(url)), '127.0.0.1', url);
  assert.equal(literalAddress(new URL('https://[::1]:8443/')), '::1');
  assert.equal(literalAddress(new URL('https://hooks.example.test/')), null);
});

test('one refused answer fails the whole lookup', () => {
  const answers: Record<string, { address: string; family: number }[]> = {
    good: [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1111', family: 6 }], mixed: [{ address: '8.8.8.8', family: 4 }, { address: '::1', family: 6 }], none: [],
  };
  const base = ((hostname, _options, callback) => {
    if (hostname in answers) callback(null, answers[hostname]!);
    else callback(Object.assign(new Error('unknown'), { code: 'ENOTFOUND' }), '');
  }) as LookupFunction;
  let refused = 0;
  const lookup = guardedLookup(base, () => { refused += 1; });
  const ask = (hostname: string, all: boolean) => { let result: unknown[] = []; lookup(hostname, { all }, (...args) => { result = args; }); return result; };
  assert.deepEqual(ask('good', true), [null, answers['good']]);
  assert.deepEqual(ask('good', false), [null, '8.8.8.8', 4]);
  assert.equal(refused, 0);
  assert.ok(ask('mixed', false)[0] instanceof Error);
  assert.ok(ask('none', true)[0] instanceof Error);
  assert.equal(refused, 2);
  assert.ok(ask('unknown', true)[0] instanceof Error);
  assert.equal(refused, 2);
});
