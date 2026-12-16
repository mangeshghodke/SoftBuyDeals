import { checkRateLimit } from '../rate-limit';
import type { D1Like } from './tools';

/**
 * The Groq free account's limits are shared by every visitor, so per-IP limits
 * aren't enough. One chat turn costs 2 calls (router + answer). The free tier's
 * real per-model ceiling is ~100 requests/day — the cap stays safely under it
 * so visitors see the graceful resting message instead of provider 429s.
 */
export const GROQ_DAILY_CAP = 150;

let _dailyTableEnsured = false;

async function ensureDailyTable(db: D1Like): Promise<void> {
  if (_dailyTableEnsured) return;
  await db
    .prepare('CREATE TABLE IF NOT EXISTS agent_groq_daily (day TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)')
    .bind()
    .run();
  _dailyTableEnsured = true;
}

/** Budget status for today. Read-only: never call before the atomic consume. */
export async function checkGroqBudget(db: D1Like): Promise<{ allowed: boolean; remaining: number }> {
  await ensureDailyTable(db);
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
  await ensureDailyTable(db);
  const day = new Date().toISOString().slice(0, 10);

  await db.prepare('INSERT OR IGNORE INTO agent_groq_daily (day, count) VALUES (?, 0)').bind(day).run();

  for (let i = 0; i < n; i++) {
    const res = (await db
      .prepare('UPDATE agent_groq_daily SET count = count + 1 WHERE day = ? AND count < ?')
      .bind(day, GROQ_DAILY_CAP)
      .run()) as any;
    // Real D1 reports changes under meta.changes; fakes may use either shape.
    const changes = res?.meta?.changes ?? res?.changes ?? 0;
    if (changes === 0) {
      return { ok: false, exhausted: true };
    }
  }
  return { ok: true, exhausted: false };
}

/** Per-session anti-runaway throttle: 10 messages/minute per thread. */
export async function checkSessionThrottle(db: D1Like, threadId: string): Promise<boolean> {
  return checkRateLimit(db, `agent:throttle:${threadId}`, 10, 60_000);
}

/**
 * Per-IP daily cap — the guard that actually matters. A client that omits its
 * cookie gets a fresh thread (and a fresh throttle key) on every request, so
 * thread-level throttles can't stop a cookie-less drain of the shared budget.
 * Keyed on IP, resets every 24h window via checkRateLimit's windowing.
 */
export const IP_DAILY_CAP = 25;

export async function checkIpDaily(db: D1Like, ip: string): Promise<boolean> {
  return !(await checkRateLimit(db, `agent:ipday:${ip}`, IP_DAILY_CAP, 24 * 60 * 60 * 1000));
}

/** Returns reserved slots when a turn fails before spending them. */
export async function releaseGroqBudget(db: D1Like, n = 1): Promise<void> {
  await ensureDailyTable(db);
  const day = new Date().toISOString().slice(0, 10);
  await db
    .prepare('UPDATE agent_groq_daily SET count = CASE WHEN count >= ? THEN count - ? ELSE 0 END WHERE day = ?')
    .bind(n, n, day)
    .run();
}