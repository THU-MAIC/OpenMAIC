import { createHmac } from 'crypto';
import { describe, expect, test } from 'vitest';

import { verifyAccessToken } from '@/lib/server/access-token';
import {
  ACCESS_TOKEN_CLOCK_SKEW_SECONDS,
  ACCESS_TOKEN_MAX_AGE_MS,
} from '@/lib/server/access-token-shared';

const CODE = 'demo-code';

/**
 * Build a token whose signature is genuinely valid for `timestamp`, so a
 * rejection proves the timestamp policy rejected it rather than a bad HMAC.
 */
function signedToken(timestamp: string, code = CODE): string {
  const signature = createHmac('sha256', code).update(timestamp).digest('hex');
  return `${timestamp}.${signature}`;
}

const verify = (token: string) => verifyAccessToken(token, CODE);
const now = Date.now();

describe('access token lifetime', () => {
  test('accepts a fresh, correctly signed token', () => {
    expect(verify(signedToken(String(now)))).toBe(true);
  });

  test('accepts a token within the clock-skew allowance', () => {
    const timestamp = String(now + ACCESS_TOKEN_CLOCK_SKEW_SECONDS * 1000);
    expect(verify(signedToken(timestamp))).toBe(true);
  });

  test.each([
    ['older than the max age', String(now - ACCESS_TOKEN_MAX_AGE_MS - 1000)],
    [
      'dated beyond the clock-skew allowance',
      String(now + ACCESS_TOKEN_CLOCK_SKEW_SECONDS * 1000 + 60_000),
    ],
    ['with a non-numeric timestamp', 'not-a-number'],
    ['with a hexadecimal timestamp', '0x1f'],
    ['with a decimal timestamp', '1700000000000.5'],
    ['with an empty timestamp', ''],
  ])('rejects a token %s', (_, timestamp) => {
    expect(verify(signedToken(timestamp))).toBe(false);
  });
});

// `Buffer.from(sig, 'hex')` accepts uppercase hex and stops at the first
// non-hex character unless the signature-format check runs.
describe('access token signature format', () => {
  const [timestamp, signature] = signedToken(String(now)).split('.');

  test.each([
    ['in uppercase hex', signature.toUpperCase()],
    ['followed by junk', `${signature}zz`],
    ['that is too short', signature.slice(0, 62)],
  ])('rejects a signature %s', (_, changed) => {
    expect(verify(`${timestamp}.${changed}`)).toBe(false);
  });
});
