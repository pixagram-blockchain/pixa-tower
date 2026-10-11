// The scanner's work loop, independent of the Durable Object so it can be tested and replayed.
// Only irreversible blocks are ingested, in order. Events and the cursor are committed in one batch,
// so a crash can repeat a range but never skip or double-count one.

import type { TowerConfig } from "./config";
import { parseRange } from "./parser";
import type { ChainClient, RawBlock, RawVop } from "./rpc";
import { compact, first, replaySafe, type Stmt } from "./sql";
import { chainTime } from "./time";

export interface IngestOptions {
  maxBlocks?: number;
  maxStatements?: number;
  batch?: number; // starting batch size (adaptive in backfill)
  archive?: (from: number, to: number, blocks: RawBlock[], vops: RawVop[]) => Promise<void>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Re-ingest [from, to] without touching the cursor (admin replay). */
  replay?: { from: number; to: number };
  deadlineMs?: number;
  /** Called after each committed range with its last block. */
  onCommit?: (to: number) => Promise<void>;
}

export interface IngestResult {
  mode: "idle" | "live" | "backfill" | "replay";
  from: number | null;
  to: number | null;
  blocks: number;
  ops: number;
  vops: number;
  statements: number;
  lib: number;
  head: number;
  cursor: number;
  lag: number;
  nextBatch: number;
  ms: number;
  node: string;
  unknown: Record<string, number>;
}

const TARGET_BYTES = 8 * 1024 * 1024;

export async function getCursor(db: D1Database, cfg: TowerConfig): Promise<{ block: number; block_ts: number | null }> {
  const r = await first<{ block: number; block_ts: number | null }>(db, `SELECT block, block_ts FROM cursor WHERE name = 'scanner'`);
  return r ?? { block: cfg.startBlock - 1, block_ts: null };
}

export async function setCursor(db: D1Database, block: number, blockTs: number | null) {
  await db
    .prepare(
      `INSERT INTO cursor (name, block, block_ts, updated_at) VALUES ('scanner', ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET block = excluded.block, block_ts = excluded.block_ts, updated_at = excluded.updated_at`,
    )
    .bind(block, blockTs, Math.floor(Date.now() / 1000))
    .run();
}

function cursorStmt(block: number, blockTs: number): Stmt {
  return {
    sql: `INSERT INTO cursor (name, block, block_ts, updated_at) VALUES ('scanner', ?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET block = excluded.block, block_ts = excluded.block_ts, updated_at = excluded.updated_at`,
    params: [block, blockTs, Math.floor(Date.now() / 1000)],
  };
}

/** The last block this parser committed (with the cursor): a cursor beyond it was moved by another version. */
function parsedToStmt(block: number): Stmt {
  return {
    sql: `INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('parsed_to', ?, ?)
          ON CONFLICT(job) DO UPDATE SET last_bucket = excluded.last_bucket, updated_at = excluded.updated_at`,
    params: [block, Math.floor(Date.now() / 1000)],
  };
}

export async function ingest(db: D1Database, client: ChainClient, cfg: TowerConfig, opts: IngestOptions = {}): Promise<IngestResult> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const deadline = started + (opts.deadlineMs ?? 20_000);
  const dgp = await client.getDynamicGlobalProperties();
  const lib = Number(dgp.last_irreversible_block_num);
  const head = Number(dgp.head_block_number);

  let cursor: number;
  let stopAt: number;
  let mode: IngestResult["mode"];
  if (opts.replay) {
    cursor = opts.replay.from - 1;
    stopAt = Math.min(opts.replay.to, lib);
    mode = "replay";
  } else {
    cursor = (await getCursor(db, cfg)).block;
    stopAt = lib;
    mode = lib - cursor > 100 ? "backfill" : "live";
  }

  const result: IngestResult = {
    mode: cursor >= stopAt ? "idle" : mode, from: null, to: null, blocks: 0, ops: 0, vops: 0, statements: 0,
    lib, head, cursor, lag: Math.max(0, lib - cursor), nextBatch: opts.batch ?? (mode === "backfill" ? cfg.backfillBatch : cfg.liveBatch),
    ms: 0, node: "", unknown: {},
  };
  if (cursor >= stopAt) {
    result.ms = Date.now() - started;
    return result;
  }

  let batch = Math.max(1, result.nextBatch);
  const maxBatch = mode === "backfill" || mode === "replay" ? Math.max(cfg.backfillBatch, batch) : Math.max(cfg.liveBatch, batch);
  const maxBlocks = opts.maxBlocks ?? cfg.maxBlocksPerTick;
  const maxStatements = opts.maxStatements ?? 5000;

  while (cursor < stopAt && result.blocks < maxBlocks && result.statements < maxStatements && Date.now() < deadline) {
    const from = cursor + 1;
    const count = Math.min(batch, stopAt - cursor, maxBlocks - result.blocks);
    const { blocks, bytes, node } = await client.getBlockRange(from, count);
    if (blocks.length === 0) break;
    const to = from + blocks.length - 1;
    result.node = node;

    // Adapt the batch to keep responses near the target size (artworks can be large).
    const perBlock = bytes / blocks.length;
    if (bytes > TARGET_BYTES && batch > 1) batch = Math.max(1, Math.floor(batch / 2));
    else if (bytes < TARGET_BYTES / 4 && batch < maxBatch) batch = Math.min(maxBatch, Math.max(batch + 1, Math.floor(TARGET_BYTES / Math.max(perBlock, 1) / 2)));

    // Two nodes must agree on the last block of the range.
    if (cfg.verifySecondNode && client.nodeCount > 1) {
      const other = await client.getBlockHeaderId(to, node).catch(() => null);
      const mine = blocks[blocks.length - 1].block_id;
      if (other && mine && other !== mine) {
        client.demote(node, `block ${to} id mismatch`);
        throw new Error(`block ${to}: ${node} says ${mine}, another node says ${other}`);
      }
    }

    const vops = await client.getVirtualOps(from, to + 1);
    const parsed = await parseRange(blocks, from, vops, cfg);
    const stmts = compact(mode === "replay" ? replaySafe(parsed.stmts.items) : parsed.stmts.items);
    const lastTs = chainTime(blocks[blocks.length - 1].timestamp);
    if (mode !== "replay") stmts.push(cursorStmt(to, lastTs), parsedToStmt(to));
    await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...s.params)));
    if (opts.onCommit) await opts.onCommit(to);

    if (opts.archive) {
      await opts.archive(from, to, blocks, vops).catch((e) => log("archive_failed", { from, to, error: String(e) }));
    }

    cursor = to;
    result.from ??= from;
    result.to = to;
    result.blocks += blocks.length;
    result.ops += parsed.stats.ops;
    result.vops += parsed.stats.vops;
    result.statements += stmts.length;
    for (const [k, v] of Object.entries(parsed.stats.unknown)) result.unknown[k] = (result.unknown[k] ?? 0) + v;
    log("ingested", { from, to, blocks: blocks.length, ops: parsed.stats.ops, vops: parsed.stats.vops, statements: stmts.length, bytes, node, batch });
  }

  result.cursor = cursor;
  result.lag = Math.max(0, lib - cursor);
  result.nextBatch = batch;
  result.ms = Date.now() - started;
  return result;
}

// ------------------------------------------------------------------ catch-up replay
//
// A migration that makes the parser record more asks for the blocks read before it to be read again: it stores
// replay_next (first block) and replay_to (the cursor then) in rollup_state. The scanner replays a range after
// each live tick that leaves it caught up, with replay-safe statements only (events, never current-state tables),
// so live data stays exact meanwhile. When the replay reaches replay_to, the rollup and history states are reset
// and recompute everything from the first block with the complete events.

async function stateOf(db: D1Database, job: string): Promise<{ last_bucket: number; updated_at: number | null } | null> {
  return first<{ last_bucket: number; updated_at: number | null }>(db, `SELECT last_bucket, updated_at FROM rollup_state WHERE job = ?`, job);
}

async function putState(db: D1Database, job: string, value: number) {
  await db
    .prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET last_bucket = excluded.last_bucket, updated_at = excluded.updated_at`)
    .bind(job, value, Math.floor(Date.now() / 1000))
    .run();
}

/** True while older blocks are being re-read or the rebuild that follows has not started: event-based jobs wait. */
export async function replayPending(db: D1Database): Promise<boolean> {
  const r = await first(db, `SELECT 1 AS x FROM rollup_state WHERE job IN ('replay_to','replay_done') LIMIT 1`);
  return !!r;
}

/**
 * Blocks committed by another parser version (an older deploy, a rollback) since this one last ran are re-read:
 * extend the replay over them. Called once when the scanner starts, before its first tick.
 */
export async function replayGap(db: D1Database, cfg: TowerConfig): Promise<{ from: number; to: number } | null> {
  const parsed = await stateOf(db, "parsed_to");
  const cursor = (await getCursor(db, cfg)).block;
  if (!parsed || cursor <= parsed.last_bucket) return null;
  const next = await stateOf(db, "replay_next");
  const to = await stateOf(db, "replay_to");
  await putState(db, "replay_next", Math.min(next?.last_bucket ?? Infinity, parsed.last_bucket + 1));
  await putState(db, "replay_to", Math.max(to?.last_bucket ?? 0, cursor));
  return { from: parsed.last_bucket + 1, to: cursor };
}

export interface ReplayStep {
  pending: boolean;
  done?: boolean;
  waiting?: boolean;
  from?: number | null;
  to?: number | null;
  blocks?: number;
  remaining?: number;
  error?: string;
}

/**
 * One step of the replay. Progress is saved after every committed range. A failure halves the batch; a step that
 * failed before committing anything also backs off (30 s doubling to 10 minutes, counted from the failure) and,
 * after 5 such steps in a row, raises an amber alert. Failures are returned, not thrown. When the end is reached
 * it only marks the replay done: the job runner applies the reset (applyReplayReset) when no job is running.
 */
export async function replayStep(
  db: D1Database, client: ChainClient, cfg: TowerConfig, opts: { maxBlocks?: number; deadlineMs?: number; log?: IngestOptions["log"] } = {},
): Promise<ReplayStep> {
  const next = await stateOf(db, "replay_next");
  const target = await stateOf(db, "replay_to");
  if (!next || !target) return { pending: false };
  const now = Math.floor(Date.now() / 1000);
  const retryAt = await stateOf(db, "replay_retry_at");
  if (retryAt && retryAt.last_bucket > now) return { pending: true, waiting: true };
  let to = target.last_bucket;
  if (!target.updated_at) {
    // First sight after the migration: the old parser may have read a few more blocks before this code started.
    to = Math.max(to, (await getCursor(db, cfg)).block);
    await putState(db, "replay_to", to);
  }
  const from = Math.max(next.last_bucket, cfg.startBlock);
  let reached = from - 1;
  let blocks = 0;
  const batch = (await stateOf(db, "replay_batch"))?.last_bucket ?? cfg.backfillBatch;
  if (from <= to) {
    try {
      const r = await ingest(db, client, cfg, {
        replay: { from, to }, batch, maxBlocks: opts.maxBlocks ?? cfg.maxBlocksPerTick, deadlineMs: opts.deadlineMs ?? 15_000, log: opts.log,
        onCommit: async (end) => {
          reached = end;
          await putState(db, "replay_next", end + 1);
        },
      });
      blocks = r.blocks;
      // A node that returns nothing for an old range (a pruned block log) counts as a failure, so it backs off.
      if (r.blocks === 0 && reached < to) throw new Error(`no blocks returned for ${from}-${to}`);
      await putState(db, "replay_batch", Math.max(1, r.nextBatch));
      await db.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_errors','replay_retry_at')`).run();
    } catch (e) {
      const message = String((e as Error).message ?? e).slice(0, 500);
      try {
        await putState(db, "replay_batch", Math.max(1, Math.floor(batch / 2)));
        if (reached >= from) {
          // Some ranges went through: not stuck, so no backoff and no alert. The smaller batch may be enough.
          await db.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_errors','replay_retry_at')`).run();
        } else {
          const errors = ((await stateOf(db, "replay_errors"))?.last_bucket ?? 0) + 1;
          const failedAt = Math.floor(Date.now() / 1000);
          await putState(db, "replay_errors", errors);
          await putState(db, "replay_retry_at", failedAt + Math.min(600, 30 * 2 ** (errors - 1)));
          if (errors >= 5) {
            // One event per block it is stuck at, all under one alert.
            await db.prepare(`INSERT OR IGNORE INTO invariant_events (block, pos, ts, kind, severity, subject, detail) VALUES (?, 0, ?, 'replay_stalled', 'amber', NULL, ?)`)
              .bind(reached + 1, failedAt, JSON.stringify({ errors, error: message, remaining: to - reached })).run();
          }
        }
      } catch {
        // The database itself failing: nothing more to record; the next step tries again.
      }
      return { pending: true, from, to: reached, blocks, remaining: to - reached, error: message };
    }
  }
  if (reached >= to) {
    await db.batch([
      db.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_next','replay_to','replay_batch','replay_errors','replay_retry_at')`),
      db.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_done', ?, ?) ON CONFLICT(job) DO UPDATE SET last_bucket = excluded.last_bucket`).bind(reached, now),
    ]);
    return { pending: false, done: true, from, to: reached, blocks, remaining: 0 };
  }
  return { pending: true, from, to: reached, blocks, remaining: to - reached };
}

/**
 * After a replay: rebuild rollups, account history and missing reports from the first block. Called by the job
 * runner before it runs anything, so no job can write a state back while it is being reset.
 */
export async function applyReplayReset(db: D1Database): Promise<boolean> {
  if (!(await first(db, `SELECT 1 AS x FROM rollup_state WHERE job = 'replay_done'`))) return false;
  await db.batch([
    // While the replay ran, every witness parameter set was logged (live blocks were compared with an incomplete
    // history): take each one's previous value from the complete log, then drop those that changed nothing.
    db.prepare(
      `UPDATE witness_events SET old_value = (SELECT p.new_value FROM witness_events p WHERE p.witness = witness_events.witness AND p.field = witness_events.field
         AND (p.block < witness_events.block OR (p.block = witness_events.block AND p.pos < witness_events.pos)) ORDER BY p.block DESC, p.pos DESC LIMIT 1)
       WHERE field NOT LIKE 'proxy:%'`,
    ),
    db.prepare(`DELETE FROM witness_events WHERE old_value IS NOT NULL AND old_value = new_value AND field NOT LIKE 'proxy:%'`),
    db.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_done','hour','day','history_hour','reports_day')`),
  ]);
  return true;
}
