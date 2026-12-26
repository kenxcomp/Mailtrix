import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger } from '../../src/app/logger.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { Secret } from '../../src/domain/secret.ts';

test('the redactor finds a secret in every encoding', () => {
  const value = 'pä"ss wörd\\/+?1';
  const redactor = createRedactor();
  redactor.register(new Secret(value));
  const forms = [
    value, JSON.stringify(value), encodeURIComponent(value), Buffer.from(value).toString('hex').toUpperCase(),
    ...['', 'a', 'ab', '\0user\0'].flatMap((p) => [Buffer.from(p + value).toString('base64'), Buffer.from(p + value).toString('base64url')]),
  ];
  for (const form of forms) assert.match(redactor.redact(`x ${form} y`), /\[REDACTED\]/, form);
  assert.equal(redactor.redact('harmless'), 'harmless');
});

test('the redactor also finds a secret without the spaces around it, as HTTP sends it', () => {
  const redactor = createRedactor();
  redactor.register(new Secret(' canary-key '));
  redactor.register(new Secret('  '));
  assert.equal(redactor.redact('x canary-key y'), 'x[REDACTED]y');
  assert.equal(redactor.redact('<canary-key>'), '<[REDACTED]>');
});

test('the logger drops unknown fields', () => {
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l), createRedactor());
  logger.log('info', 'e', { accountId: 'a', count: 2, subject: 'leak' } as object);
  const { at: _at, ...rest } = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(rest, { level: 'info', event: 'e', accountId: 'a', count: 2 });
});

test('a log line stays valid JSON when a secret looks like one of its values', () => {
  const lines: string[] = [];
  const redactor = createRedactor();
  for (const secret of ['7', 'count', 'tail-secret']) redactor.register(new Secret(secret));
  const logger = createLogger((l) => lines.push(l), redactor);
  logger.log('info', 'e', { accountId: `${'x'.repeat(95)}tail-secret`, code: 'count', count: 7, durationMs: 12 } as object);
  const { at: _at, ...rest } = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(rest, { level: 'info', event: 'e', accountId: `${'x'.repeat(95)}[REDA`, code: '[REDACTED]', count: '[REDACTED]', durationMs: 12 });
});
