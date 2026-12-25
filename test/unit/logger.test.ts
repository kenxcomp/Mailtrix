import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, createRedactor } from '../../src/app/logger.ts';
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

test('the logger drops unknown fields', () => {
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l), createRedactor());
  logger.log('info', 'e', { accountId: 'a', count: 2, subject: 'leak' } as object);
  const { at: _at, ...rest } = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(rest, { level: 'info', event: 'e', accountId: 'a', count: 2 });
});
