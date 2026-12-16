import { checkRateLimit } from '../rate-limit';
import type { D1Like } from './tools';

/**
 * The Groq free account's limits (~30 req/min, ~1k/day) are shared by every
 * visitor, so per-IP throttles can't protect them. One chat turn costs 2
 * calls (router + answer); this global daily cap is the real quota guard.
 */
export const GROQ_DAILY_CAP = 800;

/** Budget status for today. Read-only: never call before the atomic consume. */
export async function checkGroqBudget(db: D1Like): Promise<{ allowed: boolean; remaining: number }> {
  const day = new Date().toISOString().slice(0, 10);
  const row = await db.prepare('SELECT count FROM agent_groq_daily WHERE day = ?').bind(day).first();
  const count = (row?.count as number) ?? 0;
  return { allowed: count < GROQ_DAILY_CAP, remaining: Math.max(0, GROQ_DAILY_CAP - count) };
}

/**
 * Atomically reserves `n` Groq calls. The UPDATE ... WHERE count < cap is the
 * race-safe gate: concurrent requests can't both claim the last slot.
 */
export async function consumeGroqBudget(
  db: D1Like,
  n = 1,
): Promise<{ ok: boolean; exhausted: boolean }> {
  const day = new Date().toISOString().slice(0, 10);

  await db.prepare('INSERT OR IGNORE INTO agent_groq_daily (day, count) VALUES (?, 0)').bind(day).run();

  for (let i = 0; i < n; i++) {
    const res = await db
      .prepare('UPDATE agent_groq_daily SET count = count + 1 WHERE day = ? AND count < ?')
      .bind(day, GROQ_DAILY_CAP)
      .run();
    if ((res?.changes ?? 0) === 0) {
      return { ok: false, exhausted: true };
    }
  }
  return { ok: true, exhausted: false };
}

/** Per-session anti-runaway throttle: 10 messages/minute per thread. */
export async function checkSessionThrottle(db: D1Like, threadId: string): Promise<boolean> {
  return checkRateLimit(db, `agent:throttle:${threadId}`, 10, 60_000);
}