// Rollup engine: turns event tables into metric_rollup rows.
// Every step recomputes whole buckets, so it can be re-run at any time. D1 bills every row written and every
// row scanned, and an open bucket is recomputed every few minutes, so:
//   - a bucket is written as a difference: rows that did not change are not written again, and only rows the
//     metric no longer produces are deleted;
//   - metrics that follow exactly from rows already stored are derived from them instead of scanning the
//     event tables of the whole period again (see deriveBlockRanges);
//   - the open week, month and year are refreshed once an hour (runHourly's `coarseEvery`), the open hour and
//     day on every run.

import type { TowerConfig } from "./config";
import { gini, median, nakamoto, PXP_BUCKETS, pxpBucket, topShare } from "./formulas";
import { METRICS, METRIC_BY_ID, type MetricDef } from "./metrics";
import { pixaEq, pricesAt, vestsRatio } from "./prices";
import { all, first, type Stmt } from "./sql";
import { DAILY_STATS, REFRESHED_DAILY } from "./stats";
import { bucketEnd, bucketStart, DAY, type Grain, HOUR } from "./time";

export interface MetricRow {
  metric: string;
  grain: Grain;
  dim: string;
  bucket: number;
  value: number | null;
  extra?: unknown;
}

const nowSec = () => Math.floor(Date.now() / 1000);

const cleanValue = (v: number | null | undefined): number | null => (v === null || v === undefined || !Number.isFinite(v) ? null : v);
const extraText = (e: unknown): string | null => (e === undefined || e === null ? null : typeof e === "string" ? e : JSON.stringify(e));
const versionOf = (metric: string) => METRIC_BY_ID.get(metric)?.version ?? 1;

/**
 * Upserts that leave a row alone when its value, extra and definition version are what is stored already: an
 * unchanged row costs no write. `computed_at` is therefore the time the row last changed.
 */
function upsertRows(rows: MetricRow[], computedAt: number): Stmt[] {
  return rows.map((r) => ({
    sql: `INSERT INTO metric_rollup (metric, grain, dim, bucket, value, extra, def_version, computed_at) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(metric, grain, dim, bucket) DO UPDATE SET value=excluded.value, extra=excluded.extra,
            def_version=excluded.def_version, computed_at=excluded.computed_at
          WHERE metric_rollup.value IS NOT excluded.value OR metric_rollup.extra IS NOT excluded.extra
            OR metric_rollup.def_version IS NOT excluded.def_version`,
    params: [r.metric, r.grain, r.dim ?? "", r.bucket, cleanValue(r.value), extraText(r.extra), versionOf(r.metric), computedAt],
  }));
}

async function batch(db: D1Database, stmts: Stmt[], size = 400) {
  for (let i = 0; i < stmts.length; i += size) {
    await db.batch(stmts.slice(i, i + size).map((s) => db.prepare(s.sql).bind(...s.params)));
  }
}

/** Metric ids are constants of the catalogue ([a-z0-9_]): safe to inline, which keeps bound parameters under D1's limit. */
const idList = (ids: string[]) => ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");

/**
 * Make one bucket of some metrics hold exactly `rows`. The rows stored are read first (one index range, the
 * bucket's own rows), then only the differences are written: new and changed rows are upserted, rows the
 * metrics no longer produce are deleted, and rows that are the same are left alone.
 */
async function syncBucket(db: D1Database, metrics: string[], grain: Grain, bucket: number, rows: MetricRow[]) {
  if (metrics.length === 0) return;
  const stored = await all<{ metric: string; dim: string; value: number | null; extra: string | null; def_version: number }>(
    db,
    `SELECT metric, dim, value, extra, def_version FROM metric_rollup INDEXED BY metric_rollup_bucket
     WHERE grain = ? AND bucket = ? AND metric IN (${idList(metrics)})`,
    grain, bucket,
  );
  const key = (metric: string, dim: string) => `${metric}\u0000${dim}`;
  const before = new Map(stored.map((r) => [key(r.metric, r.dim), r]));
  const wanted = new Set<string>();
  const changed: MetricRow[] = [];
  for (const r of rows) {
    const k = key(r.metric, r.dim ?? "");
    wanted.add(k);
    const old = before.get(k);
    if (old && old.value === cleanValue(r.value) && old.extra === extraText(r.extra) && old.def_version === versionOf(r.metric)) continue;
    changed.push(r);
  }
  const stmts: Stmt[] = stored
    .filter((r) => !wanted.has(key(r.metric, r.dim)))
    .map((r) => ({ sql: `DELETE FROM metric_rollup WHERE metric = ? AND grain = ? AND dim = ? AND bucket = ?`, params: [r.metric, grain, r.dim, bucket] }));
  stmts.push(...upsertRows(changed, nowSec()));
  await batch(db, stmts);
}

/** Write rows for one metric bucket, replacing whatever was there. */
export async function replaceBucket(db: D1Database, metric: string, grain: Grain, bucket: number, rows: Omit<MetricRow, "metric" | "grain" | "bucket">[]) {
  await syncBucket(db, [metric], grain, bucket, rows.map((r) => ({ ...r, metric, grain, bucket })));
}

/** Upsert gauge values into the current bucket of each of the metric's grains (last value wins). */
export function gaugeStmts(metric: string, ts: number, rows: { dim?: string; value: number | null; extra?: unknown }[]): Stmt[] {
  const def = METRIC_BY_ID.get(metric);
  if (!def) throw new Error(`unknown metric ${metric}`);
  const out: MetricRow[] = [];
  for (const grain of def.grains) {
    for (const r of rows) out.push({ metric, grain, dim: r.dim ?? "", bucket: bucketStart(ts, grain), value: r.value, extra: r.extra });
  }
  return upsertRows(out, ts);
}

export async function syncMetricDefs(db: D1Database) {
  await batch(
    db,
    METRICS.map((m) => ({
      sql: `INSERT INTO metric_defs (metric, title, unit, section, grains, kind, description, def_version) VALUES (?,?,?,?,?,?,?,?)
            ON CONFLICT(metric) DO UPDATE SET title=excluded.title, unit=excluded.unit, section=excluded.section, grains=excluded.grains,
              kind=excluded.kind, description=excluded.description, def_version=excluded.def_version
            WHERE metric_defs.title IS NOT excluded.title OR metric_defs.unit IS NOT excluded.unit OR metric_defs.section IS NOT excluded.section
              OR metric_defs.grains IS NOT excluded.grains OR metric_defs.kind IS NOT excluded.kind
              OR metric_defs.description IS NOT excluded.description OR metric_defs.def_version IS NOT excluded.def_version`,
      params: [m.id, m.title, m.unit, m.section, m.grains.join(","), m.kind, m.description, m.version],
    })),
  );
}

// ------------------------------------------------------------------ SQL metrics

function sqlFor(def: MetricDef, cfg: TowerConfig): string | null {
  if (def.id === "exchange_inflow") {
    if (cfg.exchangeAccounts.size === 0) return null;
    const list = [...cfg.exchangeAccounts].map((a) => `'${a.replace(/'/g, "''")}'`).join(",");
    return `SELECT '' AS dim, COALESCE(SUM(amount), 0) / 1e3 AS value FROM transfers WHERE receiver IN (${list}) AND asset IN ('PIXA','PXS') AND ts >= ?1 AND ts < ?2
            UNION ALL SELECT receiver, SUM(amount) / 1e3 FROM transfers WHERE receiver IN (${list}) AND asset IN ('PIXA','PXS') AND ts >= ?1 AND ts < ?2 GROUP BY receiver`;
  }
  if (def.id === "exchange_netflow") {
    if (cfg.exchangeAccounts.size === 0) return null;
    const list = [...cfg.exchangeAccounts].map((a) => `'${a.replace(/'/g, "''")}'`).join(",");
    const net = (asset: string) =>
      `(COALESCE(SUM(CASE WHEN receiver IN (${list}) THEN amount ELSE 0 END), 0) - COALESCE(SUM(CASE WHEN sender IN (${list}) THEN amount ELSE 0 END), 0)) / 1e3 AS value
       FROM transfers WHERE asset = '${asset}' AND op IN ('transfer','fill_recurrent_transfer') AND (receiver IN (${list}) OR sender IN (${list})) AND ts >= ?1 AND ts < ?2`;
    return `SELECT 'pixa' AS dim, ${net("PIXA")} UNION ALL SELECT 'pxs', ${net("PXS")}`;
  }
  if (def.id === "dpf_paid") {
    // '' = paid out to receivers other than the fund; payments to the fund are the return proposal's.
    const fund = `'${cfg.dpfAccount.replace(/'/g, "''")}'`;
    return `SELECT '' AS dim, COALESCE(SUM(pxs), 0) / 1e3 AS value FROM rewards WHERE type = 'dpf' AND account <> ${fund} AND ts >= ?1 AND ts < ?2
            UNION ALL SELECT account, SUM(pxs) / 1e3 FROM rewards WHERE type = 'dpf' AND ts >= ?1 AND ts < ?2 GROUP BY account`;
  }
  return def.sql ?? null;
}

async function runSqlMetrics(db: D1Database, cfg: TowerConfig, defs: MetricDef[], grain: Grain, bucket: number): Promise<MetricRow[]> {
  const end = bucketEnd(bucket, grain);
  const runnable = defs.map((d) => ({ d, sql: sqlFor(d, cfg) })).filter((x) => x.sql);
  if (runnable.length === 0) return [];
  const res = await db.batch(runnable.map((x) => db.prepare(x.sql!).bind(bucket, end)));
  const rows: MetricRow[] = [];
  res.forEach((r, i) => {
    const def = runnable[i].d;
    const seen = new Set<string>();
    for (const row of (r.results ?? []) as { dim: string | null; value: number | null; extra?: string | null }[]) {
      const dim = row.dim ?? "";
      if (seen.has(dim)) continue;
      seen.add(dim);
      if (row.value === null && def.kind === "counter") continue;
      rows.push({ metric: def.id, grain, dim, bucket, value: row.value, extra: row.extra ?? undefined });
    }
    // Counters with no events still record 0 for the total, so charts show a flat line, not a gap.
    if (def.kind === "counter" && !seen.has("") && !def.noTotal) {
      rows.push({ metric: def.id, grain, dim: "", bucket, value: 0 });
    }
  });
  return rows;
}

async function writeBuckets(db: D1Database, rows: MetricRow[], defs: MetricDef[], grain: Grain, bucket: number) {
  await syncBucket(db, defs.map((d) => d.id), grain, bucket, rows);
}

/** Counters at hour grain + range metrics at hour grain, for one hour. */
export async function computeHour(db: D1Database, cfg: TowerConfig, hour: number) {
  const defs = METRICS.filter((m) => (m.kind === "counter" || m.kind === "range") && m.grains.includes("hour"));
  const rows = await runSqlMetrics(db, cfg, defs, "hour", hour);
  await writeBuckets(db, rows, defs, "hour", hour);
}

// ------------------------------------------------------------------ range metrics derived from stored rows

/**
 * Range metrics over the `blocks` table. Above the hour they follow exactly from rows already stored: the
 * bucket's own counters (transactions, blocks, bytes, missed blocks, each the sum of its hours) and, for the
 * peaks, the peaks of the buckets inside it. Scanning the blocks again would read every block of the period,
 * about 860,000 for a month, on every refresh of the open bucket.
 */
const BLOCK_RANGES = ["tps", "tx_per_block", "block_utilization", "block_production"];
const BLOCK_COUNTERS = ["transactions", "blocks_produced", "chain_bytes", "witness_missed_blocks"];
/** The grain whose rows make up a bucket: weeks and months are whole days, a year is whole months. */
const INNER: Record<Exclude<Grain, "hour">, Grain> = { day: "hour", week: "day", month: "day", year: "month" };

async function deriveBlockRanges(db: D1Database, grain: Exclude<Grain, "hour">, bucket: number): Promise<MetricRow[]> {
  const end = bucketEnd(bucket, grain);
  const peak = (metric: string, dim: string) =>
    `SELECT '${metric}' AS metric, MAX(value) AS value FROM metric_rollup WHERE metric = '${metric}' AND grain = ?1 AND dim = '${dim}' AND bucket >= ?2 AND bucket < ?3`;
  const [counters, peaks, size] = await db.batch([
    db.prepare(
      `SELECT metric, dim, value FROM metric_rollup INDEXED BY metric_rollup_bucket WHERE grain = ? AND bucket = ? AND metric IN (${idList(BLOCK_COUNTERS)})`,
    ).bind(grain, bucket),
    db.prepare(`${peak("tps", "peak")} UNION ALL ${peak("tx_per_block", "max")} UNION ALL ${peak("block_utilization", "peak")}`).bind(INNER[grain], bucket, end),
    db.prepare(`SELECT max_block_size FROM chain_snapshots ORDER BY ts DESC LIMIT 1`),
  ]);
  const by = new Map<string, Map<string, number>>(BLOCK_COUNTERS.map((m) => [m, new Map()]));
  for (const r of (counters.results ?? []) as { metric: string; dim: string; value: number | null }[]) by.get(r.metric)?.set(r.dim, r.value ?? 0);
  const total = (metric: string) => by.get(metric)!.get("") ?? 0;
  const top = new Map(((peaks.results ?? []) as { metric: string; value: number | null }[]).map((r) => [r.metric, r.value]));
  // As in the metric's SQL: the latest snapshot's limit, 2 MB before the first snapshot; a zero limit gives no ratio.
  const maxBlockSize = ((size.results ?? [])[0] as { max_block_size: number | null } | undefined)?.max_block_size ?? 2097152;

  const tx = total("transactions");
  const blocks = total("blocks_produced");
  const bytes = total("chain_bytes");
  const missed = total("witness_missed_blocks");
  const row = (metric: string, dim: string, value: number | null, extra?: unknown): MetricRow => ({ metric, grain, dim, bucket, value, extra });
  const share = (p: number, m: number) => ({ value: p + m ? p / (p + m) : null, extra: { produced: p, missed: m } });

  const out: MetricRow[] = [
    row("tps", "avg", tx / (end - bucket)),
    row("tps", "peak", top.get("tps") ?? 0),
    row("tx_per_block", "avg", blocks ? tx / blocks : null),
    row("tx_per_block", "max", top.get("tx_per_block") ?? null),
    row("block_utilization", "avg", blocks && maxBlockSize ? bytes / blocks / maxBlockSize : null),
    row("block_utilization", "peak", top.get("block_utilization") ?? null),
  ];
  const whole = share(blocks, missed);
  out.push(row("block_production", "", whole.value, whole.extra));
  const produced = by.get("blocks_produced")!;
  const missedBy = by.get("witness_missed_blocks")!;
  for (const w of new Set([...produced.keys(), ...missedBy.keys()])) {
    if (w === "") continue;
    const one = share(produced.get(w) ?? 0, missedBy.get(w) ?? 0);
    out.push(row("block_production", w, one.value, one.extra));
  }
  return out;
}

/**
 * Day, week, month or year bucket: counters summed from finer rows (hours; months for a year), range metrics
 * derived from stored rows where they can be (deriveBlockRanges) and run over the whole range otherwise. A
 * year's scanned range metrics read a whole year of events, so they run once a day (runDaily) rather than with
 * every hourly pass: `ranges: false` skips them.
 */
export async function computeAggregate(db: D1Database, cfg: TowerConfig, grain: Exclude<Grain, "hour">, bucket: number, opts: { ranges?: boolean } = {}) {
  const end = bucketEnd(bucket, grain);
  const counters = METRICS.filter((m) => m.kind === "counter" && m.grains.includes(grain));
  const ranges = METRICS.filter((m) => m.kind === "range" && m.grains.includes(grain));
  const source = grain === "year" ? "month" : "hour";
  const ids = idList(counters.map((c) => c.id));
  await batch(db, [
    // Rows whose finer rows are gone (a recompute, a reset): nothing would overwrite them below.
    {
      sql: `DELETE FROM metric_rollup INDEXED BY metric_rollup_bucket WHERE grain = ?1 AND bucket = ?2 AND metric IN (${ids})
            AND NOT EXISTS (SELECT 1 FROM metric_rollup s WHERE s.metric = metric_rollup.metric AND s.grain = '${source}'
              AND s.dim = metric_rollup.dim AND s.bucket >= ?3 AND s.bucket < ?4)`,
      params: [grain, bucket, bucket, end],
    },
    // An open bucket is aggregated again and again: a sum that did not move is not written again.
    {
      sql: `INSERT INTO metric_rollup (metric, grain, dim, bucket, value, extra, def_version, computed_at)
          SELECT metric, ?, dim, ?, SUM(value), NULL, MAX(def_version), ? FROM metric_rollup
          WHERE grain = '${source}' AND bucket >= ? AND bucket < ? AND metric IN (${ids})
          GROUP BY metric, dim
          ON CONFLICT(metric, grain, dim, bucket) DO UPDATE SET value=excluded.value, extra=NULL, def_version=excluded.def_version, computed_at=excluded.computed_at
          WHERE metric_rollup.value IS NOT excluded.value OR metric_rollup.extra IS NOT NULL OR metric_rollup.def_version IS NOT excluded.def_version`,
      params: [grain, bucket, nowSec(), bucket, end],
    },
  ]);
  const derived = ranges.filter((d) => BLOCK_RANGES.includes(d.id));
  if (derived.length) {
    const wanted = new Set(derived.map((d) => d.id));
    const rows = (await deriveBlockRanges(db, grain, bucket)).filter((r) => wanted.has(r.metric));
    await writeBuckets(db, rows, derived, grain, bucket);
  }
  if (opts.ranges === false) return;
  const scanned = ranges.filter((d) => !BLOCK_RANGES.includes(d.id));
  const rows = await runSqlMetrics(db, cfg, scanned, grain, bucket);
  await writeBuckets(db, rows, scanned, grain, bucket);
}

const AGG_ORDER: Record<string, number> = { day: 0, week: 1, month: 2, year: 3 };

// ------------------------------------------------------------------ state

/** rollup_state job: time of the last ingested block when the open week, month and year were last refreshed. */
const OPEN_PERIODS = "open_periods";

export async function getState(db: D1Database, job: string): Promise<number | null> {
  const r = await first<{ last_bucket: number }>(db, `SELECT last_bucket FROM rollup_state WHERE job = ?`, job);
  return r ? r.last_bucket : null;
}

export async function setState(db: D1Database, job: string, bucket: number) {
  await db
    .prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET last_bucket=excluded.last_bucket, updated_at=excluded.updated_at`)
    .bind(job, bucket, nowSec())
    .run();
}

/** Time of the last ingested block: rollups never go past it. */
export async function ingestedTime(db: D1Database): Promise<number | null> {
  const r = await first<{ block_ts: number }>(db, `SELECT block_ts FROM cursor WHERE name = 'scanner'`);
  return r?.block_ts ?? null;
}

async function genesisTime(db: D1Database): Promise<number | null> {
  const r = await first<{ ts: number }>(db, `SELECT MIN(ts) AS ts FROM blocks`);
  return r?.ts ?? null;
}

/** Stop time of a catch-up loop given a time budget in milliseconds (none: no limit). */
export function deadlineOf(budgetMs?: number): number {
  return budgetMs && budgetMs > 0 ? Date.now() + budgetMs : Number.POSITIVE_INFINITY;
}

/**
 * Hourly rollup with catch-up. Completes every closed hour after the last one done, up to `maxHours` or until
 * `budgetMs` is spent. The day, week, month and year an hour closes are aggregated before the state moves past
 * that hour, so a failure leaves them to the next run instead of stale for good. Buckets still open are
 * refreshed at the end: the current day on every run, the current week, month and year when the run closed an
 * hour or `coarseEvery` seconds after their last refresh (default: an hour), because each refresh reads the
 * whole period again.
 */
export async function runHourly(db: D1Database, cfg: TowerConfig, opts: { maxHours?: number; budgetMs?: number; coarseEvery?: number } = {}) {
  const ingested = await ingestedTime(db);
  if (!ingested) return { hours: 0 };
  let last = await getState(db, "hour");
  if (last === null) {
    const g = await genesisTime(db);
    if (!g) return { hours: 0 };
    last = bucketStart(g, "hour") - HOUR;
  }
  const maxHours = opts.maxHours ?? 48;
  const deadline = deadlineOf(opts.budgetMs);
  const grains = ["day", "week", "month", "year"] as const;
  const open = new Map<string, { grain: Exclude<Grain, "hour">; bucket: number }>();
  const touch = (h: number) => {
    for (const g of grains) open.set(`${g}:${bucketStart(h, g)}`, { grain: g, bucket: bucketStart(h, g) });
  };
  let done = 0;
  let aggregates = 0;
  for (let h = last + HOUR; h + HOUR <= ingested && done < maxHours && Date.now() < deadline; h += HOUR) {
    await computeHour(db, cfg, h);
    touch(h);
    // Day first, then week and month, then the year (its counters are the sum of its months).
    for (const g of grains) {
      const b = bucketStart(h, g);
      if (bucketEnd(b, g) !== h + HOUR) continue;
      await computeAggregate(db, cfg, g, b, { ranges: g !== "year" });
      open.delete(`${g}:${b}`);
      aggregates++;
    }
    await setState(db, "hour", h);
    last = h;
    done++;
  }
  // The open hour, so the dashboard's current hour is never empty, even while older hours catch up.
  const openHour = bucketStart(ingested, "hour");
  if (openHour > last) {
    await computeHour(db, cfg, openHour);
    touch(openHour);
  }
  // The open week, month and year: when an hour just closed, or once their last refresh is old enough.
  const refreshed = await getState(db, OPEN_PERIODS);
  const coarse = done > 0 || refreshed === null || ingested < refreshed || ingested - refreshed >= (opts.coarseEvery ?? HOUR);
  const order = [...open.values()]
    .filter((t) => t.grain === "day" || coarse)
    .sort((a, b) => AGG_ORDER[a.grain] - AGG_ORDER[b.grain] || a.bucket - b.bucket);
  for (const t of order) await computeAggregate(db, cfg, t.grain, t.bucket, { ranges: t.grain !== "year" });
  if (coarse) await setState(db, OPEN_PERIODS, ingested);
  return { hours: done, aggregates: aggregates + order.length };
}

// ------------------------------------------------------------------ daily metrics

export type DailyFn = (ctx: DailyCtx) => Promise<{ dim?: string; value: number | null; extra?: unknown }[] | null>;

export interface DailyCtx {
  db: D1Database;
  cfg: TowerConfig;
  day: number; // bucket start
  end: number; // bucket end
  ingested: number;
  isRecent: boolean; // the day closed within the last 36 hours: current-state tables describe it
}

const USERS = `is_system = 0 AND is_portal = 0`;

export interface DailySpec {
  fn: DailyFn;
  lagDays?: number; // computed for the day this many days earlier
  current?: boolean; // reads current-state tables: only computed for a day that just closed
  grain?: Grain; // week: weekly cohort metric
}

const DAILY_BASE: Record<string, DailySpec> = {
  stickiness: {
    fn: async ({ db, day, end }) => {
      const r = await first<{ dau: number; mau: number }>(
        db,
        `SELECT (SELECT COUNT(DISTINCT account) FROM op_log WHERE ts >= ?1 AND ts < ?2 AND type NOT IN ('feed_publish','witness_set_properties','witness_update')) AS dau,
                (SELECT COUNT(DISTINCT account) FROM op_log WHERE ts >= ?3 AND ts < ?2 AND type NOT IN ('feed_publish','witness_set_properties','witness_update')) AS mau`,
        day, end, end - 30 * DAY,
      );
      return [{ value: r && r.mau ? r.dau / r.mau : null, extra: r }];
    },
  },
  activation_rate_7d: {
    lagDays: 7,
    fn: async ({ db, day, end }) => {
      const r = await first<{ cohort: number; activated: number }>(
        db,
        `SELECT COUNT(*) AS cohort,
           SUM(CASE WHEN MIN(COALESCE(first_vote_ts, 1e12), COALESCE(first_post_ts, 1e12)) <= created_ts + 604800 THEN 1 ELSE 0 END) AS activated
         FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ?`,
        day, end,
      );
      return [{ value: r && r.cohort ? r.activated / r.cohort : null, extra: r }];
    },
  },
  dormant_share: {
    fn: async ({ db, end }) => {
      const r = await first<{ users: number; active: number }>(
        db,
        `SELECT (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts < ?1) AS users,
                (SELECT COUNT(DISTINCT o.account) FROM op_log o JOIN accounts a ON a.name = o.account
                   WHERE a.is_system = 0 AND a.is_portal = 0 AND a.created_ts < ?1 AND o.ts >= ?2 AND o.ts < ?1) AS active`,
        end, end - 30 * DAY,
      );
      return [{ value: r && r.users ? (r.users - r.active) / r.users : null, extra: r }];
    },
  },
  onboarding_funnel: {
    grain: "week",
    fn: async ({ db, day }) => {
      const week = bucketStart(day, "week");
      const r = await first<Record<string, number>>(
        db,
        `SELECT COUNT(*) AS created, COUNT(profile_set_ts) AS profile, COUNT(first_follow_ts) AS follow, COUNT(first_vote_ts) AS vote,
                COUNT(first_artwork_ts) AS artwork, COUNT(first_reward_ts) AS reward, COUNT(first_claim_ts) AS claim,
                COUNT(first_powerup_ts) AS power_up
         FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ?`,
        week, week + 7 * DAY,
      );
      if (!r) return [];
      return ["created", "profile", "follow", "vote", "artwork", "reward", "claim", "power_up"].map((k) => ({ dim: k, value: r[k] ?? 0 }));
    },
  },
  cohort_retention: {
    grain: "week",
    fn: async ({ db, day, ingested }) => {
      const week = bucketStart(day, "week");
      const out: { dim: string; value: number | null; extra?: unknown }[] = [];
      for (const k of [1, 4, 12]) {
        const from = week + k * 7 * DAY;
        if (from + 7 * DAY > ingested) continue;
        const r = await first<{ cohort: number; active: number }>(
          db,
          `SELECT (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts >= ?1 AND created_ts < ?2) AS cohort,
                  (SELECT COUNT(DISTINCT o.account) FROM op_log o JOIN accounts a ON a.name = o.account
                    WHERE a.is_system = 0 AND a.is_portal = 0 AND a.created_ts >= ?1 AND a.created_ts < ?2 AND o.ts >= ?3 AND o.ts < ?4) AS active`,
          week, week + 7 * DAY, from, from + 7 * DAY,
        );
        out.push({ dim: `w${k}`, value: r && r.cohort ? r.active / r.cohort : null, extra: r });
      }
      return out;
    },
  },
  artwork_pixels_median: {
    fn: async ({ db, day, end }) => {
      const rows = await all<{ width: number; height: number }>(
        db, `SELECT width, height FROM posts WHERE kind = 'artwork' AND width IS NOT NULL AND created_ts >= ? AND created_ts < ?`, day, end,
      );
      if (rows.length === 0) return [{ value: null }];
      return [{
        value: median(rows.map((r) => r.width * r.height)),
        extra: { width: median(rows.map((r) => r.width)), height: median(rows.map((r) => r.height)), artworks: rows.length },
      }];
    },
  },
  cold_start_rate: {
    lagDays: 1,
    fn: async ({ db, day, end }) => {
      const r = await first<{ posts: number; cold: number }>(
        db,
        `SELECT COUNT(*) AS posts, SUM(CASE WHEN first_vote_ts IS NULL OR first_vote_ts > created_ts + 86400 THEN 1 ELSE 0 END) AS cold
         FROM posts WHERE kind IN ('artwork','blog') AND created_ts >= ? AND created_ts < ?`,
        day, end,
      );
      return [{ value: r && r.posts ? r.cold / r.posts : null, extra: r }];
    },
  },
  time_to_first_vote_median: {
    lagDays: 1,
    fn: async ({ db, day, end }) => {
      const rows = await all<{ m: number }>(
        db,
        `SELECT (first_vote_ts - created_ts) / 60.0 AS m FROM posts WHERE kind IN ('artwork','blog') AND first_vote_ts IS NOT NULL
           AND created_ts >= ? AND created_ts < ?`,
        day, end,
      );
      return [{ value: median(rows.map((r) => r.m)), extra: { posts: rows.length } }];
    },
  },
  downvote_concentration: {
    fn: async ({ db, end }) => {
      const rows = await all<{ voter: string; r: number }>(
        db, `SELECT voter, -SUM(rshares) AS r FROM votes WHERE rshares < 0 AND ts >= ? AND ts < ? GROUP BY voter`, end - 30 * DAY, end,
      );
      return [{ value: rows.length ? nakamoto(rows.map((x) => x.r), 0.8) : null, extra: { downvoters: rows.length } }];
    },
  },
  vote_rings: {
    fn: async ({ db, end }) => {
      const rows = await all<{ a: string; b: string; ab: number; ba: number }>(
        db,
        `WITH pairs AS (SELECT voter AS a, author AS b, COUNT(*) AS n FROM votes
           WHERE rshares > 0 AND voter <> author AND ts >= ? AND ts < ? GROUP BY voter, author HAVING COUNT(*) >= 5)
         SELECT p.a, p.b, p.n AS ab, q.n AS ba FROM pairs p JOIN pairs q ON q.a = p.b AND q.b = p.a WHERE p.a < p.b
         ORDER BY p.n + q.n DESC LIMIT 50`,
        end - 30 * DAY, end,
      );
      return [{ value: rows.length, extra: rows.slice(0, 10) }];
    },
  },
  repeat_downvote_pairs: {
    fn: async ({ db, end }) => {
      const rows = await all<{ voter: string; author: string; n: number }>(
        db,
        `SELECT voter, author, COUNT(*) AS n FROM votes WHERE rshares < 0 AND ts >= ? AND ts < ? GROUP BY voter, author HAVING COUNT(*) >= 3
         ORDER BY n DESC LIMIT 50`,
        end - 30 * DAY, end,
      );
      return [{ value: rows.length, extra: rows.slice(0, 10) }];
    },
  },
  attention_gini: {
    fn: async ({ db, end }) => {
      const rows = await all<{ r: number }>(
        db, `SELECT up_rshares AS r FROM posts WHERE paid = 1 AND kind IN ('artwork','blog') AND payout_ts >= ? AND payout_ts < ?`, end - 7 * DAY, end,
      );
      const xs = rows.map((x) => x.r);
      const top = Math.max(1, Math.ceil(xs.length * 0.1));
      const share = topShare(xs, top);
      return [{ value: gini(xs), extra: { posts: xs.length, long_tail_share: share === null ? null : 1 - share } }];
    },
  },
  reward_concentration: {
    fn: async ({ db, day, end }) => {
      const p = await pricesAt(db, end);
      const authors = await all<{ v: number }>(db, `SELECT SUM(${pixaEq(p)}) AS v FROM rewards WHERE type = 'author' AND ts >= ? AND ts < ? GROUP BY account`, day, end);
      const curators = await all<{ v: number }>(db, `SELECT SUM(${pixaEq(p)}) AS v FROM rewards WHERE type = 'curation' AND ts >= ? AND ts < ? GROUP BY account`, day, end);
      return [
        { dim: "authors", value: topShare(authors.map((x) => x.v), 10), extra: { accounts: authors.length } },
        { dim: "curators", value: topShare(curators.map((x) => x.v), 10), extra: { accounts: curators.length } },
      ];
    },
  },
  curation_share_observed: {
    fn: async ({ db, day, end }) => {
      const p = await pricesAt(db, end);
      const r = await first<{ cur: number; tot: number }>(
        db,
        `SELECT SUM(CASE WHEN type = 'curation' THEN ${pixaEq(p)} ELSE 0 END) AS cur, SUM(${pixaEq(p)}) AS tot
         FROM rewards WHERE type IN ('author','curation','beneficiary') AND ts >= ? AND ts < ?`,
        day, end,
      );
      return [{ value: r && r.tot ? r.cur / r.tot : null }];
    },
  },
  creator_earnings_median_30d: {
    fn: async ({ db, end }) => {
      const p = await pricesAt(db, end);
      const from = end - 30 * DAY;
      const rows = await all<{ v: number }>(
        db,
        `SELECT COALESCE((SELECT SUM(${pixaEq(p)}) FROM rewards r WHERE r.type = 'author' AND r.account = c.author AND r.ts >= ?1 AND r.ts < ?2), 0) AS v
         FROM (SELECT DISTINCT author FROM posts WHERE kind = 'artwork' AND created_ts >= ?1 AND created_ts < ?2) c`,
        from, end,
      );
      const target = 5 * p.pixaPerPxs;
      return [{
        value: median(rows.map((r) => r.v)),
        extra: { creators: rows.length, share_above_5_pxs: rows.length && target ? rows.filter((r) => r.v >= target).length / rows.length : null },
      }];
    },
  },
  new_creator_reward_share: {
    fn: async ({ db, end }) => {
      const p = await pricesAt(db, end);
      const r = await first<{ young: number; tot: number }>(
        db,
        `SELECT SUM(CASE WHEN a.created_ts > r.ts - 2592000 THEN ${pixaEq(p, "r.")} ELSE 0 END) AS young,
                SUM(${pixaEq(p, "r.")}) AS tot
         FROM rewards r LEFT JOIN accounts a ON a.name = r.account WHERE r.type = 'author' AND r.ts >= ? AND r.ts < ?`,
        end - 30 * DAY, end,
      );
      return [{ value: r && r.tot ? r.young / r.tot : null }];
    },
  },
  time_to_first_reward_median: {
    grain: "week",
    fn: async ({ db, day }) => {
      const week = bucketStart(day, "week");
      const rows = await all<{ d: number }>(
        db,
        `SELECT (first_reward_ts - first_post_ts) / 86400.0 AS d FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ?
           AND first_post_ts IS NOT NULL AND first_reward_ts IS NOT NULL AND first_reward_ts >= first_post_ts`,
        week, week + 7 * DAY,
      );
      return [{ value: median(rows.map((r) => r.d)), extra: { accounts: rows.length } }];
    },
  },
  days_to_stop_print: {
    fn: async ({ db, day, end }) => {
      const rows = await all<{ bucket: number; value: number }>(
        db, `SELECT bucket, value FROM metric_rollup WHERE metric = 'pxs_debt_ratio' AND grain = 'day' AND dim = '' AND bucket > ? AND bucket <= ? AND value IS NOT NULL ORDER BY bucket`,
        day - 30 * DAY, day,
      );
      const snap = await first<{ pxs_stop_percent: number }>(db, `SELECT pxs_stop_percent FROM chain_snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1`, end);
      const stop = (snap?.pxs_stop_percent ?? 2000) / 10000;
      if (rows.length < 3) return [{ value: null, extra: { points: rows.length, stop } }];
      const xs = rows.map((r) => r.bucket / DAY);
      const ys = rows.map((r) => r.value);
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const my = ys.reduce((a, b) => a + b, 0) / ys.length;
      const slope = xs.reduce((acc, x, i) => acc + (x - mx) * (ys[i] - my), 0) / xs.reduce((acc, x) => acc + (x - mx) ** 2, 0);
      const current = ys[ys.length - 1];
      if (!(slope > 0) || current >= stop) return [{ value: current >= stop ? 0 : null, extra: { slope_per_day: slope, current, stop } }];
      return [{ value: (stop - current) / slope, extra: { slope_per_day: slope, current, stop } }];
    },
  },
  pxp_distribution: {
    current: true,
    fn: async ({ db }) => {
      const ratio = await vestsRatio(db);
      const rows = await all<{ own: number; eff: number }>(
        db,
        `SELECT b.vests / 1e6 * ?1 AS own, (b.vests - COALESCE(b.delegated_out,0) + COALESCE(b.received,0)) / 1e6 * ?1 AS eff
         FROM balances b JOIN accounts a ON a.name = b.account WHERE a.is_system = 0 AND a.is_portal = 0`,
        ratio,
      );
      const own = new Map<string, number>(PXP_BUCKETS.map((b) => [b.label, 0]));
      const eff = new Map<string, number>(PXP_BUCKETS.map((b) => [b.label, 0]));
      for (const r of rows) {
        own.set(pxpBucket(r.own), (own.get(pxpBucket(r.own)) ?? 0) + 1);
        eff.set(pxpBucket(r.eff), (eff.get(pxpBucket(r.eff)) ?? 0) + 1);
      }
      return PXP_BUCKETS.map((b) => ({ dim: b.label, value: own.get(b.label) ?? 0, extra: { effective: eff.get(b.label) ?? 0 } }));
    },
  },
  pxp_gini: {
    current: true,
    fn: async ({ db }) => {
      const rows = await all<{ v: number }>(db, `SELECT b.vests AS v FROM balances b JOIN accounts a ON a.name = b.account WHERE a.is_system = 0 AND a.is_portal = 0`);
      return [{ value: gini(rows.map((r) => r.v)), extra: { accounts: rows.length } }];
    },
  },
  pxp_nakamoto: {
    current: true,
    fn: async ({ db }) => {
      const rows = await all<{ v: number }>(db, `SELECT b.vests AS v FROM balances b JOIN accounts a ON a.name = b.account WHERE a.is_system = 0 AND a.is_portal = 0`);
      return [{ value: nakamoto(rows.map((r) => r.v), 0.5) }];
    },
  },
  velocity: {
    fn: async ({ db, day, end }) => {
      const p = await pricesAt(db, end);
      const snap = await first<{ liquid_pixa: number; liquid_pxs: number; ts: number }>(
        db, `SELECT liquid_pixa, liquid_pxs, ts FROM chain_snapshots WHERE ts <= ? AND ts > ? ORDER BY ts DESC LIMIT 1`, end, end - 2 * DAY,
      );
      if (!snap || !snap.liquid_pixa) return [{ value: null }];
      const r = await first<{ v: number }>(
        db,
        `SELECT SUM(CASE WHEN asset = 'PIXA' THEN amount / 1e3 WHEN asset = 'PXS' THEN amount / 1e3 * ? ELSE 0 END) AS v
         FROM transfers WHERE op IN ('transfer','recurrent_transfer','fill_recurrent_transfer') AND ts >= ? AND ts < ?`,
        p.pixaPerPxs, day, end,
      );
      const liquid = snap.liquid_pixa / 1e3 + (snap.liquid_pxs / 1e3) * p.pixaPerPxs;
      return [{ value: liquid ? (r?.v ?? 0) / liquid : null }];
    },
  },
  treasury_distribution: {
    fn: async ({ db, cfg, end }) => {
      // '' = everything the company treasury transferred out; to_operating = to the operating account (an internal
      // step before sale); to_others = to any other account, i.e. stake that left the company's accounts.
      const r = await first<{ total: number; operating: number }>(
        db,
        `SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN receiver = ? THEN amount ELSE 0 END), 0) AS operating
         FROM transfers WHERE sender = ? AND asset = 'VESTS' AND ts < ?`,
        cfg.operatingAccount, cfg.treasuryScheduleAccount, end,
      );
      const total = (r?.total ?? 0) / cfg.treasuryInitialVests;
      const operating = (r?.operating ?? 0) / cfg.treasuryInitialVests;
      const years = Math.max(0, (end - cfg.tgeTime) / (365.25 * DAY));
      const lower = Math.min(1, years / 11);
      const upper = Math.min(1, years / 9);
      const mid = Math.min(1, years / 10);
      const gap = (x: number) => (x - mid) * 10 * 365.25;
      return [
        { value: total, extra: { lower, upper, mid, gap_days: gap(total), vests: (r?.total ?? 0) / 1e6, account: cfg.treasuryScheduleAccount } },
        { dim: "to_operating", value: operating, extra: { vests: (r?.operating ?? 0) / 1e6, account: cfg.operatingAccount } },
        { dim: "to_others", value: total - operating, extra: { gap_days: gap(total - operating), vests: ((r?.total ?? 0) - (r?.operating ?? 0)) / 1e6 } },
      ];
    },
  },
  witness_vote_swing: {
    fn: async ({ db, day, end }) => {
      const firstTs = await first<{ ts: number }>(db, `SELECT MIN(ts) AS ts FROM witness_snapshots WHERE ts >= ? AND ts < ?`, day, end);
      const lastTs = await first<{ ts: number }>(db, `SELECT MAX(ts) AS ts FROM witness_snapshots WHERE ts >= ? AND ts < ?`, day, end);
      if (!firstTs?.ts || !lastTs?.ts || firstTs.ts === lastTs.ts) return null;
      const rows = await all<{ witness: string; a: string; b: string }>(
        db,
        `SELECT s.witness, s.votes AS a, e.votes AS b FROM witness_snapshots s JOIN witness_snapshots e ON e.witness = s.witness AND e.ts = ?2
         WHERE s.ts = ?1`,
        firstTs.ts, lastTs.ts,
      );
      const out = rows.map((r) => {
        const a = Number(r.a);
        const b = Number(r.b);
        return { dim: r.witness, value: a > 0 ? (b - a) / a : b > 0 ? 1 : 0, extra: { from: a / 1e6, to: b / 1e6 } };
      });
      const maxAbs = out.reduce((m, r) => Math.max(m, Math.abs(r.value ?? 0)), 0);
      return [{ dim: "", value: maxAbs }, ...out];
    },
  },
  elected_set_churn: {
    fn: async ({ db, day, end }) => {
      const firstTs = await first<{ ts: number }>(db, `SELECT MIN(ts) AS ts FROM witness_snapshots WHERE ts >= ? AND ts < ?`, day, end);
      const lastTs = await first<{ ts: number }>(db, `SELECT MAX(ts) AS ts FROM witness_snapshots WHERE ts >= ? AND ts < ?`, day, end);
      if (!firstTs?.ts || !lastTs?.ts) return null;
      const a = new Set((await all<{ witness: string }>(db, `SELECT witness FROM witness_snapshots WHERE ts = ? AND rank IS NOT NULL`, firstTs.ts)).map((r) => r.witness));
      const b = new Set((await all<{ witness: string }>(db, `SELECT witness FROM witness_snapshots WHERE ts = ? AND rank IS NOT NULL`, lastTs.ts)).map((r) => r.witness));
      const entered = [...b].filter((w) => !a.has(w));
      const left = [...a].filter((w) => !b.has(w));
      return [{ value: entered.length + left.length, extra: { entered, left } }];
    },
  },
  mute_reversal_rate: {
    fn: async ({ db, end }) => {
      const r = await first<{ muted: number; reversed: number }>(
        db,
        `SELECT COUNT(*) AS muted, SUM(CASE WHEN EXISTS (SELECT 1 FROM community_ops u WHERE u.action = 'unmutePost' AND u.community = m.community
             AND u.target = m.target AND u.ts > m.ts) THEN 1 ELSE 0 END) AS reversed
         FROM community_ops m WHERE m.action = 'mutePost' AND m.ts >= ? AND m.ts < ?`,
        end - 30 * DAY, end,
      );
      return [{ value: r && r.muted ? r.reversed / r.muted : null, extra: r }];
    },
  },
  follow_reciprocity: {
    current: true,
    fn: async ({ db }) => {
      const r = await first<{ total: number; mutual: number }>(
        db,
        `SELECT COUNT(*) AS total, SUM(CASE WHEN EXISTS (SELECT 1 FROM follows g WHERE g.follower = f.following AND g.following = f.follower AND g.what = 'blog') THEN 1 ELSE 0 END) AS mutual
         FROM follows f WHERE f.what = 'blog'`,
      );
      return [{ value: r && r.total ? r.mutual / r.total : null, extra: r }];
    },
  },
  isolated_active_accounts: {
    // Followed at the end of the day: each follower's last follow transition before then (follow_events), so a
    // past day keeps its value when recomputed, unlike the current follows table.
    fn: async ({ db, end }) => {
      const r = await first<{ n: number; active: number }>(
        db,
        `WITH followed AS (
           SELECT DISTINCT following AS account FROM (
             SELECT following, what, ROW_NUMBER() OVER (PARTITION BY follower, following ORDER BY block DESC, pos DESC, idx DESC) AS rn
             FROM follow_events WHERE ts < ?2
           ) WHERE rn = 1 AND what = 'blog'
         )
         SELECT COUNT(*) AS active, SUM(CASE WHEN x.account NOT IN (SELECT account FROM followed) THEN 1 ELSE 0 END) AS n
         FROM (SELECT DISTINCT o.account FROM op_log o JOIN accounts a ON a.name = o.account
               WHERE a.is_system = 0 AND a.is_portal = 0 AND o.ts >= ?1 AND o.ts < ?2) x`,
        end - 30 * DAY, end,
      );
      return [{ value: r?.n ?? 0, extra: r }];
    },
  },
  recovery_concentration: {
    current: true,
    fn: async ({ db }) => {
      const rows = await all<{ recovery_account: string; n: number }>(
        db,
        `SELECT b.recovery_account, COUNT(*) AS n FROM balances b JOIN accounts a ON a.name = b.account
         WHERE a.is_system = 0 AND a.is_portal = 0 AND b.recovery_account IS NOT NULL GROUP BY b.recovery_account ORDER BY n DESC`,
      );
      const total = rows.reduce((s, r) => s + r.n, 0);
      return [{ value: total ? rows[0].n / total : null, extra: { top: rows.slice(0, 5), accounts: total } }];
    },
  },
  posting_grants_max: {
    current: true,
    fn: async ({ db }) => {
      const rows = await all<{ grantee: string; n: number }>(
        db, `SELECT grantee, COUNT(*) AS n FROM posting_grants GROUP BY grantee ORDER BY n DESC LIMIT 10`,
      );
      return [{ value: rows[0]?.n ?? 0, extra: rows }];
    },
  },
  large_outflows_after_key_change: {
    fn: async ({ db, day, end }) => {
      const rows = await all<{ account: string; n: number }>(
        db,
        `SELECT e.account, (SELECT COUNT(*) FROM transfers t WHERE t.sender = e.account AND t.ts >= e.ts AND t.ts < e.ts + 3600)
              + (SELECT COUNT(*) FROM stake_events s WHERE s.account = e.account AND s.op = 'power_down_set' AND s.ts >= e.ts AND s.ts < e.ts + 3600) AS n
         FROM authority_events e WHERE e.kind IN ('owner','active') AND e.ts >= ? AND e.ts < ?`,
        day, end,
      );
      const hits = rows.filter((r) => r.n > 0);
      return [{ value: hits.reduce((s, r) => s + r.n, 0), extra: hits.slice(0, 20) }];
    },
  },
};

const DAILY: Record<string, DailySpec> = { ...DAILY_BASE, ...DAILY_STATS };

/** Compute every daily metric for one closed day (and lagged ones for earlier days). */
export async function computeDay(db: D1Database, cfg: TowerConfig, day: number, ingested: number, wallNow = nowSec(), only?: string) {
  const done: string[] = [];
  for (const [id, spec] of Object.entries(DAILY)) {
    if (only && id !== only) continue;
    const target = day - (spec.lagDays ?? 0) * DAY;
    const end = target + DAY;
    const isRecent = wallNow - end < 36 * HOUR;
    if (spec.current && !isRecent) continue;
    if (spec.grain === "week" && !only) continue; // cohort metrics: refreshCohorts
    const grain = spec.grain ?? "day";
    const rows = await spec.fn({ db, cfg, day: target, end, ingested, isRecent });
    if (rows === null) continue;
    const bucket = bucketStart(target, grain);
    await replaceBucket(db, id, grain, bucket, rows.map((r) => ({ dim: r.dim ?? "", value: r.value, extra: r.extra })));
    done.push(id);
  }
  return done;
}

/** Weekly cohort metrics are recomputed for the last N weeks, since their accounts keep reaching milestones. */
async function refreshCohorts(db: D1Database, cfg: TowerConfig, ingested: number, weeks = 13) {
  const thisWeek = bucketStart(ingested, "week");
  for (let i = 0; i < weeks; i++) {
    const week = thisWeek - i * 7 * DAY;
    for (const id of ["onboarding_funnel", "cohort_retention", "time_to_first_reward_median"]) {
      const rows = await DAILY[id].fn({ db, cfg, day: week, end: week + 7 * DAY, ingested, isRecent: true });
      if (rows) await replaceBucket(db, id, "week", week, rows.map((r) => ({ dim: r.dim ?? "", value: r.value, extra: r.extra })));
    }
  }
}

/** Day-grain metrics whose past values keep changing (accounts activate later): recomputed for the last N days. */
async function refreshRecentDays(db: D1Database, cfg: TowerConfig, ingested: number, days = 30) {
  const lastClosed = bucketStart(ingested, "day") - DAY;
  for (let i = 0; i < days; i++) {
    const d = lastClosed - i * DAY;
    for (const id of REFRESHED_DAILY) {
      const rows = await DAILY[id].fn({ db, cfg, day: d, end: d + DAY, ingested, isRecent: false });
      if (rows) await replaceBucket(db, id, "day", d, rows.map((r) => ({ dim: r.dim ?? "", value: r.value, extra: r.extra })));
    }
  }
}

/**
 * Daily rollup with catch-up, up to `maxDays` closed days per run or until `budgetMs` is spent. Returns the days it
 * closed, oldest first.
 */
export async function runDaily(db: D1Database, cfg: TowerConfig, opts: { maxDays?: number; now?: number; budgetMs?: number } = {}) {
  const deadline = deadlineOf(opts.budgetMs);
  const ingested = await ingestedTime(db);
  if (!ingested) return { days: 0, closed: [] as number[] };
  let last = await getState(db, "day");
  if (last === null) {
    const g = await genesisTime(db);
    if (!g) return { days: 0, closed: [] as number[] };
    last = bucketStart(g, "day") - DAY;
  }
  // A day closes only once the hourly rollup has finished it: reports and some daily metrics read its rows.
  const hourDone = await getState(db, "hour");
  if (hourDone === null) return { days: 0, closed: [] as number[] };
  const limit = Math.min(ingested, hourDone + HOUR);
  const closed: number[] = [];
  for (let d = last + DAY; d + DAY <= limit && closed.length < (opts.maxDays ?? 7) && Date.now() < deadline; d += DAY) {
    await computeDay(db, cfg, d, ingested, opts.now);
    await setState(db, "day", d);
    closed.push(d);
  }
  if (closed.length > 0) {
    await refreshCohorts(db, cfg, ingested);
    await refreshRecentDays(db, cfg, ingested);
    // The year's range metrics (distinct counts over the year so far), once per closed day.
    const years = new Set(closed.map((d) => bucketStart(d, "year")));
    for (const y of years) await computeAggregate(db, cfg, "year", y);
  }
  return { days: closed.length, closed };
}

/** Recompute one metric (or all SQL metrics) over a time range, e.g. after a definition change. */
export async function recompute(db: D1Database, cfg: TowerConfig, from: number, to: number, metric?: string) {
  const def = metric ? METRIC_BY_ID.get(metric) : undefined;
  if (metric && !def) throw new Error(`unknown metric ${metric}`);
  let n = 0;
  if (!def || def.kind === "counter" || def.kind === "range") {
    const defs = def ? [def] : METRICS.filter((m) => m.kind === "counter" || m.kind === "range");
    for (let h = bucketStart(from, "hour"); h < to; h += HOUR) {
      const hourDefs = defs.filter((d) => d.grains.includes("hour"));
      if (hourDefs.length) {
        const rows = await runSqlMetrics(db, cfg, hourDefs, "hour", h);
        await writeBuckets(db, rows, hourDefs, "hour", h);
      }
      n++;
    }
    for (const g of ["day", "week", "month", "year"] as const) {
      for (let b = bucketStart(from, g); b < to; b = bucketEnd(b, g)) await computeAggregate(db, cfg, g, b);
    }
  }
  if (!def || def.kind === "daily") {
    const ingested = (await ingestedTime(db)) ?? to;
    for (let d = bucketStart(from, "day"); d < to && d + DAY <= ingested; d += DAY) {
      await computeDay(db, cfg, d, ingested, undefined, def?.id);
      n++;
    }
  }
  return { buckets: n };
}

/** Compact series for the API. */
export async function series(db: D1Database, metric: string, grain: Grain | "snap", from: number, to: number, dim?: string, limit = 2000) {
  const params: unknown[] = [metric, grain, from, to];
  let where = `metric = ? AND grain = ? AND bucket >= ? AND bucket < ?`;
  if (dim !== undefined) {
    where += ` AND dim = ?`;
    params.push(dim);
  }
  return all<{ bucket: number; dim: string; value: number | null; extra: string | null }>(
    db, `SELECT bucket, dim, value, extra FROM metric_rollup WHERE ${where} ORDER BY bucket ASC, dim ASC LIMIT ${Math.min(limit, 10000)}`, ...params,
  );
}

