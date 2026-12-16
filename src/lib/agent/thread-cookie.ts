import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signs an agent thread id so the chat endpoint can tell a real, server-issued
 * conversation from a forged one — same HMAC pattern as the session cookie in
 * src/lib/session.ts. Thread ids are alphanumeric (see generateShortId), so the
 * first '.' is always the separator.
 */
export function signThreadId(id: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(id).digest('hex');
  return `${id}.${signature}`;
}

/** Returns the thread id if the cookie is intact and signed with this secret, else null. */
export function verifyThreadId(signed: string, secret: string): string | null {
  const dot = signed.indexOf('.');
  if (dot <= 0 || dot === signed.length - 1) return null;

  const id = signed.slice(0, dot);
  const provided = signed.slice(dot + 1);

  const expected = createHmac('sha256', secret).update(id).digest('hex');
  if (expected.length !== provided.length) return null;

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return timingSafeEqual(a, b) ? id : null;
}