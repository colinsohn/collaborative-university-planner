import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractBearerToken,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  normalizeEmail,
  validatePassword,
  verifyPassword,
} from '../src/auth.ts';
import { PlannerError } from '../src/planner.ts';

test('scrypt password hashing verifies valid passwords and rejects wrong or tampered hashes', async () => {
  const hash1 = await hashPassword('CorrectHorseBatteryStaple!');
  const hash2 = await hashPassword('CorrectHorseBatteryStaple!');
  assert.notEqual(hash1, hash2, 'unique random salt must produce distinct hashes');
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!', hash1), true);
  assert.equal(await verifyPassword('WrongPassword123!', hash1), false);
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!', `${hash1}00`), false);
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!', 'invalid-format'), false);
});

test('email and password validation enforces strict bounds', () => {
  assert.equal(normalizeEmail('  Alice.Bruin@UCLA.edu '), 'alice.bruin@ucla.edu');
  assert.throws(
    () => normalizeEmail('not-an-email'),
    (e: unknown) => e instanceof PlannerError && e.status === 400,
  );
  assert.throws(
    () => validatePassword('short'),
    (e: unknown) => e instanceof PlannerError && e.status === 400,
  );
  assert.equal(validatePassword('valid-password-123'), 'valid-password-123');
});

test('session token generation, SHA-256 hashing, and Bearer extraction', () => {
  const token = generateSessionToken();
  assert.ok(token.length >= 32);
  const digest = hashSessionToken(token);
  assert.equal(digest.length, 64);
  assert.notEqual(digest, token);
  assert.equal(extractBearerToken(`Bearer ${token}`), token);
  assert.equal(extractBearerToken(`Basic ${token}`), null);
  assert.equal(extractBearerToken('Bearer short'), null);
  assert.equal(extractBearerToken(undefined), null);
});
