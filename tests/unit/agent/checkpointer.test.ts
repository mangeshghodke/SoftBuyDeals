import { describe, expect, test } from 'vitest';
import { StateGraph, START, END, MessagesAnnotation } from '@langchain/langgraph';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { createD1Checkpointer } from '../../../src/lib/agent/checkpointer';

/**
 * Fake D1 understanding ONLY the SQL createD1Checkpointer issues: CREATE TABLE
 * bootstrap, thread/checkpoint/write upserts+selects, retention deletes and
 * the stale-thread sweep. Two checkpointer instances over the SAME rows
 * object simulate two different isolates/requests sharing D1.
 */
function sharedFakeDb() {
  const rows: Array<Record<string, unknown>> = [];
  const writes: Array<Record<string, unknown>> = [];
  const threads = new Map<string, number>();
  return {
    rows,
    threads,
    db: {
      prepare(sql: string) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                if (/^CREATE TABLE/.test(norm)) return { success: true };
                if (/^INSERT OR REPLACE INTO langgraph_threads/.test(norm)) {
                  threads.set(args[0] as string, args[1] as number);
                  return { success: true, changes: 1 };
                }
                if (/^INSERT OR REPLACE INTO langgraph_checkpoints/.test(norm)) {
                  const [threadId, , checkpointId, checkpointJson, metadataJson] = args;
                  const existing = rows.find((r) => r.thread_id === threadId && r.checkpoint_id === checkpointId);
                  if (existing) Object.assign(existing, { checkpoint_json: checkpointJson, metadata_json: metadataJson });
                  else rows.push({ thread_id: threadId, checkpoint_ns: '', checkpoint_id: checkpointId, checkpoint_json: checkpointJson, metadata_json: metadataJson });
                  return { success: true, changes: 1 };
                }
                if (/^INSERT OR REPLACE INTO langgraph_writes/.test(norm)) {
                  const [threadId, , checkpointId, taskId, idx, channel, valueJson] = args;
                  const existing = writes.find(
                    (r) => r.thread_id === threadId && r.checkpoint_id === checkpointId && r.task_id === taskId && r.idx === idx,
                  );
                  if (existing) Object.assign(existing, { channel, value_json: valueJson });
                  else writes.push({ thread_id: threadId, checkpoint_id: checkpointId, task_id: taskId, idx, channel, value_json: valueJson });
                  return { success: true, changes: 1 };
                }
                if (/^DELETE FROM langgraph_writes WHERE thread_id = \? AND checkpoint_id NOT IN/.test(norm)) {
                  const keep = rows.filter((r) => r.thread_id === args[0]).slice(-3).map((r) => r.checkpoint_id);
                  const before = writes.length;
                  for (let i = writes.length - 1; i >= 0; i--) {
                    if (writes[i].thread_id === args[0] && !keep.includes(writes[i].checkpoint_id)) writes.splice(i, 1);
                  }
                  return { success: true, changes: before - writes.length };
                }
                if (/^DELETE FROM langgraph_writes WHERE thread_id = \? AND checkpoint_ns = \? AND checkpoint_id NOT IN/.test(norm)) {
                  const threadId = args[0];
                  const keep = rows.filter((r) => r.thread_id === threadId).map((r) => r.checkpoint_id);
                  const before = writes.length;
                  for (let i = writes.length - 1; i >= 0; i--) {
                    if (writes[i].thread_id === threadId && !keep.includes(writes[i].checkpoint_id)) writes.splice(i, 1);
                  }
                  return { success: true, changes: before - writes.length };
                }
                if (/^DELETE FROM langgraph_checkpoints WHERE thread_id = \? AND checkpoint_id NOT IN/.test(norm)) {
                  const keep = rows.filter((r) => r.thread_id === args[0]).slice(-3).map((r) => r.checkpoint_id);
                  const before = rows.length;
                  for (let i = rows.length - 1; i >= 0; i--) {
                    if (rows[i].thread_id === args[0] && !keep.includes(rows[i].checkpoint_id)) rows.splice(i, 1);
                  }
                  return { success: true, changes: before - rows.length };
                }
                if (/^DELETE FROM langgraph_checkpoints WHERE thread_id = \?$/.test(norm)) {
                  const before = rows.length;
                  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].thread_id === args[0]) rows.splice(i, 1);
                  return { success: true, changes: before - rows.length };
                }
                if (/^DELETE FROM langgraph_writes WHERE thread_id = \?$/.test(norm)) {
                  const before = writes.length;
                  for (let i = writes.length - 1; i >= 0; i--) if (writes[i].thread_id === args[0]) writes.splice(i, 1);
                  return { success: true, changes: before - writes.length };
                }
                if (/^DELETE FROM langgraph_threads WHERE thread_id = \?$/.test(norm)) {
                  threads.delete(args[0] as string);
                  return { success: true, changes: 1 };
                }
                throw new Error(`unexpected run(): ${sql}`);
              },
              async first() {
                if (/SELECT .* FROM langgraph_threads WHERE thread_id = \?/.test(norm)) {
                  const t = threads.get(args[0] as string);
                  return t == null ? null : { last_activity: t };
                }
                if (/SELECT .* FROM langgraph_checkpoints WHERE thread_id = \? AND checkpoint_ns = \? ORDER BY rowid DESC LIMIT 1/.test(norm)) {
                  const [threadId, ns] = args;
                  return [...rows].reverse().find((r) => r.thread_id === threadId && r.checkpoint_ns === ns) ?? null;
                }
                if (/SELECT .* FROM langgraph_checkpoints WHERE thread_id = \? AND checkpoint_ns = \? AND checkpoint_id = \?/.test(norm)) {
                  const [threadId, , checkpointId] = args;
                  return rows.find((r) => r.thread_id === threadId && r.checkpoint_id === checkpointId) ?? null;
                }
                throw new Error(`unexpected first(): ${sql}`);
              },
              async all() {
                if (/SELECT .* FROM langgraph_checkpoints WHERE thread_id = \?/.test(norm)) {
                  const threadId = args[0];
                  return { results: [...rows].reverse().filter((r) => r.thread_id === threadId) };
                }
                if (/SELECT thread_id FROM langgraph_threads WHERE last_activity < \?/.test(norm)) {
                  return { results: [...threads.entries()].filter(([, t]) => t < (args[0] as number)).map(([id]) => ({ thread_id: id })) };
                }
                if (/SELECT .* FROM langgraph_writes WHERE thread_id = \?/.test(norm)) {
                  const [threadId, , checkpointId] = args;
                  return { results: writes.filter((r) => r.thread_id === threadId && (checkpointId == null || r.checkpoint_id === checkpointId)) };
                }
                throw new Error(`unexpected all(): ${sql}`);
              },
            };
          },
        };
      },
    },
  };
}

/** Two-node graph: draft echoes the message count, finalize appends a reply. */
function buildGraph(checkpointer: any) {
  async function draft(state: typeof MessagesAnnotation.State) {
    return { messages: [new AIMessage(`draft saw ${state.messages.length} messages`)] };
  }
  async function finalize(state: typeof MessagesAnnotation.State) {
    return { messages: [new HumanMessage('done')] };
  }
  return new StateGraph(MessagesAnnotation)
    .addNode('draft', draft)
    .addNode('finalize', finalize)
    .addEdge(START, 'draft')
    .addEdge('draft', 'finalize')
    .addEdge('finalize', END)
    .compile({ checkpointer });
}

describe('createD1Checkpointer', () => {
  test('getTuple returns the saved checkpoint round-tripped', async () => {
    const { db, rows } = sharedFakeDb();
    const graph = buildGraph(createD1Checkpointer(db as any));
    await graph.invoke({ messages: [new HumanMessage('hello')] }, { configurable: { thread_id: 't1' } });

    expect(rows.length).toBeGreaterThanOrEqual(1);
    const saver = createD1Checkpointer(db as any);
    const tuple = await saver.getTuple({ configurable: { thread_id: 't1' } });
    expect(tuple).toBeTruthy();
    expect(tuple?.checkpoint).toBeTruthy();
    expect(tuple?.config?.configurable?.thread_id).toBe('t1');
  });

  test('a second isolate resumes conversation history from D1', async () => {
    const { db } = sharedFakeDb();

    const graphA = buildGraph(createD1Checkpointer(db as any));
    const first = await graphA.invoke({ messages: [new HumanMessage('first message')] }, { configurable: { thread_id: 't1' } });

    const graphB = buildGraph(createD1Checkpointer(db as any));
    const second = await graphB.invoke({ messages: [new HumanMessage('second message')] }, { configurable: { thread_id: 't1' } });

    expect(first.messages.length).toBe(3); // input + draft reply + finalize marker
    expect(second.messages.length).toBeGreaterThan(first.messages.length);
  });

  test('different threads keep independent histories', async () => {
    const { db } = sharedFakeDb();
    const graphA = buildGraph(createD1Checkpointer(db as any));
    await graphA.invoke({ messages: [new HumanMessage('thread one')] }, { configurable: { thread_id: 't1' } });
    await graphA.invoke({ messages: [new HumanMessage('thread two')] }, { configurable: { thread_id: 't2' } });

    const graphB = buildGraph(createD1Checkpointer(db as any));
    const resumedT2 = await graphB.invoke({ messages: [new HumanMessage('still thread two')] }, { configurable: { thread_id: 't2' } });
    expect(resumedT2.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('thread two'))).toBe(true);
  });

  test('checkpoints are trimmed to the newest few per thread (retention)', async () => {
    const { db, rows } = sharedFakeDb();
    const graph = buildGraph(createD1Checkpointer(db as any));

    for (let i = 0; i < 6; i++) {
      await graph.invoke({ messages: [new HumanMessage(`turn ${i}`)] }, { configurable: { thread_id: 't1' } });
    }

    const t1Rows = rows.filter((r: any) => r.thread_id === 't1');
    expect(t1Rows.length).toBeLessThanOrEqual(3);
  });

  test('stale threads are swept away on retention sweep', async () => {
    const { db, threads } = sharedFakeDb();
    const saver = createD1Checkpointer(db as any);
    const graph = buildGraph(saver);
    await graph.invoke({ messages: [new HumanMessage('once upon a time')] }, { configurable: { thread_id: 'old' } });

    // mark the thread as last active 30 days ago, then sweep with a 7-day TTL
    threads.set('old', Date.now() - 30 * 24 * 60 * 60 * 1000);
    const removed = await (saver as any).sweepOldThreads(7 * 24 * 60 * 60 * 1000);

    expect(removed).toBeGreaterThan(0);
    const tuple = await saver.getTuple({ configurable: { thread_id: 'old' } });
    expect(tuple).toBeUndefined();
  });
});