// secret-scan: ignore-file
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactString, redact, redactError } from '../src/redact.mjs';

test('redact: hides provider tokens and bearer headers', () => {
  const text = 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and Bearer abcdef123456';
  const out = redactString(text);
  assert.equal(out.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
  assert.equal(out.includes('abcdef123456'), false);
  assert.match(out, /\[REDACTED\]/);
});

test('redact: hides passwords and URL credentials', () => {
  const out = redactString('password="supersecret" url=https://alice:hunter2@example.com/x?token=abc123');
  assert.equal(out.includes('supersecret'), false);
  assert.equal(out.includes('hunter2'), false);
  assert.equal(out.includes('abc123'), false);
});

test('redact: hides private key blocks', () => {
  const key = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----';
  assert.equal(redactString(key).includes('MIIEvQIBADANBg'), false);
});

test('redact: walks objects and errors', () => {
  const out = redact({ ok: true, nested: { api_key: 'sk-1234567890abcdefghij' } });
  assert.equal(out.ok, true);
  assert.equal(JSON.stringify(out).includes('sk-1234567890abcdefghij'), false);
  const e = redactError(new Error('failed with token=ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.equal(e.message.includes('ghp_'), false);
});
