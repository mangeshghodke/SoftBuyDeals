import { describe, expect, test } from 'vitest';
import { signThreadId, verifyThreadId } from '../../../src/lib/agent/thread-cookie';

describe('signThreadId / verifyThreadId', () => {
  test('round-trips a thread id with the same secret', () => {
    const signed = signThreadId('t9x2k7qa', 'secret-123');
    expect(verifyThreadId(signed, 'secret-123')).toBe('t9x2k7qa');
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