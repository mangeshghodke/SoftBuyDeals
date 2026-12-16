import { describe, expect, test, beforeEach } from 'vitest';
import { checkGroqBudget, consumeGroqBudget, checkSessionThrottle, GROQ_DAILY_CAP } from '../../../src/lib/agent/budget';

/**
 * Fake D1 for the agent_groq_daily counter + the rate_limits table the shared
 * checkRateLimit helper uses. The budget UPDATE reports how many rows it
 * actually changed so we can simulate the cap race honestly.
 */
function fakeDb() {
  const daily = new Map<string, number>();
  const limits = new Map<string, { count: number; window_end: number }>();
  const today = () => new Date().toISOString().slice(0, 10);

  const db: any = {
    _daily: daily,
    prepare(sql: string) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      const bind = (...args: unknown[]) => ({
        async run() {
          if (/^CREATE TABLE/.test(norm)) return {};
          if (/^INSERT OR IGNORE INTO agent_groq_daily/.test(norm)) {
            const [day] = args;
            if (!daily.has(day as string)) daily.set(day as string, 0);
            return { changes: 1 };
          }
          if (/^UPDATE agent_groq_daily SET count = count \+ 1 WHERE day = \? AND count < \?/.test(norm)) {
            const [day, cap] = args;
            const count = daily.get(day as string) ?? 0;
            if (count >= (cap as number)) return { changes: 0 }; // cap race: no row matched
            daily.set(day as string, count + 1);
            return { changes: 1 };
          }
          if (/^(INSERT OR REPLACE INTO|INSERT INTO) rate_limits/.test(norm)) {
            const [key, windowEnd] = args as [string, number];
            limits.set(key, { count: 1, window_end: windowEnd });
            return { changes: 1 };
          }
          if (/^UPDATE rate_limits SET count = \?, window_end = \? WHERE key = \?/.test(norm)) {
            const [count, windowEnd, key] = args as [number, number, string];
            limits.set(key, { count, window_end: windowEnd });
            return { changes: 1 };
          }
          if (/^UPDATE rate_limits SET count = \? WHERE key = \?/.test(norm)) {
            const [count, key] = args as [number, string];
            const row = limits.get(key);
            limits.set(key, { count, window_end: row?.window_end ?? Date.now() });
            return { changes: 1 };
          }
          if (/^DELETE FROM rate_limits/.test(norm)) {
            limits.delete(args[0] as string);
            return { changes: 1 };
          }
          throw new Error(`unexpected run(): ${sql}`);
        },
        async first() {
          if (/SELECT count FROM agent_groq_daily WHERE day = \?/.test(norm)) {
            const count = daily.get(args[0] as string);
            return count == null ? null : { count };
          }
          if (/SELECT count, window_end FROM rate_limits WHERE key = \?/.test(norm)) {
            const row = limits.get(args[0] as string);
            return row ? { ...row } : null;
          }
          throw new Error(`unexpected first(): ${sql}`);
        },
        async all() { throw new Error(`unexpected all(): ${sql}`); },
      });
      const stmt = bind();
      return { bind, run: stmt.run, first: stmt.first, all: stmt.all };
    },
  };
  return { db, today };
}

describe('groq daily budget', () => {
  test('fresh day allows the full cap', async () => {
    const { db } = fakeDb();
    const status = await checkGroqBudget(db);
    expect(status.allowed).toBe(true);
    expect(status.remaining).toBe(GROQ_DAILY_CAP);
  });

  test('consume decrements remaining', async () => {
    const { db } = fakeDb();
    await consumeGroqBudget(db);
    await consumeGroqBudget(db, 4);
    expect((await checkGroqBudget(db)).remaining).toBe(GROQ_DAILY_CAP - 5);
  });

  test('at the cap, consume returns exhausted and does not increment past cap', async () => {
    const { db, today } = fakeDb();
    db._daily.set(today(), GROQ_DAILY_CAP);
    const res = await consumeGroqBudget(db, 2);
    expect(res.ok).toBe(false);
    expect(res.exhausted).toBe(true);
    expect(db._daily.get(today())).toBe(GROQ_DAILY_CAP);
  });

  test('cap race: check passes a moment before the atomic UPDATE still exhausts', async () => {
    const { db, today } = fakeDb();
    db._daily.set(today(), GROQ_DAILY_CAP - 1); // one slot left
    expect((await checkGroqBudget(db)).allowed).toBe(true); // check says yes

    await consumeGroqBudget(db, 2); // another request took that slot first
    const second = await consumeGroqBudget(db, 2); // UPDATE matches 0 rows
    expect(second.exhausted).toBe(true);
  });

  test('yesterday is full: today starts fresh', async () => {
    const { db, today } = fakeDb();
    db._daily.set('2020-01-01', GROQ_DAILY_CAP);
    const status = await checkGroqBudget(db);
    expect(status.allowed).toBe(true);
    expect(status.remaining).toBe(GROQ_DAILY_CAP);
    expect(today()).not.toBe('2020-01-01');
  });
});

describe('session throttle', () => {
  test('allows up to 10 messages per minute, throttles the 11th', async () => {
    const { db } = fakeDb();
    for (let i = 0; i < 10; i++) {
      expect(await checkSessionThrottle(db, 't1')).toBe(false);
    }
    expect(await checkSessionThrottle(db, 't1')).toBe(true);
    // a different session is unaffected
    expect(await checkSessionThrottle(db, 't2')).toBe(false);
  });
});