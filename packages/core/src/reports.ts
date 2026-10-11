// Periodic reports: witnesses, finance and network statistics, for a day, an ISO week or a month, each
// compared with the period before. Built from event tables, rollups and snapshots; rendered as JSON and as
// Markdown ready to post. A report is stored when its period closes, so a past report never changes.

import type { TowerConfig } from "./config";
import { isNullKey } from "./governance";
import { median } from "./formulas";
import { pixaEq, pricesAt } from "./prices";
import { all, first } from "./sql";
import { STAKE_BANDS } from "./stats";
import { bucketEnd, bucketPrev, bucketStart, DAY, HOUR, isoDate, type Grain } from "./time";

export type ReportKind = "witnesses" | "finance" | "statistics";
export type ReportPeriod = "day" | "week" | "month";
export const REPORT_KINDS: ReportKind[] = ["witnesses", "finance", "statistics"];
export const REPORT_PERIODS: ReportPeriod[] = ["day", "week", "month"];

export interface Report {
  kind: ReportKind;
  period: ReportPeriod;
  start: string;
  end: string;
  previous: { start: string; end: string };
  complete: boolean; // false while the period is still open
  generated_at: string;
  as_of_block: number | null;
  notes: string[];
  [section: string]: unknown;
}

interface Ctx {
  db: D1Database;
  cfg: TowerConfig;
  period: ReportPeriod;
  start: number;
  end: number; // period end, or the last ingested block's time while the period is open
  fullEnd: number;
  prevStart: number;
  prevEnd: number;
  now: number;
  complete: boolean;
  notes: string[];
}

type Row = Record<string, any>;
const q = <T = Row>(db: D1Database, sql: string, ...p: unknown[]) => all<T>(db, sql, ...p);
const one = async <T = Row>(db: D1Database, sql: string, ...p: unknown[]) => (await first<T>(db, sql, ...p)) ?? ({} as T);
const r3 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
const r6 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1e6) / 1e6);
const iso = (t: number) => new Date(t * 1000).toISOString().replace(".000Z", "Z");
const ACTIVE = `type NOT IN ('feed_publish','witness_set_properties','witness_update')`;

async function context(db: D1Database, cfg: TowerConfig, period: ReportPeriod, start: number, now: number): Promise<Ctx> {
  const cursor = await first<{ block_ts: number }>(db, `SELECT block_ts FROM cursor WHERE name = 'scanner'`);
  const ingested = cursor?.block_ts ?? now;
  const fullEnd = bucketEnd(start, period);
  const prevStart = bucketPrev(start, period);
  return {
    db, cfg, period, start, fullEnd, end: Math.min(fullEnd, ingested), prevStart, prevEnd: start, now,
    complete: ingested >= fullEnd, notes: [],
  };
}

/** The witness snapshot nearest before `t` (within two days), ranked by votes among witnesses with a key. */
async function witnessesAt(db: D1Database, t: number) {
  const s = await first<{ ts: number }>(db, `SELECT MAX(ts) AS ts FROM witness_snapshots WHERE ts <= ? AND ts > ?`, t, t - 2 * DAY);
  if (!s?.ts) return null;
  const rows = await q(db, `SELECT * FROM witness_snapshots WHERE ts = ?`, s.ts);
  const ranked = rows.filter((w) => !isNullKey(w.signing_key)).sort((a, b) => Number(b.votes) - Number(a.votes));
  ranked.forEach((w, i) => (w.position = i + 1));
  return { ts: s.ts as number, all: rows, ranked };
}

async function chainAt(db: D1Database, t: number, window = 3 * HOUR) {
  return first<Row>(db, `SELECT * FROM chain_snapshots WHERE ts <= ? AND ts > ? ORDER BY ts DESC LIMIT 1`, t, t - window);
}

/**
 * Per dimension, the value of the last bucket that starts before `t` (and no earlier than `t - since`): the state
 * at the end of a period that ends at `t`. A bucket starting at `t` already describes the next period.
 */
async function latestRollup(db: D1Database, metric: string, grain: Grain, t: number, since = 3 * DAY) {
  const rows = await q<{ dim: string; value: number | null; extra: string | null; bucket: number }>(
    db,
    `SELECT m.dim, m.value, m.extra, m.bucket FROM metric_rollup m
     JOIN (SELECT dim, MAX(bucket) AS b FROM metric_rollup WHERE metric = ?1 AND grain = ?2 AND bucket < ?3 AND bucket >= ?4 GROUP BY dim) l
       ON l.dim = m.dim AND l.b = m.bucket
     WHERE m.metric = ?1 AND m.grain = ?2`,
    metric, grain, t, t - since,
  );
  return new Map(rows.map((r) => [r.dim, { value: r.value, extra: r.extra ? safeJson(r.extra) : null, bucket: r.bucket }]));
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** The last block of the period (or the last one ingested while it is open). */
async function lastBlock(c: Ctx): Promise<number | null> {
  const r = await first<{ n: number | null }>(c.db, `SELECT MAX(num) AS n FROM blocks WHERE ts < ?`, c.end);
  return r?.n ?? null;
}

function header(c: Ctx, kind: ReportKind, block: number | null): Report {
  return {
    kind, period: c.period, start: iso(c.start), end: iso(c.fullEnd),
    previous: { start: iso(c.prevStart), end: iso(c.prevEnd) },
    complete: c.complete, generated_at: iso(c.now), as_of_block: block, notes: c.notes,
  };
}

// ------------------------------------------------------------------ witnesses

async function witnessReport(c: Ctx): Promise<Report> {
  const { db } = c;
  const p = await pricesAt(db, c.end);
  const pxp = (vests: number | null | undefined) => r3(((Number(vests) || 0) / 1e6) * p.vestsToPixa);

  const actionsOf = async (from: number, to: number) => {
    const t = await one(db,
      `SELECT COALESCE(SUM(approve = 1), 0) AS approvals, COALESCE(SUM(approve = 0), 0) AS removals, COUNT(DISTINCT voter) AS voters,
              COALESCE(SUM(CASE WHEN approve = 1 THEN voter_vests END), 0) AS added, COALESCE(SUM(CASE WHEN approve = 0 THEN voter_vests END), 0) AS removed
       FROM witness_votes_log WHERE ts >= ? AND ts < ?`, from, to);
    return { approvals: t.approvals ?? 0, removals: t.removals ?? 0, voters: t.voters ?? 0, stake_added_pxp: pxp(t.added), stake_removed_pxp: pxp(t.removed) };
  };
  const byWitness = await q(db,
    `SELECT witness, SUM(approve = 1) AS approvals, SUM(approve = 0) AS removals, COUNT(DISTINCT voter) AS voters,
            COALESCE(SUM(CASE WHEN approve = 1 THEN voter_vests END), 0) AS added, COALESCE(SUM(CASE WHEN approve = 0 THEN voter_vests END), 0) AS removed
     FROM witness_votes_log WHERE ts >= ? AND ts < ? GROUP BY witness`, c.start, c.end);
  const vote_actions = byWitness
    .map((w) => ({
      witness: w.witness, approvals: w.approvals, removals: w.removals, net: w.approvals - w.removals, voters: w.voters,
      stake_added_pxp: pxp(w.added), stake_removed_pxp: pxp(w.removed), stake_net_pxp: r3((pxp(w.added) ?? 0) - (pxp(w.removed) ?? 0)),
    }))
    .sort((a, b) => b.approvals + b.removals - (a.approvals + a.removals) || b.net - a.net);

  // Ranking at the end of the period against the end of the previous one.
  const [now, before] = await Promise.all([witnessesAt(db, c.end), witnessesAt(db, c.start)]);
  if (!now) c.notes.push("Ranking, interest rates, parameters, feeds and versions come from the Tower's witness snapshots, which start when the Tower was deployed: none cover this period.");
  const prevPos = new Map((before?.ranked ?? []).map((w) => [w.witness, w.position]));
  const elected = (w: Row) => w.rank !== null && w.rank !== undefined;
  const ranking = (now?.ranked ?? []).map((w) => ({
    witness: w.witness, position: w.position, votes_pxp: pxp(Number(w.votes)), elected: elected(w),
    // Without a snapshot at the start of the period the change is unknown (null); "new" means it was not ranked then.
    previous_position: prevPos.get(w.witness) ?? null,
    change: !before ? null : prevPos.has(w.witness) ? prevPos.get(w.witness)! - w.position : "new",
  }));
  const electedNow = new Set((now?.ranked ?? []).filter(elected).map((w) => w.witness));
  const electedBefore = new Set((before?.ranked ?? []).filter(elected).map((w) => w.witness));
  const electedList = (now?.ranked ?? []).filter(elected);
  const bench = (now?.ranked ?? []).filter((w) => !elected(w));
  const last = electedList[electedList.length - 1];
  const gaps = now
    ? {
      elected_seats: electedList.length,
      first_to_last_elected_pxp: last ? pxp(Number(electedList[0].votes) - Number(last.votes)) : null,
      last_elected_to_first_bench_pxp: last && bench[0] ? pxp(Number(last.votes) - Number(bench[0].votes)) : null,
      bench: bench.length,
    }
    : null;
  if (now && !bench.length) c.notes.push("Every witness with a signing key is elected: there is no bench, so no gap to the first runner-up.");

  // Accounts with the most stake that changed a witness vote or their proxy.
  const voteMoves = await q(db,
    `SELECT voter AS account, group_concat(CASE WHEN approve = 1 THEN witness END) AS added, group_concat(CASE WHEN approve = 0 THEN witness END) AS removed
     FROM witness_votes_log WHERE ts >= ? AND ts < ? GROUP BY voter`, c.start, c.end);
  const proxyMoves = await q(db,
    `SELECT substr(field, 7) AS account, new_value AS proxy FROM witness_events WHERE field LIKE 'proxy:%' AND ts >= ? AND ts < ? ORDER BY block`, c.start, c.end);
  const movers = new Map<string, { account: string; added: string[]; removed: string[]; proxy: string | null; proxy_changed: boolean }>();
  for (const m of voteMoves) movers.set(m.account, { account: m.account, added: splitList(m.added), removed: splitList(m.removed), proxy: null, proxy_changed: false });
  for (const m of proxyMoves) {
    const e = movers.get(m.account) ?? { account: m.account, added: [], removed: [], proxy: null, proxy_changed: false };
    e.proxy = m.proxy || null;
    e.proxy_changed = true;
    movers.set(m.account, e);
  }
  const stakes = await stakeOf(db, [...movers.keys()]);
  const moverList = [...movers.values()]
    .map((m) => ({ ...m, governance_pxp: pxp(stakes.get(m.account) ?? 0) }))
    .sort((a, b) => (b.governance_pxp ?? 0) - (a.governance_pxp ?? 0))
    .slice(0, 20);

  // Block production.
  const productionOf = async (from: number, to: number) => {
    const t = await one(db, `SELECT (SELECT COUNT(*) FROM blocks WHERE ts >= ?1 AND ts < ?2) AS produced, (SELECT COUNT(*) FROM witness_missed WHERE ts >= ?1 AND ts < ?2) AS missed`, from, to);
    const scheduled = (t.produced ?? 0) + (t.missed ?? 0);
    return { scheduled, produced: t.produced ?? 0, missed: t.missed ?? 0, completion: scheduled ? r6((t.produced ?? 0) / scheduled) : null };
  };
  const produced = await q(db, `SELECT witness, COUNT(*) AS n FROM blocks WHERE ts >= ? AND ts < ? GROUP BY witness`, c.start, c.end);
  const missed = await q(db, `SELECT witness, COUNT(*) AS n FROM witness_missed WHERE ts >= ? AND ts < ? GROUP BY witness`, c.start, c.end);
  const prod = new Map<string, { produced: number; missed: number }>();
  for (const r of produced) prod.set(r.witness, { produced: r.n, missed: 0 });
  for (const r of missed) prod.set(r.witness, { produced: prod.get(r.witness)?.produced ?? 0, missed: r.n });
  const worst = await q(db, `SELECT (ts / 86400) * 86400 AS day, COUNT(*) AS n FROM witness_missed WHERE ts >= ? AND ts < ? GROUP BY day ORDER BY n DESC LIMIT 5`, c.start, c.end);
  const prodNow = await productionOf(c.start, c.end);
  const electedMisses = [...prod].filter(([w]) => electedNow.has(w)).reduce((t, [, v]) => t + v.missed, 0);
  const production = {
    ...prodNow,
    previous: await productionOf(c.prevStart, c.prevEnd),
    elected_share_of_misses: prodNow.missed && now ? r6(electedMisses / prodNow.missed) : null,
    by_witness: [...prod]
      .map(([witness, v]) => ({ witness, produced: v.produced, missed: v.missed, miss_rate: v.produced + v.missed ? r6(v.missed / (v.produced + v.missed)) : null }))
      .sort((a, b) => b.missed - a.missed || b.produced - a.produced),
    worst_days: worst.map((w) => ({ day: isoDate(w.day), missed: w.n })),
  };

  // Interest rate, parameters, feeds and versions at the end of the period.
  const chainEnd = await chainAt(db, c.end, 2 * DAY);
  const changes = await q(db,
    `SELECT witness, field, old_value, new_value, ts FROM witness_events
     WHERE field IN ('pxs_interest_rate','account_creation_fee','maximum_block_size','signing_key','signing_key_hex') AND ts >= ? AND ts < ? ORDER BY block, pos`,
    c.start, c.end);
  const ws = now?.ranked ?? [];
  const rates = ws.map((w) => (w.interest_rate === null || w.interest_rate === undefined ? null : w.interest_rate / 100)).filter((x): x is number => x !== null);
  const interest_rate = {
    median_pct: chainEnd?.pxs_interest_rate !== null && chainEnd?.pxs_interest_rate !== undefined ? chainEnd.pxs_interest_rate / 100 : median(rates),
    min_pct: rates.length ? Math.min(...rates) : null,
    max_pct: rates.length ? Math.max(...rates) : null,
    by_witness: ws.map((w) => ({ witness: w.witness, rate_pct: w.interest_rate === null || w.interest_rate === undefined ? null : w.interest_rate / 100 })),
    changes: changes.filter((x) => x.field === "pxs_interest_rate").map((x) => ({
      witness: x.witness, from_pct: x.old_value === null ? null : Number(x.old_value) / 100, to_pct: Number(x.new_value) / 100, at: iso(x.ts),
    })),
  };
  const parameters = {
    by_witness: ws.map((w) => ({ witness: w.witness, account_creation_fee_pixa: (w.creation_fee ?? 0) / 1e3, maximum_block_size: w.max_block_size })),
    changes: changes.filter((x) => x.field === "account_creation_fee" || x.field === "maximum_block_size").map((x) => ({
      witness: x.witness, field: x.field,
      from: x.old_value === null ? null : x.field === "account_creation_fee" ? Number(x.old_value) / 1e3 : Number(x.old_value),
      to: x.field === "account_creation_fee" ? Number(x.new_value) / 1e3 : Number(x.new_value), at: iso(x.ts),
    })),
  };
  const feedsOf = electedList.filter((w) => w.feed_base).map((w) => w.feed_quote / w.feed_base);
  const feedMedian = median(feedsOf);
  const ageMin = (w: Row) => (w.last_feed_ts ? (now!.ts - w.last_feed_ts) / 60 : null);
  const feeds = {
    median_pixa_per_pxs: r3(feedMedian),
    age_buckets: now ? countBuckets(electedList.map(ageMin)) : null,
    by_witness: electedList.map((w) => ({
      witness: w.witness, pixa_per_pxs: w.feed_base ? r3(w.feed_quote / w.feed_base) : null,
      age_hours: ageMin(w) === null ? null : r3(ageMin(w)! / 60),
      deviation: w.feed_base && feedMedian ? r6(w.feed_quote / w.feed_base / feedMedian - 1) : null,
    })),
  };
  const versionCount = new Map<string, number>();
  for (const w of ws) versionCount.set(w.running_version ?? "unknown", (versionCount.get(w.running_version ?? "unknown") ?? 0) + 1);
  const versions = {
    majority: chainEnd?.majority_version ?? null,
    counts: Object.fromEntries(versionCount),
    by_witness: ws.map((w) => ({ witness: w.witness, running: w.running_version, hardfork_vote: w.hf_version_vote })),
  };

  // Concentration uses current balances: only meaningful for a period that just ended.
  let concentration: unknown = null;
  if (c.now - c.end < 36 * HOUR) {
    const rows = await q<{ account: string; w: number }>(db,
      `SELECT account, vests + COALESCE(proxied_vests, 0) AS w FROM balances WHERE proxy IS NULL AND witnesses_voted_for > 0 ORDER BY w DESC`);
    const total = rows.reduce((t, r) => t + r.w, 0);
    const share = (k: number) => (total ? r6(rows.slice(0, k).reduce((t, r) => t + r.w, 0) / total) : null);
    const links = await one(db, `SELECT COUNT(*) AS n FROM witness_votes`);
    concentration = {
      top1: share(1), top5: share(5), top10: share(10), top20: share(20), top50: share(50),
      entities: rows.length, vote_links: links.n ?? 0, largest: rows[0] ? { account: rows[0].account, pxp: pxp(rows[0].w) } : null, as_of: iso(c.now),
    };
  } else {
    c.notes.push("Vote concentration is measured from current balances, so it is only given for a period that has just ended.");
  }

  const key_changes = changes
    .filter((x) => x.field === "signing_key" || x.field === "signing_key_hex")
    .map((x) => ({ witness: x.witness, at: iso(x.ts), disabled: isNullKey(x.new_value) || /^0+$/.test(String(x.new_value).replace(/^0x/, "")) }));
  const producer = await q(db, `SELECT account, SUM(vests) AS v FROM rewards WHERE type = 'producer' AND ts >= ? AND ts < ? GROUP BY account ORDER BY v DESC`, c.start, c.end);

  return {
    ...header(c, "witnesses", await lastBlock(c)),
    summary: {
      ...(await actionsOf(c.start, c.end)), previous: await actionsOf(c.prevStart, c.prevEnd),
      completion: production.completion, missed: production.missed, elected: now ? electedList.length : null,
      entered: before ? [...electedNow].filter((w) => !electedBefore.has(w)) : [],
      left: before ? [...electedBefore].filter((w) => !electedNow.has(w)) : [],
    },
    vote_actions, ranking, gaps, movers: moverList, production, interest_rate, parameters, feeds, versions, concentration, key_changes,
    producer_rewards: producer.map((r) => ({ witness: r.account, pxp: pxp(r.v) })),
  };
}

function splitList(s: string | null): string[] {
  return s ? [...new Set(s.split(",").filter(Boolean))] : [];
}

function countBuckets(minutes: (number | null)[]) {
  const out: Record<string, number> = { "<15m": 0, "15-30m": 0, "30-60m": 0, "1-24h": 0, ">24h": 0 };
  for (const m of minutes) {
    const x = m ?? Infinity;
    if (x < 15) out["<15m"]++;
    else if (x < 30) out["15-30m"]++;
    else if (x < 60) out["30-60m"]++;
    else if (x < 1440) out["1-24h"]++;
    else out[">24h"]++;
  }
  return out;
}

/** Governance stake of accounts: own VESTS plus stake proxied to them (current balances). */
async function stakeOf(db: D1Database, accounts: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < accounts.length; i += 90) {
    const list = accounts.slice(i, i + 90);
    const rows = await q<{ account: string; v: number }>(db,
      `SELECT account, vests + COALESCE(proxied_vests, 0) AS v FROM balances WHERE account IN (${list.map(() => "?").join(",")})`, ...list);
    for (const r of rows) out.set(r.account, r.v);
  }
  return out;
}

// ------------------------------------------------------------------ finance

async function financeReport(c: Ctx): Promise<Report> {
  const { db, cfg } = c;
  const p = await pricesAt(db, c.end);
  const a = await chainAt(db, c.start);
  const b = (await chainAt(db, c.end)) ?? (await chainAt(db, c.end, 2 * DAY));
  if (!a || !b) c.notes.push("Supply, prices and balances come from the Tower's snapshots, which start when the Tower was deployed: figures that need them are empty before that.");
  const u = (x: number | null | undefined) => (x === null || x === undefined ? null : r3(x / 1e3));
  const pxsFeed = (s: Row | null) => (s?.feed_base ? s.feed_quote / s.feed_base : null);
  const supplyOf = (s: Row | null) =>
    s ? {
      current_supply_pixa: u(s.current_supply), pxs_supply: u(s.pxs_supply), pxs_outside_dpf: u((s.pxs_supply ?? 0) - (s.dpf_pxs ?? 0)),
      virtual_supply_pixa: u(s.virtual_supply), staked_pixa: u(s.vesting_fund_pixa), liquid_pixa: u(s.liquid_pixa), liquid_pxs: u(s.liquid_pxs),
      dpf_pxs: u(s.dpf_pxs), debt_ratio: s.virtual_supply && pxsFeed(s) ? r6(((s.pxs_supply / 1e3) * pxsFeed(s)!) / (s.virtual_supply / 1e3)) : null,
    } : null;
  const feedRange = await one(db,
    `SELECT MIN(value) AS lo, MAX(value) AS hi FROM metric_rollup WHERE metric = 'feed_price' AND grain = 'hour' AND dim = '' AND bucket >= ? AND bucket < ?`, c.start, c.end);
  const split = await latestRollup(db, "supply_split", "hour", c.end);

  const sum = async (sql: string, ...params: unknown[]) => Number((await one(db, sql, ...params)).v ?? 0);
  const range = [c.start, c.end] as const;
  const inflationDays = await q(db, `SELECT dim, SUM(value) AS v, COUNT(*) AS n FROM metric_rollup WHERE metric = 'inflation' AND grain = 'day' AND bucket >= ? AND bucket < ? GROUP BY dim`, ...range);
  const infl = new Map(inflationDays.map((r) => [r.dim, r]));
  const rateDays = await q(db, `SELECT value FROM metric_rollup WHERE metric = 'inflation_rate' AND grain = 'day' AND dim = '' AND bucket >= ? AND bucket < ? AND value IS NOT NULL`, ...range);
  const supplyDays = infl.get("")?.n ?? 0;

  const burns = await one(db,
    `SELECT (SELECT COALESCE(SUM(pixa), 0) FROM ledger_events WHERE kind = 'burn' AND ts >= ?1 AND ts < ?2) AS pixa_null,
            (SELECT COALESCE(SUM(pxs), 0) FROM ledger_events WHERE kind = 'burn' AND ts >= ?1 AND ts < ?2) AS pxs_null,
            (SELECT COALESCE(SUM(amount_in), 0) FROM market_events WHERE op = 'fill_collateralized_convert_request' AND ts >= ?1 AND ts < ?2) AS pixa_converted,
            (SELECT COALESCE(SUM(amount_out), 0) FROM market_events WHERE op = 'fill_collateralized_convert_request' AND ts >= ?1 AND ts < ?2) AS pxs_created,
            (SELECT COUNT(*) FROM market_events WHERE op = 'fill_collateralized_convert_request' AND ts >= ?1 AND ts < ?2) AS pixa_requests,
            (SELECT COALESCE(SUM(amount_in), 0) FROM market_events WHERE op = 'fill_convert_request' AND ts >= ?1 AND ts < ?2) AS pxs_converted,
            (SELECT COALESCE(SUM(amount_out), 0) FROM market_events WHERE op = 'fill_convert_request' AND ts >= ?1 AND ts < ?2) AS pixa_created,
            (SELECT COUNT(*) FROM market_events WHERE op = 'fill_convert_request' AND ts >= ?1 AND ts < ?2) AS pxs_requests`, ...range);
  const collateral = await one(db,
    `SELECT COALESCE(SUM(c.amount_in), 0) AS pixa, COUNT(*) AS n FROM market_events c
     WHERE c.op = 'collateralized_convert' AND c.ts < ?1 AND NOT EXISTS (
       SELECT 1 FROM market_events f WHERE f.op = 'fill_collateralized_convert_request' AND f.account = c.account
         AND json_extract(f.detail, '$.requestid') = json_extract(c.detail, '$.requestid') AND f.ts < ?1 AND f.block >= c.block)`, c.end);

  const savingsMoves = (op: string) => q(db,
    `SELECT CASE WHEN op = 'transfer_to_savings' THEN sender ELSE receiver END AS account, asset, SUM(amount) AS amount FROM transfers
     WHERE op = ? AND asset IN ('PIXA','PXS') AND ts >= ? AND ts < ? GROUP BY 1, asset`, op, ...range);
  const rank = (rows: Row[], k = 10) => rows
    .map((r) => ({ account: r.account, asset: r.asset, amount: u(r.amount), pixa_eq: r3((r.amount / 1e3) * (r.asset === "PXS" ? p.pixaPerPxs : 1)) }))
    .sort((x, y) => (y.pixa_eq ?? 0) - (x.pixa_eq ?? 0)).slice(0, k);
  const savingsGauge = await latestRollup(db, "pxs_savings", "hour", c.end);
  const interest = await one(db, `SELECT COALESCE(SUM(pxs), 0) AS pxs, COUNT(DISTINCT account) AS n FROM ledger_events WHERE kind = 'interest' AND ts >= ? AND ts < ?`, ...range);

  const stakeTop = (op: string) => q(db,
    `SELECT account, SUM(pixa) AS pixa FROM stake_events WHERE op = ? AND ts >= ? AND ts < ? GROUP BY account ORDER BY pixa DESC LIMIT 10`, op, ...range);
  const powerUp = await sum(`SELECT COALESCE(SUM(pixa), 0) AS v FROM stake_events WHERE op = 'power_up' AND ts >= ? AND ts < ?`, ...range);
  const powerDown = await sum(`SELECT COALESCE(SUM(pixa), 0) AS v FROM stake_events WHERE op = 'power_down' AND ts >= ? AND ts < ?`, ...range);
  const started = await q(db,
    `SELECT account, vests, ts FROM stake_events WHERE op = 'power_down_set' AND vests > 0 AND ts >= ? AND ts < ? ORDER BY vests DESC LIMIT 10`, ...range);
  const queue = await latestRollup(db, "powerdown_queue", "day", c.end);
  const delegated = await latestRollup(db, "delegated_total", "hour", c.end);
  const flows = await q(db,
    `WITH d AS (SELECT s.vests, (SELECT p.vests FROM stake_events p WHERE p.op = 'delegate' AND p.account = s.account AND p.counterparty = s.counterparty
               AND (p.block < s.block OR (p.block = s.block AND p.pos < s.pos)) ORDER BY p.block DESC, p.pos DESC LIMIT 1) AS prev
             FROM stake_events s WHERE s.op = 'delegate' AND s.ts >= ?1 AND s.ts < ?2)
     SELECT SUM(CASE WHEN vests > 0 AND COALESCE(prev, 0) = 0 THEN 1 ELSE 0 END) AS started,
            SUM(CASE WHEN vests > 0 AND COALESCE(prev, 0) > 0 THEN 1 ELSE 0 END) AS changed,
            SUM(CASE WHEN vests = 0 THEN 1 ELSE 0 END) AS removed FROM d`, ...range);

  const tr = await one(db,
    `SELECT COUNT(*) AS n, COUNT(DISTINCT sender) AS senders, COALESCE(SUM(CASE WHEN asset = 'PIXA' THEN amount END), 0) AS pixa,
            COALESCE(SUM(CASE WHEN asset = 'PXS' THEN amount END), 0) AS pxs
     FROM transfers WHERE op IN ('transfer','fill_recurrent_transfer') AND asset IN ('PIXA','PXS') AND ts >= ? AND ts < ?`, ...range);
  const market = await one(db,
    `SELECT COUNT(*) AS trades, COALESCE(SUM(CASE WHEN asset_in = 'PIXA' THEN amount_in WHEN asset_out = 'PIXA' THEN amount_out ELSE 0 END), 0) AS pixa,
            COALESCE(SUM(CASE WHEN asset_in = 'PXS' THEN amount_in WHEN asset_out = 'PXS' THEN amount_out ELSE 0 END), 0) AS pxs
     FROM market_events WHERE op = 'fill_order' AND ts >= ? AND ts < ?`, ...range);
  const escrow = await one(db,
    `SELECT COALESCE(SUM(CASE WHEN op = 'escrow_transfer' THEN amount_in ELSE -amount_in END), 0) AS pixa,
            COALESCE(SUM(CASE WHEN op = 'escrow_transfer' THEN amount_out ELSE -amount_out END), 0) AS pxs
     FROM market_events WHERE op IN ('escrow_transfer','escrow_release','escrow_rejected') AND asset_in = 'PIXA' AND ts < ?`, c.end);

  let exchanges: unknown = { configured: false };
  if (cfg.exchangeAccounts.size) {
    const list = [...cfg.exchangeAccounts];
    const ex = `(SELECT value FROM json_each(?1))`;
    const flow = await one(db,
      `SELECT COALESCE(SUM(CASE WHEN receiver IN ${ex} AND asset = 'PIXA' THEN amount END), 0) AS pixa_in,
              COALESCE(SUM(CASE WHEN sender IN ${ex} AND asset = 'PIXA' THEN amount END), 0) AS pixa_out,
              COALESCE(SUM(CASE WHEN receiver IN ${ex} AND asset = 'PXS' THEN amount END), 0) AS pxs_in,
              COALESCE(SUM(CASE WHEN sender IN ${ex} AND asset = 'PXS' THEN amount END), 0) AS pxs_out
       FROM transfers WHERE op IN ('transfer','fill_recurrent_transfer') AND ts >= ?2 AND ts < ?3
         AND (receiver IN ${ex} OR sender IN ${ex})`, JSON.stringify(list), ...range);
    const holdings = await latestRollup(db, "exchange_holdings", "hour", c.end);
    exchanges = {
      configured: true, accounts: list, pixa: holdings.get("pixa")?.value ?? null, pxs: holdings.get("pxs")?.value ?? null,
      pixa_in: u(flow.pixa_in), pixa_out: u(flow.pixa_out), pxs_in: u(flow.pxs_in), pxs_out: u(flow.pxs_out),
    };
  } else {
    c.notes.push("Exchange holdings are empty until the exchange deposit accounts are listed in EXCHANGE_ACCOUNTS.");
  }

  const daily = c.period === "day" ? [] : await dailyFinance(db, c.start, c.end);
  return {
    ...header(c, "finance", await lastBlock(c)),
    prices: {
      feed_open: r3(pxsFeed(a) ?? ((await pricesAt(db, c.start)).pixaPerPxs || null)), feed_close: r3(pxsFeed(b) ?? (p.pixaPerPxs || null)),
      feed_low: r3(feedRange.lo), feed_high: r3(feedRange.hi),
      market_last: r3(b?.market_last), market_bid: r3(b?.market_bid), market_ask: r3(b?.market_ask), unit: "PIXA per PXS",
    },
    supply: {
      start: supplyOf(a), end: supplyOf(b),
      change: a && b ? {
        pixa: u(b.current_supply - a.current_supply), pxs: u(b.pxs_supply - a.pxs_supply), virtual_pixa: u(b.virtual_supply - a.virtual_supply),
      } : null,
      split: Object.fromEntries([...split].map(([dim, v]) => [dim, { pixa_eq: r3(v.value), share: r6((v.extra as Row | null)?.share) }])),
    },
    inflation: {
      new_supply_pixa_eq: supplyDays ? r3(infl.get("")?.v) : null, days_measured: supplyDays,
      yearly_rate: rateDays.length ? r6(rateDays.reduce((t, r) => t + r.value, 0) / rateDays.length) : null,
      by_destination: Object.fromEntries(["authors", "curators", "beneficiaries", "witnesses", "dpf"].map((k) => [k, r3(infl.get(k)?.v ?? 0)])),
      split: b ? {
        content: b.content_reward_percent === null ? null : b.content_reward_percent / 10000,
        stakers: b.vesting_reward_percent === null ? null : b.vesting_reward_percent / 10000,
        dpf: b.proposal_fund_percent === null ? null : b.proposal_fund_percent / 10000,
      } : null,
    },
    burns: {
      pixa_null: u(burns.pixa_null), pxs_null: u(burns.pxs_null), pixa_converted: u(burns.pixa_converted),
      conversion_fee_pixa: u(burns.pixa_converted / 21), pxs_converted: u(burns.pxs_converted),
    },
    conversions: {
      pixa_to_pxs: { requests: burns.pixa_requests, pixa_in: u(burns.pixa_converted), pxs_out: u(burns.pxs_created) },
      pxs_to_pixa: { requests: burns.pxs_requests, pxs_in: u(burns.pxs_converted), pixa_out: u(burns.pixa_created) },
      collateral_locked_pixa: u(collateral.pixa), open_requests: collateral.n ?? 0,
    },
    savings: {
      pxs_held: savingsGauge.get("")?.value ?? null, holders: savingsGauge.get("holders")?.value ?? null,
      deposits: rank(await savingsMoves("transfer_to_savings")), withdrawals: rank(await savingsMoves("fill_transfer_from_savings")),
      interest_pxs: u(interest.pxs), interest_accounts: interest.n ?? 0,
    },
    stake: {
      power_up_pixa: u(powerUp), power_down_pixa: u(powerDown), net_pixa: u(powerUp - powerDown),
      top_power_ups: (await stakeTop("power_up")).map((r) => ({ account: r.account, pixa: u(r.pixa) })),
      top_power_downs: (await stakeTop("power_down")).map((r) => ({ account: r.account, pixa: u(r.pixa) })),
      largest_started: started.map((r) => ({ account: r.account, pxp: r3((r.vests / 1e6) * p.vestsToPixa), at: iso(r.ts) })),
      scheduled_7d_pixa: queue.get("7d")?.value ?? null, scheduled_30d_pixa: queue.get("30d")?.value ?? null,
    },
    delegations: {
      total_pxp: delegated.get("")?.value ?? null, started: flows[0]?.started ?? 0, changed: flows[0]?.changed ?? 0, removed: flows[0]?.removed ?? 0,
    },
    transfers: {
      count: tr.n ?? 0, senders: tr.senders ?? 0, pixa: u(tr.pixa), pxs: u(tr.pxs),
      value_pixa_eq: r3((tr.pixa ?? 0) / 1e3 + ((tr.pxs ?? 0) / 1e3) * p.pixaPerPxs),
    },
    exchanges,
    market: { trades: market.trades ?? 0, pixa: u(market.pixa), pxs: u(market.pxs) },
    escrow: { pixa: u(Math.max(0, escrow.pixa ?? 0)), pxs: u(Math.max(0, escrow.pxs ?? 0)) },
    daily,
  };
}

/** Day-by-day figures of a week or a month. */
async function dailyFinance(db: D1Database, from: number, to: number) {
  const rows = await q<{ metric: string; dim: string; bucket: number; value: number | null }>(db,
    `SELECT metric, dim, bucket, value FROM metric_rollup WHERE grain = 'day' AND bucket >= ? AND bucket < ?
       AND ((metric IN ('inflation','feed_price','pxs_debt_ratio') AND dim = '') OR (metric = 'transfer_activity' AND dim IN ('','pixa','pxs'))
         OR (metric = 'power_flow' AND dim IN ('up','down')) OR (metric = 'burns' AND dim IN ('pixa_null','pxs_null')))`, from, to);
  const days = new Map<number, Row>();
  for (const r of rows) {
    const d = days.get(r.bucket) ?? { day: isoDate(r.bucket) };
    d[r.dim ? `${r.metric}:${r.dim}` : r.metric] = r3(r.value);
    days.set(r.bucket, d);
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({
    day: d.day, new_supply_pixa_eq: d.inflation ?? null, feed: d.feed_price ?? null, debt_ratio: d.pxs_debt_ratio ?? null,
    transfers: d["transfer_activity"] ?? null, transferred_pixa: d["transfer_activity:pixa"] ?? null, transferred_pxs: d["transfer_activity:pxs"] ?? null,
    power_up_pixa: d["power_flow:up"] ?? null, power_down_pixa: d["power_flow:down"] ?? null,
    burned_pixa: d["burns:pixa_null"] ?? null, burned_pxs: d["burns:pxs_null"] ?? null,
  }));
}

// ------------------------------------------------------------------ network statistics

async function statisticsReport(c: Ctx): Promise<Report> {
  const { db } = c;
  const p = await pricesAt(db, c.end);
  const range = [c.start, c.end] as const;
  const prev = [c.prevStart, c.prevEnd] as const;
  const USERS = `is_system = 0 AND is_portal = 0`;
  const FIRST = `MIN(COALESCE(first_vote_ts, 1e12), COALESCE(first_post_ts, 1e12), COALESCE(first_comment_ts, 1e12))`;

  const accounts = await one(db,
    `SELECT (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts < ?2) AS registered,
            (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts < ?2 AND ${FIRST} < ?2) AS ever_active,
            (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts >= ?1 AND created_ts < ?2) AS created,
            (SELECT COUNT(*) FROM accounts WHERE ${USERS} AND created_ts >= ?1 AND created_ts < ?2 AND ${FIRST} < 1e12) AS activated`, ...range);
  const firstDays = await q<{ d: number }>(db,
    `SELECT (${FIRST} - created_ts) / 86400.0 AS d FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ? AND ${FIRST} < 1e12`, ...range);
  const createdPrev = await one(db, `SELECT COUNT(*) AS n FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ?`, ...prev);
  const creators = await q(db, `SELECT creator, COUNT(*) AS n FROM accounts WHERE created_ts >= ? AND created_ts < ? AND creator IS NOT NULL GROUP BY creator ORDER BY n DESC LIMIT 10`, ...range);
  const activeOf = async (from: number, to: number) => (await one(db, `SELECT COUNT(DISTINCT account) AS n FROM op_log WHERE ts >= ? AND ts < ? AND ${ACTIVE}`, from, to)).n ?? 0;
  const dailyActive = await q<{ value: number }>(db, `SELECT value FROM metric_rollup WHERE metric = 'active_accounts' AND grain = 'day' AND dim = '' AND bucket >= ? AND bucket < ?`, ...range);

  const apps = await q(db,
    `SELECT COALESCE(app, 'unknown') AS app, COUNT(*) AS n, COUNT(DISTINCT author) AS authors FROM posts
     WHERE kind IN ('artwork','blog','reply','other') AND created_ts >= ? AND created_ts < ? GROUP BY 1 ORDER BY n DESC LIMIT 10`, ...range);
  const cj = await q(db,
    `SELECT COALESCE(sub, '') AS id, COUNT(*) AS n, COUNT(DISTINCT account) AS accounts FROM op_log WHERE type = 'custom_json' AND ts >= ? AND ts < ?
     GROUP BY 1 ORDER BY n DESC LIMIT 10`, ...range);

  const contentOf = (from: number, to: number) => one(db,
    `SELECT COALESCE(SUM(kind = 'artwork'), 0) AS artworks, COALESCE(SUM(kind = 'blog'), 0) AS blog_posts, COALESCE(SUM(kind = 'reply'), 0) AS comments
     FROM posts WHERE kind IN ('artwork','blog','reply') AND created_ts >= ? AND created_ts < ?`, from, to);
  // All-time figures add up the daily rollups (kept forever) instead of scanning every event.
  const allTime = async (metric: string) => new Map((await q<{ dim: string; v: number }>(db,
    `SELECT dim, SUM(value) AS v FROM metric_rollup WHERE metric = ? AND grain = 'day' AND bucket < ? GROUP BY dim`, metric, c.end)).map((r) => [r.dim, r.v ?? 0]));
  const [artTotal, blogTotal, replyTotal, votesAll] = await Promise.all(["artworks_created", "blog_posts_created", "replies_created", "votes_cast"].map(allTime));
  const cumulative = { artworks: artTotal.get("") ?? 0, blog_posts: blogTotal.get("") ?? 0, comments: replyTotal.get("") ?? 0 };
  const votesOf = (from: number, to: number) => one(db,
    `SELECT COALESCE(SUM(sub = 'up'), 0) AS up, COALESCE(SUM(sub = 'down'), 0) AS down, COALESCE(SUM(sub = 'unvote'), 0) AS unvote
     FROM op_log WHERE type = 'vote' AND ts >= ? AND ts < ?`, from, to);
  const votesTotal = { up: votesAll.get("up") ?? 0, down: votesAll.get("down") ?? 0, unvote: votesAll.get("unvote") ?? 0 };

  const blocks = await one(db,
    `SELECT COUNT(*) AS blocks, COALESCE(SUM(tx_count), 0) AS tx, COALESCE(SUM(op_count), 0) AS ops, AVG(tx_count) AS avg_tx, MAX(tx_count) AS max_tx
     FROM blocks WHERE ts >= ? AND ts < ?`, ...range);
  const txPrev = await one(db, `SELECT COALESCE(SUM(tx_count), 0) AS tx FROM blocks WHERE ts >= ? AND ts < ?`, ...prev);
  const topOps = await q(db, `SELECT type, COUNT(*) AS n FROM op_log WHERE ts >= ? AND ts < ? GROUP BY type ORDER BY n DESC LIMIT 10`, ...range);

  const subscribers = await latestRollup(db, "portal_subscribers", "day", c.end, 400 * DAY);
  const gained = await q(db,
    `SELECT community, SUM(CASE WHEN action = 'subscribe' THEN 1 ELSE -1 END) AS n FROM community_ops
     WHERE action IN ('subscribe','unsubscribe') AND community IS NOT NULL AND ts >= ? AND ts < ? GROUP BY community`, ...range);
  const gainedOf = new Map(gained.map((g) => [g.community, g.n]));
  const titles = new Map((await q(db, `SELECT name, title FROM communities`)).map((r) => [r.name, r.title]));
  const portalPosts = (from: number, to: number) => q(db,
    `SELECT portal, COUNT(*) AS n FROM posts WHERE kind = 'blog' AND portal IS NOT NULL AND created_ts >= ? AND created_ts < ? GROUP BY portal ORDER BY n DESC LIMIT 10`, from, to);
  const tagsOf = (from: number, to: number) => q(db,
    `SELECT CAST(j.value AS TEXT) AS tag, COUNT(*) AS n FROM posts p, json_each(p.tags) j
     WHERE p.kind IN ('artwork','blog') AND p.tags IS NOT NULL AND p.created_ts >= ? AND p.created_ts < ? GROUP BY 1 ORDER BY n DESC LIMIT 10`, from, to);
  const topAllTime = async (metric: string) => q<{ dim: string; n: number }>(db,
    `SELECT dim, SUM(value) AS n FROM metric_rollup WHERE metric = ? AND grain = 'day' AND dim <> '' AND bucket < ? GROUP BY dim ORDER BY n DESC LIMIT 10`, metric, c.end);

  const bandsA = await latestRollup(db, "accounts_by_band", "day", c.end);
  const bandsS = await latestRollup(db, "stake_by_band", "day", c.end);
  if (!bandsA.size) c.notes.push("The stake distribution is computed from current balances once a day, so it is missing for periods the Tower did not see close.");

  const paid = await q<{ kind: string; author: string; permlink: string; v: number }>(db,
    `SELECT kind, author, permlink, COALESCE(total_payout_pxs, 0) / 1e3 AS v FROM posts WHERE paid = 1 AND payout_ts >= ? AND payout_ts < ?`, ...range);
  const roots = paid.filter((x) => x.kind === "artwork" || x.kind === "blog");
  const stats = (xs: typeof paid) => {
    const top = xs.reduce<(typeof xs)[number] | null>((m, r) => (!m || r.v > m.v ? r : m), null);
    return {
      posts: xs.length, total_pxs: r3(xs.reduce((t, r) => t + r.v, 0)), highest_pxs: top ? r3(top.v) : null,
      highest_post: top ? `${top.author}/${top.permlink}` : null, average_pxs: xs.length ? r3(xs.reduce((t, r) => t + r.v, 0) / xs.length) : null,
      median_pxs: r3(median(xs.map((r) => r.v))),
    };
  };

  // Artwork.
  const art = await one(db,
    `SELECT COUNT(*) AS artworks, COUNT(DISTINCT author) AS artists,
            (SELECT COUNT(*) FROM accounts WHERE first_artwork_ts >= ?1 AND first_artwork_ts < ?2) AS new_artists
     FROM posts WHERE kind = 'artwork' AND created_ts >= ?1 AND created_ts < ?2`, ...range);
  const formats = await q(db,
    `SELECT 'canvas:' || CASE WHEN MAX(width, height) <= 32 THEN '<=32' WHEN MAX(width, height) <= 64 THEN '<=64' WHEN MAX(width, height) <= 128 THEN '<=128'
              WHEN MAX(width, height) <= 256 THEN '<=256' WHEN MAX(width, height) <= 512 THEN '<=512' ELSE '>512' END AS k, COUNT(*) AS n
     FROM posts WHERE kind = 'artwork' AND width IS NOT NULL AND height IS NOT NULL AND created_ts >= ?1 AND created_ts < ?2 GROUP BY 1
     UNION ALL SELECT 'bytes:' || CASE WHEN body_bytes < 1024 THEN '<1KB' WHEN body_bytes < 10240 THEN '1-10KB' WHEN body_bytes < 102400 THEN '10-100KB' ELSE '>=100KB' END, COUNT(*)
     FROM posts WHERE kind = 'artwork' AND body_bytes IS NOT NULL AND created_ts >= ?1 AND created_ts < ?2 GROUP BY 1`, ...range);
  // Engagement within 7 days, for the artworks whose 7 days have passed: those published 7 days before the period.
  const engagement = await q<{ votes: number; comments: number }>(db,
    `SELECT (SELECT COUNT(*) FROM votes v WHERE v.author = p.author AND v.permlink = p.permlink AND v.percent <> 0 AND v.voter <> p.author AND v.ts < p.created_ts + 604800) AS votes,
            (SELECT COUNT(*) FROM posts x WHERE x.root_author = p.author AND x.root_permlink = p.permlink AND x.kind = 'reply' AND x.author <> p.author
               AND x.created_ts < p.created_ts + 604800) AS comments
     FROM posts p WHERE p.kind = 'artwork' AND p.created_ts >= ? AND p.created_ts < ?`, c.start - 7 * DAY, c.end - 7 * DAY);
  const topArtists = await q(db,
    `SELECT r.account, SUM(${pixaEq(p, "r.")}) AS v FROM rewards r JOIN posts x ON x.author = r.author AND x.permlink = r.permlink
     WHERE r.type = 'author' AND x.kind = 'artwork' AND r.ts >= ? AND r.ts < ? GROUP BY r.account ORDER BY v DESC, r.account LIMIT 10`, ...range);
  const loved = await q(db,
    `SELECT p.author AS account, COUNT(DISTINCT v.voter) AS n FROM posts p JOIN votes v ON v.author = p.author AND v.permlink = p.permlink
     WHERE p.kind = 'artwork' AND p.created_ts >= ?1 AND p.created_ts < ?2 AND v.ts < ?2 AND v.percent > 0 AND v.voter <> p.author
     GROUP BY p.author ORDER BY n DESC, p.author LIMIT 10`, ...range);
  const curators = await q(db,
    `SELECT account, SUM(vests) AS v FROM rewards WHERE type = 'curation' AND ts >= ? AND ts < ? GROUP BY account ORDER BY v DESC, account LIMIT 10`, ...range);
  const voters = await q(db,
    `SELECT v.voter AS account, COUNT(*) AS n FROM votes v JOIN posts p ON p.author = v.author AND p.permlink = v.permlink
     WHERE p.kind = 'artwork' AND v.percent > 0 AND v.voter <> v.author AND v.ts >= ? AND v.ts < ? GROUP BY v.voter ORDER BY n DESC, v.voter LIMIT 10`, ...range);

  return {
    ...header(c, "statistics", await lastBlock(c)),
    users: {
      registered: accounts.registered ?? 0, ever_active: accounts.ever_active ?? 0,
      new_accounts: accounts.created ?? 0, new_accounts_previous: createdPrev.n ?? 0,
      activated: accounts.activated ?? 0, activation_share: accounts.created ? r6(accounts.activated / accounts.created) : null,
      median_days_to_first_action: r3(median(firstDays.map((r) => r.d))),
      active_accounts: await activeOf(...range), active_accounts_previous: await activeOf(...prev),
      daily_active_average: dailyActive.length ? r3(dailyActive.reduce((t, r) => t + r.value, 0) / dailyActive.length) : null,
      creators: creators.map((r) => ({ creator: r.creator, accounts: r.n })),
    },
    apps: {
      posting: apps.map((r) => ({ app: r.app, posts_and_comments: r.n, authors: r.authors })),
      custom_json: cj.map((r) => ({ id: r.id, operations: r.n, accounts: r.accounts })),
    },
    content: { ...(await contentOf(...range)), previous: await contentOf(...prev), cumulative },
    votes: { ...(await votesOf(...range)), previous: await votesOf(...prev), cumulative: votesTotal },
    transactions: {
      blocks: blocks.blocks ?? 0, transactions: blocks.tx ?? 0, transactions_previous: txPrev.tx ?? 0, operations: blocks.ops ?? 0,
      per_block_average: r3(blocks.avg_tx), per_block_max: blocks.max_tx ?? null,
      top_operations: topOps.map((r) => ({ type: r.type, count: r.n })),
    },
    portals: {
      by_subscribers: [...subscribers].sort((x, y) => (y[1].value ?? 0) - (x[1].value ?? 0)).slice(0, 10)
        .map(([portal, v]) => ({ portal, title: titles.get(portal) ?? null, subscribers: v.value, gained: gainedOf.get(portal) ?? 0 })),
      by_posts: (await portalPosts(...range)).map((r) => ({ portal: r.portal, title: titles.get(r.portal) ?? null, posts: r.n })),
      by_posts_all_time: (await topAllTime("blog_posts_created")).map((r) => ({ portal: r.dim, title: titles.get(r.dim) ?? null, posts: r.n })),
    },
    tags: {
      period: (await tagsOf(...range)).map((r) => ({ tag: r.tag, posts: r.n })),
      all_time: (await topAllTime("tags_used")).map((r) => ({ tag: r.dim, posts: r.n })),
    },
    distribution: {
      bands: STAKE_BANDS.map((b) => {
        const a = bandsA.get(b.label);
        const s = bandsS.get(b.label);
        const ae = (a?.extra ?? {}) as Row;
        const se = (s?.extra ?? {}) as Row;
        return {
          band: b.label, accounts: a?.value ?? null, inactive: ae.inactive ?? null, effective_accounts: ae.effective ?? null,
          stake_share: r6(s?.value), pxp: r3(se.pxp), inactive_pxp: r3(se.inactive_pxp),
        };
      }),
    },
    payouts: { all: stats(paid), top_level: stats(roots), artworks: stats(roots.filter((x) => x.kind === "artwork")), blog_posts: stats(roots.filter((x) => x.kind === "blog")) },
    artwork: {
      artworks: art.artworks ?? 0, artists: art.artists ?? 0, new_artists: art.new_artists ?? 0,
      formats: Object.fromEntries(formats.map((r) => [r.k, r.n])),
      engagement_7d: {
        published_from: iso(c.start - 7 * DAY), published_to: iso(c.end - 7 * DAY), artworks: engagement.length,
        median_votes: median(engagement.map((r) => r.votes)), median_comments: median(engagement.map((r) => r.comments)),
      },
      top_artists_by_rewards: topArtists.map((r) => ({ account: r.account, pixa_eq: r3(r.v) })),
      top_artists_by_voters: loved.map((r) => ({ account: r.account, voters: r.n })),
      top_curators_by_rewards: curators.map((r) => ({ account: r.account, pxp: r3((r.v / 1e6) * p.vestsToPixa) })),
      top_curators_by_artworks_voted: voters.map((r) => ({ account: r.account, artworks: r.n })),
    },
  };
}

// ------------------------------------------------------------------ building, storing, reading

export async function buildReport(db: D1Database, cfg: TowerConfig, kind: ReportKind, period: ReportPeriod, start: number, now = Math.floor(Date.now() / 1000)) {
  const c = await context(db, cfg, period, bucketStart(start, period), now);
  const json = kind === "witnesses" ? await witnessReport(c) : kind === "finance" ? await financeReport(c) : await statisticsReport(c);
  return { json, md: renderMarkdown(json) };
}

/** Periods that closed with this day: the day itself, its ISO week on Sunday, its month on the last day. */
export function periodsClosedBy(day: number): { period: ReportPeriod; start: number }[] {
  const out: { period: ReportPeriod; start: number }[] = [{ period: "day", start: day }];
  if (day + DAY === bucketEnd(bucketStart(day, "week"), "week")) out.push({ period: "week", start: bucketStart(day, "week") });
  if (day + DAY === bucketEnd(bucketStart(day, "month"), "month")) out.push({ period: "month", start: bucketStart(day, "month") });
  return out;
}

/** Build and store the reports of every period that closed with `day`. Existing reports are left as they are. */
export async function storeClosedReports(db: D1Database, cfg: TowerConfig, day: number, now = Math.floor(Date.now() / 1000)) {
  const written: { kind: ReportKind; period: ReportPeriod; start: number; json: string; md: string }[] = [];
  for (const { period, start } of periodsClosedBy(day)) {
    for (const kind of REPORT_KINDS) {
      const exists = await first(db, `SELECT 1 AS x FROM reports WHERE kind = ? AND period = ? AND bucket = ?`, kind, period, start);
      if (exists) continue;
      const r = await buildReport(db, cfg, kind, period, start, now);
      const json = JSON.stringify(r.json);
      await db.prepare(`INSERT OR IGNORE INTO reports (kind, period, bucket, json, md, created_at) VALUES (?,?,?,?,?,?)`)
        .bind(kind, period, start, json, r.md, now).run();
      written.push({ kind, period, start, json, md: r.md });
    }
  }
  return written;
}

/** A stored report, or one built now for a period that is still open or was never stored. */
export async function getReport(db: D1Database, cfg: TowerConfig, kind: ReportKind, period: ReportPeriod, at: number, now = Math.floor(Date.now() / 1000)) {
  const start = bucketStart(at, period);
  const stored = await first<{ json: string; md: string; created_at: number }>(
    db, `SELECT json, md, created_at FROM reports WHERE kind = ? AND period = ? AND bucket = ?`, kind, period, start,
  );
  if (stored) return { json: JSON.parse(stored.json) as Report, md: stored.md, stored: true };
  const r = await buildReport(db, cfg, kind, period, start, now);
  return { ...r, stored: false };
}

export function reportKey(kind: ReportKind, period: ReportPeriod, start: number) {
  return `reports/${kind}/${period}/${isoDate(start)}`;
}

// ------------------------------------------------------------------ Markdown

const fmt = (x: unknown, digits = 0): string => {
  if (x === null || x === undefined || x === "") return "–";
  const n = Number(x);
  if (!Number.isFinite(n)) return String(x);
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
};
const fmt3 = (x: unknown) => {
  const n = Number(x);
  if (x === null || x === undefined || !Number.isFinite(n)) return "–";
  return fmt(n, Math.abs(n) >= 1000 ? 0 : Math.abs(n) >= 1 ? 2 : 3);
};
const pct = (x: unknown, digits = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(digits)}%`);
const signed = (x: unknown) => (x === null || x === undefined ? "–" : Number(x) > 0 ? `+${fmt3(x)}` : fmt3(x));
/** Counts (votes, ranks, subscribers): no decimals. */
const signedInt = (x: unknown) => (x === null || x === undefined ? "–" : Number(x) > 0 ? `+${fmt(x)}` : fmt(x));
const plural = (n: unknown, one: string, many: string) => `${fmt(n)} ${Number(n) === 1 ? one : many}`;
const NO_SNAPSHOT = "_Not available: no Tower snapshot covers this period._";
const table = (head: string[], rows: unknown[][]) =>
  rows.length ? [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map((x) => String(x ?? "–").replace(/\|/g, "\\|")).join(" | ")} |`)].join("\n") : "_None in this period._";
const periodName = (r: Report) => {
  const d = r.start.slice(0, 10);
  if (r.period === "day") return d;
  if (r.period === "week") return `week of ${d}`;
  return new Date(r.start).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
};

export function renderMarkdown(r: Report): string {
  const title = { witnesses: "Pixa witness report", finance: "Pixa finance report", statistics: "Pixa network statistics" }[r.kind];
  const out = [`# ${title}: ${periodName(r)}`, ""];
  out.push(`Period ${r.start.slice(0, 16).replace("T", " ")} to ${r.end.slice(0, 16).replace("T", " ")} UTC${r.complete ? "" : " (still open)"}, compared with the ${r.period} before. Data: Pixa Tower, block ${fmt(r.as_of_block)}.`, "");
  const body = r.kind === "witnesses" ? mdWitnesses(r) : r.kind === "finance" ? mdFinance(r) : mdStatistics(r);
  out.push(...body);
  if (r.notes.length) out.push("", "## Notes", "", ...r.notes.map((n) => `- ${n}`));
  return out.join("\n") + "\n";
}

function mdWitnesses(r: Report): string[] {
  const s = r.summary as Row;
  const prod = r.production as Row;
  const out: string[] = [];
  out.push("## Summary", "",
    `- ${plural(s.approvals, "approval", "approvals")} and ${plural(s.removals, "removal", "removals")} from ${plural(s.voters, "voter", "voters")} (before: ${fmt(s.previous.approvals)} and ${fmt(s.previous.removals)}).`,
    `- ${fmt3(s.stake_added_pxp)} PXP of votes added and ${fmt3(s.stake_removed_pxp)} PXP removed.`,
    `- Blocks: ${pct(prod.completion, 3)} of ${plural(prod.scheduled, "slot", "slots")} produced, ${fmt(prod.missed)} missed (before: ${fmt(prod.previous.missed)}).`,
    ...(s.elected === null ? [] : [`- Elected witnesses: ${fmt(s.elected)}${(s.entered as string[]).length ? `; entered: ${(s.entered as string[]).join(", ")}` : ""}${(s.left as string[]).length ? `; left: ${(s.left as string[]).join(", ")}` : ""}.`]),
    "");
  out.push("## Vote actions", "", table(["Witness", "Approvals", "Removals", "Net", "Voters", "Stake added (PXP)", "Stake removed (PXP)"],
    (r.vote_actions as Row[]).map((w) => [w.witness, fmt(w.approvals), fmt(w.removals), signedInt(w.net), fmt(w.voters), fmt3(w.stake_added_pxp), fmt3(w.stake_removed_pxp)])), "");
  const snap = (r.ranking as Row[]).length > 0;
  out.push("## Ranking", "", snap ? table(["#", "Witness", "Votes (PXP)", "Change", "Elected"],
    (r.ranking as Row[]).map((w) => [w.position, w.witness, fmt3(w.votes_pxp), w.change === null ? "–" : w.change === "new" ? "new" : signedInt(w.change), w.elected ? "yes" : "bench"])) : NO_SNAPSHOT, "");
  const g = r.gaps as Row | null;
  if (g) out.push(`Gap from the first to the last elected seat: ${fmt3(g.first_to_last_elected_pxp)} PXP.${g.last_elected_to_first_bench_pxp === null ? "" : ` Gap from the last elected seat to the first runner-up: ${fmt3(g.last_elected_to_first_bench_pxp)} PXP.`}`, "");
  out.push("## Biggest governance movers", "", table(["Account", "Governance stake (PXP)", "Added", "Removed", "Proxy"],
    (r.movers as Row[]).map((m) => [m.account, fmt3(m.governance_pxp), m.added.join(", ") || "–", m.removed.join(", ") || "–", m.proxy_changed ? m.proxy ?? "cleared" : "–"])), "");
  out.push("## Block production", "", table(["Witness", "Produced", "Missed", "Miss rate"],
    (prod.by_witness as Row[]).map((w) => [w.witness, fmt(w.produced), fmt(w.missed), pct(w.miss_rate, 3)])), "");
  if ((prod.worst_days as Row[]).length) out.push(`Worst days: ${(prod.worst_days as Row[]).map((d) => `${d.day} (${fmt(d.missed)})`).join(", ")}.`, "");
  const ir = r.interest_rate as Row;
  out.push("## PXS savings interest", "", snap ? `Median ${fmt3(ir.median_pct)}%, range ${fmt3(ir.min_pct)}% to ${fmt3(ir.max_pct)}%.` : NO_SNAPSHOT, "");
  if ((ir.changes as Row[]).length) out.push(table(["Witness", "From", "To", "When"], (ir.changes as Row[]).map((x) => [x.witness, `${fmt3(x.from_pct)}%`, `${fmt3(x.to_pct)}%`, x.at.slice(0, 16)])), "");
  out.push("## Price feeds", "");
  const f = r.feeds as Row;
  if (!snap) out.push(NO_SNAPSHOT, "");
  else {
    if (f.age_buckets) out.push(`Feed age: ${Object.entries(f.age_buckets).map(([k, v]) => `${k}: ${v}`).join(", ")}. Median ${fmt3(f.median_pixa_per_pxs)} PIXA per PXS.`, "");
    out.push(table(["Witness", "PIXA per PXS", "Age (h)", "Deviation"], (f.by_witness as Row[]).map((w) => [w.witness, fmt3(w.pixa_per_pxs), fmt3(w.age_hours), pct(w.deviation, 2)])), "");
  }
  const v = r.versions as Row;
  out.push("## Software", "", snap ? `Majority version ${v.majority ?? "–"}: ${Object.entries(v.counts).map(([k, n]) => `${k} (${n})`).join(", ") || "–"}.` : NO_SNAPSHOT, "");
  const pc = (r.parameters as Row).changes as Row[];
  if (pc.length) out.push("## Parameter changes", "", table(["Witness", "Parameter", "From", "To", "When"], pc.map((x) => [x.witness, x.field, fmt3(x.from), fmt3(x.to), x.at.slice(0, 16)])), "");
  const kc = r.key_changes as Row[];
  if (kc.length) out.push("## Signing keys", "", table(["Witness", "When", "Status"], kc.map((x) => [x.witness, x.at.slice(0, 16), x.disabled ? "disabled" : "new key"])), "");
  const c = r.concentration as Row | null;
  if (c) out.push("## Vote concentration", "", `Largest entity ${pct(c.top1)}${c.largest ? ` (${c.largest.account})` : ""}, top 5 ${pct(c.top5)}, top 10 ${pct(c.top10)}, top 20 ${pct(c.top20)}, top 50 ${pct(c.top50)} of witness-voting stake; ${fmt(c.entities)} voting entities, ${fmt(c.vote_links)} witness votes.`, "");
  out.push("## Producer rewards", "", table(["Witness", "PXP"], (r.producer_rewards as Row[]).map((w) => [w.witness, fmt3(w.pxp)])));
  return out;
}

function mdFinance(r: Report): string[] {
  const out: string[] = [];
  const pr = r.prices as Row;
  const su = r.supply as Row;
  const inf = r.inflation as Row;
  const range = pr.feed_low !== null ? ` (low ${fmt3(pr.feed_low)}, high ${fmt3(pr.feed_high)})` : "";
  const market = pr.market_last !== null || pr.market_bid !== null ? ` Internal market: last ${fmt3(pr.market_last)}, bid ${fmt3(pr.market_bid)}, ask ${fmt3(pr.market_ask)}.` : " No trade or open order on the internal market.";
  out.push("## Prices", "", `Feed ${fmt3(pr.feed_open)} → ${fmt3(pr.feed_close)} PIXA per PXS${range}.${market}`, "");
  const e = su.end as Row | null;
  if (e) {
    out.push("## Supply", "", table(["", "End of period"], [
      ["PIXA supply", fmt3(e.current_supply_pixa)], ["PXS supply", fmt3(e.pxs_supply)], ["PXS outside the DPF", fmt3(e.pxs_outside_dpf)],
      ["Virtual supply (PIXA)", fmt3(e.virtual_supply_pixa)], ["Staked PIXA", fmt3(e.staked_pixa)], ["Debt ratio", pct(e.debt_ratio, 2)],
    ]), "");
    const split = Object.entries(su.split as Record<string, Row>);
    if (split.length) out.push(table(["Held as", "PIXA equivalent", "Share"], split.map(([k, v]) => [k, fmt3(v.pixa_eq), pct(v.share)])), "");
  }
  out.push("## Inflation", "", inf.new_supply_pixa_eq === null
    ? "New supply: not available (it is measured between Tower snapshots). What each destination received:"
    : `New supply ${fmt3(inf.new_supply_pixa_eq)} PIXA equivalent over ${plural(inf.days_measured, "measured day", "measured days")}, ${pct(inf.yearly_rate, 2)} a year.`, "",
    table(["Destination", "Received (PIXA equivalent)"], Object.entries(inf.by_destination as Record<string, number>).map(([k, v]) => [k, fmt3(v)])), "");
  const b = r.burns as Row;
  out.push("## Burns", "", table(["", "Amount"], [
    ["PIXA cleared from null", fmt3(b.pixa_null)], ["PXS cleared from null", fmt3(b.pxs_null)], ["PIXA used in conversions to PXS", fmt3(b.pixa_converted)],
    ["of which the 5% fee", fmt3(b.conversion_fee_pixa)], ["PXS burned in conversions to PIXA", fmt3(b.pxs_converted)],
  ]), "");
  const cv = r.conversions as Row;
  out.push("## Conversions", "", `PIXA→PXS: ${fmt(cv.pixa_to_pxs.requests)} filled, ${fmt3(cv.pixa_to_pxs.pixa_in)} PIXA in, ${fmt3(cv.pixa_to_pxs.pxs_out)} PXS out. PXS→PIXA: ${fmt(cv.pxs_to_pixa.requests)} filled, ${fmt3(cv.pxs_to_pixa.pxs_in)} PXS in, ${fmt3(cv.pxs_to_pixa.pixa_out)} PIXA out. Collateral locked at the end: ${fmt3(cv.collateral_locked_pixa)} PIXA in ${plural(cv.open_requests, "request", "requests")}.`, "");
  const sv = r.savings as Row;
  out.push("## Savings", "", `${sv.pxs_held === null ? "PXS held in savings: not available for this period." : `${fmt3(sv.pxs_held)} PXS held in savings by ${plural(sv.holders, "account", "accounts")}.`} Interest paid: ${fmt3(sv.interest_pxs)} PXS to ${plural(sv.interest_accounts, "account", "accounts")}.`, "",
    "Top deposits", "", table(["Account", "Amount", "Asset"], (sv.deposits as Row[]).map((x) => [x.account, fmt3(x.amount), x.asset])), "",
    "Top withdrawals", "", table(["Account", "Amount", "Asset"], (sv.withdrawals as Row[]).map((x) => [x.account, fmt3(x.amount), x.asset])), "");
  const st = r.stake as Row;
  out.push("## Power up and down", "", `Powered up ${fmt3(st.power_up_pixa)} PIXA, paid out by power-downs ${fmt3(st.power_down_pixa)} PIXA, net ${signed(st.net_pixa)} PIXA.${st.scheduled_7d_pixa === null ? "" : ` Scheduled to unvest: ${fmt3(st.scheduled_7d_pixa)} PIXA in 7 days, ${fmt3(st.scheduled_30d_pixa)} PIXA in 30 days.`}`, "",
    "Top power-ups", "", table(["Account", "PIXA"], (st.top_power_ups as Row[]).map((x) => [x.account, fmt3(x.pixa)])), "",
    "Top power-down payments", "", table(["Account", "PIXA"], (st.top_power_downs as Row[]).map((x) => [x.account, fmt3(x.pixa)])), "",
    "Largest power-downs started", "", table(["Account", "PXP", "When"], (st.largest_started as Row[]).map((x) => [x.account, fmt3(x.pxp), x.at.slice(0, 16)])), "");
  const d = r.delegations as Row;
  out.push("## Delegations", "", `${d.total_pxp === null ? "" : `${fmt3(d.total_pxp)} PXP delegated. `}Delegations ${fmt(d.started)} started, ${fmt(d.changed)} changed, ${fmt(d.removed)} removed.`, "");
  const t = r.transfers as Row;
  out.push("## Transfers", "", `${plural(t.count, "transfer", "transfers")} from ${plural(t.senders, "sender", "senders")}: ${fmt3(t.pixa)} PIXA and ${fmt3(t.pxs)} PXS, ${fmt3(t.value_pixa_eq)} PIXA equivalent.`, "");
  const x = r.exchanges as Row;
  if (x.configured) out.push("## Exchanges", "", `Held: ${fmt3(x.pixa)} PIXA, ${fmt3(x.pxs)} PXS. In: ${fmt3(x.pixa_in)} PIXA, ${fmt3(x.pxs_in)} PXS. Out: ${fmt3(x.pixa_out)} PIXA, ${fmt3(x.pxs_out)} PXS.`, "");
  const m = r.market as Row;
  const es = r.escrow as Row;
  out.push("## Internal market and escrow", "", `${plural(m.trades, "trade", "trades")}: ${fmt3(m.pixa)} PIXA against ${fmt3(m.pxs)} PXS. Held in escrow: ${fmt3(es.pixa)} PIXA, ${fmt3(es.pxs)} PXS.`, "");
  const days = r.daily as Row[];
  if (days.length) {
    out.push("## Day by day", "", table(["Day", "New supply", "Feed", "Debt ratio", "Transfers", "Power up", "Power down"],
      days.map((x) => [x.day, fmt3(x.new_supply_pixa_eq), fmt3(x.feed), pct(x.debt_ratio, 2), fmt(x.transfers), fmt3(x.power_up_pixa), fmt3(x.power_down_pixa)])));
  }
  return out;
}

function mdStatistics(r: Report): string[] {
  const out: string[] = [];
  const u = r.users as Row;
  out.push("## Users", "",
    `- ${plural(u.registered, "user account", "user accounts")}, ${fmt(u.ever_active)} of them active at least once.`,
    `- ${plural(u.new_accounts, "new account", "new accounts")} (before: ${fmt(u.new_accounts_previous)})${u.new_accounts ? `; ${fmt(u.activated)} have voted, posted or commented (${pct(u.activation_share)}), after a median ${fmt3(u.median_days_to_first_action)} days` : ""}.`,
    `- ${plural(u.active_accounts, "active account", "active accounts")} (before: ${fmt(u.active_accounts_previous)}); ${fmt3(u.daily_active_average)} a day on average.`, "");
  if ((u.creators as Row[]).length) out.push(table(["Creator", "Accounts created"], (u.creators as Row[]).map((x) => [x.creator, fmt(x.accounts)])), "");
  const a = r.apps as Row;
  out.push("## Apps", "", table(["App", "Posts and comments", "Authors"], (a.posting as Row[]).map((x) => [x.app, fmt(x.posts_and_comments), fmt(x.authors)])), "",
    table(["custom_json id", "Operations", "Accounts"], (a.custom_json as Row[]).map((x) => [x.id || "–", fmt(x.operations), fmt(x.accounts)])), "");
  const c = r.content as Row;
  const v = r.votes as Row;
  out.push("## Content and votes", "", table(["", "This period", "Before", "All time"], [
    ["Artworks", fmt(c.artworks), fmt(c.previous.artworks), fmt(c.cumulative.artworks)],
    ["Blog posts", fmt(c.blog_posts), fmt(c.previous.blog_posts), fmt(c.cumulative.blog_posts)],
    ["Comments", fmt(c.comments), fmt(c.previous.comments), fmt(c.cumulative.comments)],
    ["Upvotes", fmt(v.up), fmt(v.previous.up), fmt(v.cumulative.up)],
    ["Downvotes", fmt(v.down), fmt(v.previous.down), fmt(v.cumulative.down)],
  ]), "");
  const t = r.transactions as Row;
  out.push("## Transactions", "", `${plural(t.transactions, "transaction", "transactions")} (before: ${fmt(t.transactions_previous)}) in ${plural(t.blocks, "block", "blocks")}: ${fmt3(t.per_block_average)} per block on average, ${fmt(t.per_block_max)} at most.`, "",
    table(["Operation", "Count"], (t.top_operations as Row[]).map((x) => [x.type, fmt(x.count)])), "");
  const p = r.portals as Row;
  const portalName = (x: Row) => (x.title ? `${x.title} (${x.portal})` : x.portal);
  out.push("## Portals", "", "By subscribers", "", table(["Portal", "Subscribers", "Gained"], (p.by_subscribers as Row[]).map((x) => [portalName(x), fmt(x.subscribers), signedInt(x.gained)])), "",
    "By posts this period", "", table(["Portal", "Posts"], (p.by_posts as Row[]).map((x) => [portalName(x), fmt(x.posts)])), "",
    "By posts since the first block", "", table(["Portal", "Posts"], (p.by_posts_all_time as Row[]).map((x) => [portalName(x), fmt(x.posts)])), "");
  const tg = r.tags as Row;
  out.push("## Tags", "", table(["Tag", "Posts this period"], (tg.period as Row[]).map((x) => [x.tag, fmt(x.posts)])), "",
    table(["Tag", "Posts all time"], (tg.all_time as Row[]).map((x) => [x.tag, fmt(x.posts)])), "");
  out.push("## Stake distribution", "", table(["Band (PXP)", "Accounts", "Inactive", "By effective stake", "Share of stake"],
    ((r.distribution as Row).bands as Row[]).map((b) => [b.band, fmt(b.accounts), fmt(b.inactive), fmt(b.effective_accounts), pct(b.stake_share)])), "");
  const pay = r.payouts as Row;
  out.push("## Payouts", "", table(["", "Paid", "Total (PXS)", "Highest", "Average", "Median"],
    [["All", pay.all], ["Artworks", pay.artworks], ["Blog posts", pay.blog_posts]].map(([k, x]) => [k, fmt((x as Row).posts), fmt3((x as Row).total_pxs), fmt3((x as Row).highest_pxs), fmt3((x as Row).average_pxs), fmt3((x as Row).median_pxs)])), "");
  const art = r.artwork as Row;
  out.push("## Artwork", "", `${plural(art.artworks, "artwork", "artworks")} by ${plural(art.artists, "artist", "artists")}, ${fmt(art.new_artists)} of them first-timers. Artworks published 7 days before this period got a median ${fmt3(art.engagement_7d.median_votes)} votes and ${fmt3(art.engagement_7d.median_comments)} comments in their first 7 days.`, "",
    `Formats: ${Object.entries(art.formats).map(([k, n]) => `${k} ${n}`).join(", ") || "–"}.`, "",
    table(["Top artists by rewards", "PIXA eq."], (art.top_artists_by_rewards as Row[]).map((x) => [x.account, fmt3(x.pixa_eq)])), "",
    table(["Top artists by voters", "Voters"], (art.top_artists_by_voters as Row[]).map((x) => [x.account, fmt(x.voters)])), "",
    table(["Top curators by rewards", "PXP"], (art.top_curators_by_rewards as Row[]).map((x) => [x.account, fmt3(x.pxp)])), "",
    table(["Top curators by artworks voted", "Artworks"], (art.top_curators_by_artworks_voted as Row[]).map((x) => [x.account, fmt(x.artworks)])));
  return out;
}

