import { BaseCheckpointSaver, MemorySaver } from '@langchain/langgraph';
import type { Checkpoint, CheckpointMetadata, CheckpointTuple, PendingWrite } from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { D1Like } from './tools';

/** Keep only the newest few checkpoints per thread — each row carries the whole
 * serialized message list, so unbounded retention grows quadratically. */
const MAX_CHECKPOINTS_PER_THREAD = 3;
/** Threads quiet for this long are swept (every visitor's transcript is not kept forever). */
const THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Persists LangGraph checkpoints to D1 so a conversation survives worker
 * restarts and different isolates — the difference between a real memoryful
 * agent and a stateless one-shot call. One row per checkpoint, newest wins.
 *
 * Serialization reuses LangGraph's own serde (borrowed off a MemorySaver): the
 * checkpoint object becomes [type, bytes]; D1 stores the type and base64 bytes.
 */
export function createD1Checkpointer(db: D1Like): BaseCheckpointSaver {
  const serde = new MemorySaver().serde;
  return new D1CheckpointSaver(db, serde);
}

/**
 * DDL runs at most once per isolate (same pattern as budget.ts / rate-limit.ts)
 * — not on every single checkpoint write.
 */
let _tableEnsured = false;

class D1CheckpointSaver extends BaseCheckpointSaver {
  private ensured = false;

  constructor(
    private readonly db: D1Like,
    private readonly serde: any,
  ) {
    super();
  }

  private async ensureTable() {
    if (this.ensured) return;
    await this.db.prepare(`CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      )`).bind().run();
    await this.db.prepare(`CREATE TABLE IF NOT EXISTS langgraph_writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      )`).bind().run();
    await this.db.prepare(`CREATE TABLE IF NOT EXISTS langgraph_threads (
        thread_id TEXT PRIMARY KEY,
        last_activity INTEGER NOT NULL
      )`).bind().run();
    this.ensured = true;
    _tableEnsured = true;
  }

  private threadId(config?: RunnableConfig): string {
    return String(config?.configurable?.thread_id ?? '');
  }

  private ns(config?: RunnableConfig): string {
    return String(config?.configurable?.checkpoint_ns ?? '');
  }

  private async encode(obj: unknown): Promise<{ type: string; data: string }> {
    const [type, bytes] = await this.serde.dumpsTyped(obj);
    return { type, data: Buffer.from(bytes).toString('base64') };
  }

  private async decode(type: string, data: string): Promise<any> {
    return this.serde.loadsTyped(type, new Uint8Array(Buffer.from(data, 'base64')));
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    await this.ensureTable();
    const threadId = this.threadId(config);
    const ns = this.ns(config);
    const { type, data } = await this.encode(checkpoint);
    const meta = await this.encode(metadata ?? {});

    await this.db.prepare(`INSERT OR REPLACE INTO langgraph_checkpoints
        (thread_id, checkpoint_ns, checkpoint_id, checkpoint_json, metadata_json)
        VALUES (?, ?, ?, ?, ?)`)
      .bind(threadId, ns, checkpoint.id, JSON.stringify({ type, data }), JSON.stringify(meta))
      .run();

    // Track activity + trim retention on this thread.
    await this.db.prepare('INSERT OR REPLACE INTO langgraph_threads (thread_id, last_activity) VALUES (?, ?)')
      .bind(threadId, Date.now()).run();
    await this.db.prepare(`DELETE FROM langgraph_checkpoints WHERE thread_id = ? AND checkpoint_id NOT IN
        (SELECT checkpoint_id FROM langgraph_checkpoints WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?)`)
      .bind(threadId, threadId, MAX_CHECKPOINTS_PER_THREAD).run();
    await this.db.prepare(`DELETE FROM langgraph_writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id NOT IN
        (SELECT checkpoint_id FROM langgraph_checkpoints WHERE thread_id = ?)`)
      .bind(threadId, ns, threadId).run();

    // Opportunistic global sweep (~1% of puts) — stale threads leave D1 for good.
    if (Math.random() < 0.01) {
      await this.sweepOldThreads(THREAD_TTL_MS);
    }

    return { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void> {
    await this.ensureTable();
    const threadId = this.threadId(config);
    const ns = this.ns(config);
    const checkpointId = String(config?.configurable?.checkpoint_id ?? '');

    for (let i = 0; i < writes.length; i++) {
      const [channel, value] = writes[i];
      const encoded = await this.encode(value);
      await this.db.prepare(`INSERT OR REPLACE INTO langgraph_writes
          (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(threadId, ns, checkpointId, taskId, i, String(channel), JSON.stringify(encoded))
        .run();
    }
  }

  /** Deletes threads (and all their checkpoints/writes) quiet for longer than ttlMs. */
  async sweepOldThreads(ttlMs: number): Promise<number> {
    await this.ensureTable();
    const cutoff = Date.now() - ttlMs;
    const { results: stale } = await this.db
      .prepare('SELECT thread_id FROM langgraph_threads WHERE last_activity < ?')
      .bind(cutoff)
      .all();
    for (const row of stale ?? []) {
      const threadId = String(row.thread_id);
      await this.db.prepare('DELETE FROM langgraph_checkpoints WHERE thread_id = ?').bind(threadId).run();
      await this.db.prepare('DELETE FROM langgraph_writes WHERE thread_id = ?').bind(threadId).run();
      await this.db.prepare('DELETE FROM langgraph_threads WHERE thread_id = ?').bind(threadId).run();
    }
    return (stale ?? []).length;
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    await this.ensureTable();
    const threadId = this.threadId(config);
    const ns = this.ns(config);
    const requestedId = config?.configurable?.checkpoint_id as string | undefined;

    // Exact checkpoint requested (resume/fork) vs. latest for the thread.
    const row = requestedId
      ? await this.db
          .prepare('SELECT checkpoint_json, metadata_json FROM langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?')
          .bind(threadId, ns, requestedId)
          .first()
      : await this.db
          .prepare('SELECT checkpoint_json, metadata_json FROM langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY rowid DESC LIMIT 1')
          .bind(threadId, ns)
          .first();

    if (!row) return undefined;

    const { type, data } = JSON.parse(row.checkpoint_json as string);
    const checkpoint = await this.decode(type, data);
    const metaParsed = JSON.parse(row.metadata_json as string);
    const metadata = await this.decode(metaParsed.type, metaParsed.data);

    // Pending writes for THIS checkpoint only — the loop expects the
    // [taskId, channel, value] tuple shape LangGraph's MemorySaver returns.
    const writeRows = await this.db
      .prepare('SELECT task_id, channel, value_json FROM langgraph_writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? ORDER BY idx ASC')
      .bind(threadId, ns, checkpoint.id)
      .all();

    const pendingWrites: Array<[string, string, unknown]> = [];
    for (const w of writeRows.results || []) {
      const parsed = JSON.parse(w.value_json as string);
      pendingWrites.push([w.task_id as string, w.channel as string, await this.decode(parsed.type, parsed.data)]);
    }

    return {
      config: {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: ns,
          checkpoint_id: checkpoint.id,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
    };
  }

  async *list(config: RunnableConfig): AsyncGenerator<CheckpointTuple> {
    const threadId = this.threadId(config);
    const ns = this.ns(config);
    const { results } = await this.db
      .prepare('SELECT checkpoint_json, metadata_json FROM langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY rowid DESC')
      .bind(threadId, ns)
      .all();

    for (const row of results || []) {
      const { type, data } = JSON.parse(row.checkpoint_json as string);
      const checkpoint = await this.decode(type, data);
      const metaParsed = JSON.parse(row.metadata_json as string);
      const metadata = await this.decode(metaParsed.type, metaParsed.data);
      yield {
        config: { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id } },
        checkpoint,
        metadata,
        pendingWrites: [],
      };
    }
  }
}