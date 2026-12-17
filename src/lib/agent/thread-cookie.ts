import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signs an agent thread id so the chat endpoint can tell a real, server-issued
 * conversation from a forged one — same HMAC pattern as the session cookie in
 * src/lib/session.ts. The signed value carries the issue time so a session can
 * EXPIRE: an old cookie starts a fresh conversation instead of resurrecting a
 * days-old chat (thread ids are alphanumeric, issuedAt is epoch ms — the first
 * two dots are always the separators).
 */
export function signThreadId(id: string, secret: string, issuedAt: number = Date.now()): string {
  const signature = createHmac('sha256', secret).update(`${id}.${issuedAt}`).digest('hex');
  return `${id}.${issuedAt}.${signature}`;
}

export type VerifiedThread = { id: string; stale: boolean };

/**
 * How long a signed conversation stays resumable. Older cookies are still
 * authentic but start a FRESH chat — so a visitor who comes back tomorrow never
 * sees yesterday's transcript. 2 hours keeps normal multi-turn use (page
 * reloads, navigation) intact while ending sessions that go stale.
 */
export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * The pre-TTL cookie format was `id.signature` (2 parts). Such cookies are
 * expired sessions, not forgeries — treating them like the 3-part format would
 * reject them and trap old visitors in a 401/reload loop when they chat.
 */
export function isLegacyThreadCookie(signed: string): boolean {
  return signed.split('.').length === 2;
}

/**
 * Returns the thread id with its staleness, or null when the cookie is forged
 * or malformed. `stale: true` means: authentic, but older than maxAgeMs — the
 * caller should start a fresh conversation rather than resume this one.
 */
export function verifyThreadId(
  signed: string,
  secret: string,
  maxAgeMs?: number,
): VerifiedThread | null {
  const first = signed.indexOf('.');
  const last = signed.lastIndexOf('.');
  if (first <= 0 || last <= first || last === signed.length - 1) return null;

  const id = signed.slice(0, first);
  const issuedAt = Number(signed.slice(first + 1, last));
  if (!Number.isFinite(issuedAt)) return null;

  const expected = createHmac('sha256', secret).update(`${id}.${issuedAt}`).digest('hex');
  const provided = signed.slice(last + 1);
  if (expected.length !== provided.length) return null;
  if (!timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'))) return null;

  const stale = maxAgeMs == null ? false : Date.now() - issuedAt > maxAgeMs;
  return { id, stale };
}