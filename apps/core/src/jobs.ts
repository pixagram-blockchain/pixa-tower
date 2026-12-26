// The periodic jobs: snapshot + rollups + history + alerts (5 min), daily metrics and reports (hourly), retention (daily).
// The scanner Durable Object runs them from its own alarm loop when they are due, so they do not depend on
// cron triggers firing; the crons only make sure that loop is alive.

import {
  ChainClient, evaluateThresholds, loadConfig, processInvariants, replayPending, reportKey, reviewActions, runDaily, runHistory, runHourly,
  snapshot, storeClosedReports, syncMetricDefs, webhookNotifier, type AlertEvent, type ReportKind, type ReportPeriod,
} from "@tower/core";
import { log, type Env } from "./env";

// Catch-up limits. Once caught up each run does one hour (or one day); after a reset (a replay, a first deploy)
// the backlog is worked off in time-boxed slices, so the scanner, which runs these jobs between its ticks, is
// never held for long. The counts also keep one run well within D1's queries per invocation.
const HOURS_PER_RUN = 240;
const DAYS_PER_RUN = 14;
const ROLLUP_BUDGET_MS = 20_000;
const HISTORY_BUDGET_MS = 15_000;
const DAY = 86400;

/** Snapshot, hourly rollups, account history, alerts; each step runs even if an earlier one failed. */
export async function fiveMinutes(env: Env, now: number): Promise<{ errors: string[] }> {
  const cfg = loadConfig(env);
  const client = new ChainClient(cfg.nodes, { log });
  const errors: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      const error = String((e as Error).message ?? e);
      errors.push(`${name}: ${error.slice(0, 300)}`);
      log(`${name}_error`, { error });
    }
  };

  await step("snapshot", async () => {
    // Full account refresh every run on a small chain; once a day above BALANCE_FULL_REFRESH_MAX accounts.
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM balances`).first<{ n: number }>();
    const minuteOfDay = Math.floor((now % DAY) / 60);
    const refreshBalances = (count?.n ?? 0) <= cfg.balanceFullRefreshMax || (minuteOfDay >= 10 && minuteOfDay < 15);
    const overview = await snapshot(env.DB, client, cfg, { refreshBalances, now });
    await env.CACHE.put("overview", JSON.stringify(overview), { expirationTtl: 3600 });
  });

  await step("rollup", async () => {
    // The open hour and day are refreshed on every run; the open week, month and year when an hour closes, or
    // OPEN_PERIOD_REFRESH_MINUTES after their last refresh: each refresh reads the whole period again.
    const r = await runHourly(env.DB, cfg, { maxHours: HOURS_PER_RUN, budgetMs: ROLLUP_BUDGET_MS, coarseEvery: cfg.openPeriodRefresh });
    if (r.hours) log("rollup_hourly", r);
  });

  await step("history", async () => {
    const r = await runHistory(env.DB, { maxHours: HOURS_PER_RUN, budgetMs: HISTORY_BUDGET_MS });
    if (r.hours) log("account_history", r);
  });

  // Days or reports behind (a first deploy, a reset after a replay): close days and write reports every 5 minutes
  // rather than once an hour. Once caught up, yesterday closes with the hourly job as usual.
  await step("catch_up", async () => {
    const state = async (job: string) =>
      (await env.DB.prepare(`SELECT last_bucket FROM rollup_state WHERE job = ?`).bind(job).first<{ last_bucket: number }>())?.last_bucket ?? null;
    const ingested = await env.DB.prepare(`SELECT block_ts FROM cursor WHERE name = 'scanner'`).first<{ block_ts: number }>();
    if (!ingested?.block_ts) return;
    const today = ingested.block_ts - (ingested.block_ts % DAY);
    const day = await state("day");
    if (day === null || day < today - 2 * DAY) {
      const r = await runDaily(env.DB, cfg, { maxDays: DAYS_PER_RUN, budgetMs: ROLLUP_BUDGET_MS / 2 });
      if (r.days) log("rollup_daily", { days: r.days });
    }
    const closed = await state("day");
    const reports = await state("reports_day");
    if (closed !== null && (reports === null || reports < closed)) await catchUpReports(env, ROLLUP_BUDGET_MS / 2);
  });

  await step("alerts", async () => {
    const ingested = await env.DB.prepare(`SELECT block_ts FROM cursor WHERE name = 'scanner'`).first<{ block_ts: number }>();
    const events: AlertEvent[] = [...(await processInvariants(env.DB)), ...(await evaluateThresholds(env.DB, ingested?.block_ts ?? now))];
    if (events.length) {
      log("alerts", { events: events.map((e) => ({ kind: e.kind, key: e.key, severity: e.severity })) });
      await webhookNotifier(env).send(events);
    }
  });
  return { errors };
}

/**
 * Store the reports of every period that closed since the last one stored, oldest first, within a time budget so
 * a long catch-up never holds up the scanner (the rest follows on the next run). Days are taken once the daily
 * rollup has closed them; while a replay is re-reading older blocks, reports wait for complete events.
 */
async function catchUpReports(env: Env, budgetMs = 20_000) {
  const cfg = loadConfig(env);
  const started = Date.now();
  const state = async (job: string) =>
    (await env.DB.prepare(`SELECT last_bucket FROM rollup_state WHERE job = ?`).bind(job).first<{ last_bucket: number }>())?.last_bucket ?? null;
  if (await replayPending(env.DB)) return;
  const dayDone = await state("day");
  if (dayDone === null) return;
  let next = await state("reports_day");
  if (next === null) {
    const g = await env.DB.prepare(`SELECT MIN(ts) AS ts FROM blocks`).first<{ ts: number }>();
    if (!g?.ts) return;
    next = g.ts - (g.ts % 86400);
  } else next += 86400;
  while (next <= dayDone && Date.now() - started < budgetMs) {
    try {
      const written = await storeClosedReports(env.DB, cfg, next);
      for (const w of written) await archiveReport(env, w.kind, w.period, w.start, w.json, w.md);
      if (written.length) log("reports", { day: new Date(next * 1000).toISOString().slice(0, 10), written: written.map((w) => `${w.kind}/${w.period}`) });
    } catch (e) {
      log("reports_error", { day: next, error: String((e as Error).message ?? e) });
      return; // retried on the next run
    }
    await env.DB.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('reports_day', ?, ?) ON CONFLICT(job) DO UPDATE SET last_bucket = excluded.last_bucket, updated_at = excluded.updated_at`)
      .bind(next, Math.floor(Date.now() / 1000)).run();
    next += 86400;
  }
}

export async function archiveReport(env: Env, kind: ReportKind, period: ReportPeriod, start: number, json: string, md: string) {
  if (!env.ARCHIVE) return;
  const key = reportKey(kind, period, start);
  await env.ARCHIVE.put(`${key}.json`, json, { httpMetadata: { contentType: "application/json" } });
  await env.ARCHIVE.put(`${key}.md`, md, { httpMetadata: { contentType: "text/markdown; charset=utf-8" } });
}

export async function hourly(env: Env) {
  const cfg = loadConfig(env);
  await syncMetricDefs(env.DB);
  // Daily metrics catch up hourly during a backfill; once caught up this does nothing until midnight.
  const r = await runDaily(env.DB, cfg, { maxDays: DAYS_PER_RUN, budgetMs: ROLLUP_BUDGET_MS });
  if (r.days) log("rollup_daily", { days: r.days });
  await catchUpReports(env);
}

export async function daily(env: Env, now: number) {
  const cfg = loadConfig(env);
  await runDaily(env.DB, cfg, { maxDays: DAYS_PER_RUN, budgetMs: ROLLUP_BUDGET_MS });
  await catchUpReports(env);
  const ingested = await env.DB.prepare(`SELECT block_ts FROM cursor WHERE name = 'scanner'`).first<{ block_ts: number }>();
  await reviewActions(env.DB, ingested?.block_ts ?? now);
  // Retention.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM op_log WHERE ts < ?`).bind(now - 400 * 86400),
    env.DB.prepare(`DELETE FROM chain_snapshots WHERE ts < ? AND ts % 3600 >= 300`).bind(now - 30 * 86400),
    env.DB.prepare(`DELETE FROM witness_snapshots WHERE ts < ? AND ts % 3600 >= 300`).bind(now - 30 * 86400),
    env.DB.prepare(`DELETE FROM metric_rollup WHERE grain = 'hour' AND bucket < ?`).bind(now - 400 * 86400),
  ]);
  log("daily_done", {});
}
