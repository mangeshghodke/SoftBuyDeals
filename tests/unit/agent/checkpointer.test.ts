import { describe, expect, test } from 'vitest';
import { StateGraph, START, END, MessagesAnnotation } from '@langchain/langgraph';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { createD1Checkpointer } from '../../../src/lib/agent/checkpointer';

/**
 * Fake D1 understanding ONLY the SQL createD1Checkpointer issues: CREATE TABLE
 * bootstrap, checkpoint upsert/select, writes upsert/select. Two checkpointer
 * instances over the SAME rows object simulate two different isolates/requests
 * sharing D1.
 */
function sharedFakeDb() {
  const rows: Array<Record<string, unknown>> = [];
  const writes: Array<Record<string, unknown>> = [];
  return {
    rows,
    db: {
      prepare(sql: string) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                if (/^CREATE TABLE/.test(norm)) return { success: true };
                if (/^INSERT OR REPLACE INTO langgraph_checkpoints/.test(norm)) {
                  const [threadId, , checkpointId, checkpointJson, metadataJson] = args;
                  const existing = rows.find((r) => r.thread_id === threadId && r.checkpoint_id === checkpointId);
                  if (existing) Object.assign(existing, { checkpoint_json: checkpointJson, metadata_json: metadataJson });
                  else rows.push({ thread_id: threadId, checkpoint_id: checkpointId, checkpoint_json: checkpointJson, metadata_json: metadataJson });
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
                throw new Error(`unexpected writes insert: ${sql}`);
                throw new Error(`unexpected run(): ${sql}`);
              },
              async first() {
                if (/SELECT .* FROM langgraph_checkpoints WHERE thread_id = \? ORDER BY rowid DESC LIMIT 1/.test(norm)) {
                  const threadId = args[0];
                  return [...rows].reverse().find((r) => r.thread_id === threadId) ?? null;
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
});