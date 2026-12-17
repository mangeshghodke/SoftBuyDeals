import { describe, expect, test } from 'vitest';
import { signThreadId, verifyThreadId, isLegacyThreadCookie } from '../../../src/lib/agent/thread-cookie';

const HOUR = 60 * 60 * 1000;

describe('signThreadId / verifyThreadId', () => {
  test('round-trips a thread id with the same secret', () => {
    const signed = signThreadId('t9x2k7qa', 'secret-123');
    expect(verifyThreadId(signed, 'secret-123')?.id).toBe('t9x2k7qa');
  });

  test('rejects a tampered signature', () => {
    const signed = signThreadId('t9x2k7qa', 'secret-123');
    const tampered = signed.slice(0, -3) + '000';
    expect(verifyThreadId(tampered, 'secret-123')).toBeNull();
  });

  test('rejects the wrong secret', () => {
    const signed = signThreadId('t9x2k7qa', 'secret-123');
    expect(verifyThreadId(signed, 'other-secret')).toBeNull();
  });

  test('rejects a cookie without a signature separator', () => {
    expect(verifyThreadId('noseparator', 'secret-123')).toBeNull();
  });

  test('rejects a valid signature belonging to a different id', () => {
    const signedForOther = signThreadId('aaaaaaaa', 'secret-123');
    const forged = `bbbbbbbb${signedForOther.slice(signedForOther.indexOf('.'))}`;
    expect(verifyThreadId(forged, 'secret-123')).toBeNull();
  });
});

describe('session TTL (stale cookies start a fresh chat)', () => {
  test('a fresh cookie is not stale', () => {
    const signed = signThreadId('t1', 'secret');
    expect(verifyThreadId(signed, 'secret', HOUR)?.stale).toBe(false);
  });

  test('a cookie older than the TTL is reported stale but still authentic', () => {
    const old = Date.now() - 3 * HOUR;
    const signed = signThreadId('t1', 'secret', old);
    const result = verifyThreadId(signed, 'secret', HOUR);
    expect(result?.id).toBe('t1'); // signature is fine...
    expect(result?.stale).toBe(true); // ...but the session expired
  });

  test('without a TTL nothing is ever stale', () => {
    const old = Date.now() - 100 * HOUR;
    const signed = signThreadId('t1', 'secret', old);
    expect(verifyThreadId(signed, 'secret')?.stale).toBe(false);
  });

  test('a stale cookie with a tampered signature is rejected entirely', () => {
    const old = Date.now() - 3 * HOUR;
    const signed = signThreadId('t1', 'secret', old);
    const tampered = signed.slice(0, -3) + 'abc';
    expect(verifyThreadId(tampered, 'secret', HOUR)).toBeNull();
  });
});

describe('legacy cookie detection (pre-TTL 2-part format)', () => {
  test('the old id.signature format is recognized as legacy', () => {
    expect(isLegacyThreadCookie('oldthread123.abcdef')).toBe(true);
  });

  test('the current id.issuedAt.signature format is not legacy', () => {
    expect(isLegacyThreadCookie(signThreadId('t1', 'secret'))).toBe(false);
  });

  test('a value without separators is not legacy', () => {
    expect(isLegacyThreadCookie('noseparator')).toBe(false);
  });
});