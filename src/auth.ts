import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { PlannerError } from './planner.ts';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Precomputed valid scrypt hash used when an unknown email attempts login so
// verification still performs constant-cost key derivation.
const DUMMY_SALT_HEX = '00112233445566778899aabbccddeeff';
const DUMMY_KEY_HEX =
  '0000000000000000000000000000000000000000000000000000000000000000' +
  '0000000000000000000000000000000000000000000000000000000000000000';
export const DUMMY_PASSWORD_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${DUMMY_SALT_HEX}$${DUMMY_KEY_HEX}`;

function deriveScrypt(
  password: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N, r, p }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function normalizeEmail(input: unknown): string {
  if (typeof input !== 'string') {
    throw new PlannerError(400, 'Valid email address required');
  }
  const normalized = input.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 254 || !EMAIL_RE.test(normalized)) {
    throw new PlannerError(400, 'Valid email address required');
  }
  return normalized;
}

export function validatePassword(input: unknown): string {
  if (typeof input !== 'string' || input.length < 10 || input.length > 128) {
    throw new PlannerError(400, 'Password must be between 10 and 128 characters');
  }
  return input;
}

export async function hashPassword(password: string): Promise<string> {
  const valid = validatePassword(password);
  const salt = randomBytes(16);
  const derived = await deriveScrypt(valid, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (
    !Number.isSafeInteger(N) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    N < 1024 ||
    r < 1 ||
    p < 1
  ) {
    return false;
  }
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (salt.length < 8 || expected.length < 16) {
    return false;
  }
  const actual = await deriveScrypt(password, salt, N, r, p, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,256})$/.exec(authorizationHeader.trim());
  return match ? match[1] : null;
}
