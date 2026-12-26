// Per-account history, for wallet and profile charts.
//
// Each account has at most one row per calendar bucket (UTC, weeks start Monday) and grain:
//   ev   counters from chain events, rebuilt from the event tables, plus follower levels
//   bal  balance levels recorded by the snapshot whenever an account's balances change
// A row exists only when the account did something or its balances changed in that bucket; readers carry
// the last level forward. Hours roll into their day when the day closes (and every pass for the open day),
// days into their ISO week and their month, months into their year. Kept: hours 48 h, days 62 days,
// weeks 2 years, months and years forever.
//
// Merging: counters add up; a level is [open, low, high, close] and merges into
// [first open, lowest low, highest high, last close]; a closing value keeps the last one.
//
// Open buckets are rebuilt every few minutes, and D1 bills every row written: a bucket is read first and only
// the rows that changed are written (writeEvents, rebuildBucket).

import { all, first, type Stmt } from "./sql";
import { bucketEnd, bucketStart, DAY, type Grain, HOUR } from "./time";

export type HistData = Record<string, number | number[]>;
export type HistGrain = Grain;

/** Levels kept as [open, low, high, close]. */
const LEVEL4 = new Set(["fo", "pixa", "pxs", "vests"]);
/** Levels kept as a closing value. */
const CLOSE = new Set(["fw", "mu", "spixa", "spxs", "dout", "din", "wr", "wl", "wn", "upixa", "upxs", "uvests"]);

export const KEEP = { hour: 48 * HOUR, day: 62 * DAY, week: 104 * 7 * DAY };

export function parseHist(text: string | null | undefined): HistData | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as HistData) : null;
  } catch {
    return null;
  }
}

/** Merge rows in time order into one. */
export function mergeHist(parts: (HistData | null | undefined)[]): HistData | null {
  const out: HistData = {};
  for (const p of parts) {
    if (!p) continue;
    for (const [k, v] of Object.entries(p)) {
      if (LEVEL4.has(k) && Array.isArray(v)) {
        const cur = out[k] as number[] | undefined;
        out[k] = cur ? [cur[0], Math.min(cur[1], v[1]), Math.max(cur[2], v[2]), v[3]] : [...v];
      } else if (CLOSE.has(k)) {
        out[k] = v;
      } else if (Array.isArray(v)) {
        const cur = (out[k] as number[] | undefined) ?? v.map(() => 0);
        out[k] = cur.map((x, i) => x + (Number(v[i]) || 0));
      } else {
        out[k] = ((out[k] as number | undefined) ?? 0) + (Number(v) || 0);
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

/** The closing levels of a row (what a later empty bucket inherits). */
export function closingLevels(h: HistData | null): HistData {
  const out: HistData = {};
  if (!h) return out;
  for (const [k, v] of Object.entries(h)) {
    if (LEVEL4.has(k) && Array.isArray(v)) out[k] = [v[3], v[3], v[3], v[3]];
    else if (CLOSE.has(k)) out[k] = v;
  }
  return out;
}

// ------------------------------------------------------------------ balance levels (written by the snapshot)

export interface BalanceRow {
  pixa: number | null;
  pxs: number | null;
  savings_pixa: number | null;
  savings_pxs: number | null;
  vests: number | null;
  delegated_out: number | null;
  received: number | null;
  withdraw_rate: number | null;
  to_withdraw: number | null;
  withdrawn: number | null;
  next_withdrawal_ts: number | null;
  reward_pixa: number | null;
  reward_pxs: number | null;
  reward_vests: number | null;
}

const BAL_FIELDS: Record<string, (b: BalanceRow) => number> = {
  pixa: (b) => b.pixa ?? 0,
  pxs: (b) => b.pxs ?? 0,
  vests: (b) => b.vests ?? 0,
  spixa: (b) => b.savings_pixa ?? 0,
  spxs: (b) => b.savings_pxs ?? 0,
  dout: (b) => b.delegated_out ?? 0,
  din: (b) => b.received ?? 0,
  wr: (b) => b.withdraw_rate ?? 0,
  wl: (b) => Math.max(0, (b.to_withdraw ?? 0) - (b.withdrawn ?? 0)),
  wn: (b) => (b.withdraw_rate ? b.next_withdrawal_ts ?? 0 : 0),
  upixa: (b) => b.reward_pixa ?? 0,
  upxs: (b) => b.reward_pxs ?? 0,
  uvests: (b) => b.reward_vests ?? 0,
};

export function balancesChanged(prev: BalanceRow | null | undefined, next: BalanceRow): boolean {
  if (!prev) return true;
  return Object.values(BAL_FIELDS).some((f) => f(prev) !== f(next));
}

/** The hour row's balance levels after a refresh: the first change of an hour opens at the previous value. */
export function updateBalLevels(cur: HistData | null, prev: BalanceRow | null | undefined, next: BalanceRow): HistData {
  const out: HistData = { ...(cur ?? {}) };
  for (const [k, f] of Object.entries(BAL_FIELDS)) {
    const x = f(next);
    if (LEVEL4.has(k)) {
      const t = cur?.[k] as number[] | undefined;
      if (t) out[k] = [t[0], Math.min(t[1], x), Math.max(t[2], x), x];
      else {
        const o = prev ? f(prev) : x;
        out[k] = [o, Math.min(o, x), Math.max(o, x), x];
      }
    } else {
      out[k] = x;
    }
  }
  return out;
}

/** Statements that record new balance levels in the current hour, for the accounts whose balances changed. */
export async function balanceLevelStmts(
  db: D1Database, hour: number, changes: { account: string; prev: BalanceRow | null | undefined; next: BalanceRow }[],
): Promise<Stmt[]> {
  if (changes.length === 0) return [];
  const existing = new Map<string, HistData | null>();
  for (let i = 0; i < changes.length; i += 90) {
    const names = changes.slice(i, i + 90).map((c) => c.account);
    const rows = await all<{ account: string; bal: string | null }>(
      db, `SELECT account, bal FROM account_history WHERE grain = 'hour' AND bucket = ? AND account IN (${names.map(() => "?").join(",")})`, hour, ...names,
    );
    for (const r of rows) existing.set(r.account, parseHist(r.bal));
  }
  return upsertStmts("bal", "hour", hour, changes.map((c) => ({ account: c.account, data: updateBalLevels(existing.get(c.account) ?? null, c.prev, c.next) })));
}

function upsertStmts(column: "ev" | "bal", grain: Grain, bucket: number, rows: { account: string; data: HistData | null }[]): Stmt[] {
  const out: Stmt[] = [];
  for (let i = 0; i < rows.length; i += 24) {
    const chunk = rows.slice(i, i + 24);
    out.push({
      sql: `INSERT INTO account_history (account, grain, bucket, ${column}) VALUES ${chunk.map(() => "(?,?,?,?)").join(",")}
            ON CONFLICT(account, grain, bucket) DO UPDATE SET ${column} = excluded.${column}`,
      params: chunk.flatMap((r) => [r.account, grain, bucket, r.data ? JSON.stringify(r.data) : null]),
    });
  }
  return out;
}

async function run(db: D1Database, stmts: Stmt[], size = 100) {
  for (let i = 0; i < stmts.length; i += size) {
    await db.batch(stmts.slice(i, i + size).map((s) => db.prepare(s.sql).bind(...s.params)));
  }
}

// ------------------------------------------------------------------ counters from events

interface FollowEvent {
  follower: string;
  following: string;
  what: string;
  prev: string | null;
}

/** Event counters (and follower levels) of every account active in [from, to). */
export async function computeEvents(db: D1Database, from: number, to: number): Promise<Map<string, HistData>> {
  const out = new Map<string, HistData>();
  const at = (a: string) => {
    let h = out.get(a);
    if (!h) out.set(a, (h = {}));
    return h;
  };
  const add = (a: string, k: string, v: number) => {
    if (!a || !v) return;
    const h = at(a);
    h[k] = ((h[k] as number | undefined) ?? 0) + v;
  };
  const addArr = (a: string, k: string, v: number[]) => {
    if (!a || v.every((x) => !x)) return;
    const h = at(a);
    const cur = (h[k] as number[] | undefined) ?? v.map(() => 0);
    h[k] = cur.map((x, i) => x + (v[i] || 0));
  };

  const [ops, received, posts, rewards, interest, sent, got, follows] = await db.batch([
    db.prepare(
      `SELECT account, COUNT(*) AS ops, SUM(CASE WHEN type = 'vote' AND sub = 'up' THEN 1 ELSE 0 END) AS vu,
              SUM(CASE WHEN type = 'vote' AND sub = 'down' THEN 1 ELSE 0 END) AS vd
       FROM op_log WHERE ts >= ?1 AND ts < ?2 GROUP BY account`,
    ).bind(from, to),
    db.prepare(
      `SELECT author AS account, SUM(CASE WHEN percent > 0 THEN 1 ELSE 0 END) AS ru, SUM(CASE WHEN percent < 0 THEN 1 ELSE 0 END) AS rd
       FROM votes WHERE ts >= ?1 AND ts < ?2 AND voter <> author GROUP BY author`,
    ).bind(from, to),
    db.prepare(
      `SELECT author AS account, SUM(CASE WHEN kind = 'artwork' THEN 1 ELSE 0 END) AS art, SUM(CASE WHEN kind = 'blog' THEN 1 ELSE 0 END) AS blog,
              SUM(CASE WHEN kind = 'reply' THEN 1 ELSE 0 END) AS com
       FROM posts WHERE kind IN ('artwork','blog','reply') AND created_ts >= ?1 AND created_ts < ?2 GROUP BY author`,
    ).bind(from, to),
    db.prepare(
      `SELECT account, type, SUM(pixa) AS pixa, SUM(pxs) AS pxs, SUM(vests) AS vests FROM rewards
       WHERE type IN ('author','curation','beneficiary','producer') AND ts >= ?1 AND ts < ?2 GROUP BY account, type`,
    ).bind(from, to),
    db.prepare(`SELECT account, SUM(pxs) AS pxs FROM ledger_events WHERE kind = 'interest' AND ts >= ?1 AND ts < ?2 GROUP BY account`).bind(from, to),
    db.prepare(
      `SELECT sender AS account, COUNT(*) AS n, SUM(CASE WHEN asset = 'PIXA' THEN amount ELSE 0 END) AS pixa, SUM(CASE WHEN asset = 'PXS' THEN amount ELSE 0 END) AS pxs
       FROM transfers WHERE op IN ('transfer','fill_recurrent_transfer') AND asset IN ('PIXA','PXS') AND ts >= ?1 AND ts < ?2 GROUP BY sender`,
    ).bind(from, to),
    db.prepare(
      `SELECT receiver AS account, COUNT(*) AS n, SUM(CASE WHEN asset = 'PIXA' THEN amount ELSE 0 END) AS pixa, SUM(CASE WHEN asset = 'PXS' THEN amount ELSE 0 END) AS pxs
       FROM transfers WHERE op IN ('transfer','fill_recurrent_transfer') AND asset IN ('PIXA','PXS') AND ts >= ?1 AND ts < ?2 GROUP BY receiver`,
    ).bind(from, to),
    db.prepare(
      `SELECT e.follower, e.following, e.what,
         (SELECT p.what FROM follow_events p WHERE p.follower = e.follower AND p.following = e.following
            AND (p.block < e.block OR (p.block = e.block AND (p.pos < e.pos OR (p.pos = e.pos AND p.idx < e.idx))))
          ORDER BY p.block DESC, p.pos DESC, p.idx DESC LIMIT 1) AS prev
       FROM follow_events e WHERE e.ts >= ?1 AND e.ts < ?2 ORDER BY e.block, e.pos, e.idx`,
    ).bind(from, to),
  ]);
  type R = Record<string, any>;
  for (const r of (ops.results ?? []) as R[]) {
    add(r.account, "ops", r.ops);
    add(r.account, "vu", r.vu);
    add(r.account, "vd", r.vd);
  }
  for (const r of (received.results ?? []) as R[]) {
    add(r.account, "ru", r.ru);
    add(r.account, "rd", r.rd);
  }
  for (const r of (posts.results ?? []) as R[]) {
    add(r.account, "art", r.art);
    add(r.account, "blog", r.blog);
    add(r.account, "com", r.com);
  }
  for (const r of (rewards.results ?? []) as R[]) {
    if (r.type === "author") addArr(r.account, "ra", [r.pixa, r.pxs, r.vests]);
    else if (r.type === "beneficiary") addArr(r.account, "rb", [r.pixa, r.pxs, r.vests]);
    else if (r.type === "curation") add(r.account, "rc", r.vests);
    else if (r.type === "producer") add(r.account, "rp", r.vests);
  }
  for (const r of (interest.results ?? []) as R[]) add(r.account, "int", r.pxs);
  for (const r of (sent.results ?? []) as R[]) addArr(r.account, "to", [r.n, r.pixa, r.pxs]);
  for (const r of (got.results ?? []) as R[]) addArr(r.account, "ti", [r.n, r.pixa, r.pxs]);

  // Followers, following and mutes: levels at `from`, then each transition in order.
  const events = (follows.results ?? []) as unknown as FollowEvent[];
  if (events.length) {
    const followed = [...new Set(events.map((e) => e.following))];
    const followers = [...new Set(events.map((e) => e.follower))];
    const fstate = new Map<string, { level: number; lo: number; hi: number; open: number; muted: number; gained: number; lost: number }>();
    for (const [a, l] of await followLevels(db, followed, from)) {
      fstate.set(a, { level: l.followers, lo: l.followers, hi: l.followers, open: l.followers, muted: l.muted, gained: 0, lost: 0 });
    }
    const following = new Map<string, number>();
    for (const [a, l] of await followLevels(db, followers, from)) following.set(a, l.following);
    for (const e of events) {
      const wasBlog = e.prev === "blog";
      const isBlog = e.what === "blog";
      const f = fstate.get(e.following)!;
      if (isBlog && !wasBlog) {
        f.level++;
        f.gained++;
      } else if (!isBlog && wasBlog) {
        f.level--;
        f.lost++;
      }
      f.lo = Math.min(f.lo, f.level);
      f.hi = Math.max(f.hi, f.level);
      f.muted += (e.what === "ignore" ? 1 : 0) - (e.prev === "ignore" ? 1 : 0);
      following.set(e.follower, (following.get(e.follower) ?? 0) + (isBlog ? 1 : 0) - (wasBlog ? 1 : 0));
    }
    for (const [a, f] of fstate) {
      const h = at(a);
      h.fo = [f.open, f.lo, f.hi, f.level];
      h.mu = f.muted;
      if (f.gained) h.fg = f.gained;
      if (f.lost) h.fl = f.lost;
    }
    for (const [a, n] of following) at(a).fw = n;
  }
  return out;
}

/** Followers, mutes and following of accounts at time `t`, rebuilt from the follow transitions before it. */
export async function followLevels(db: D1Database, accounts: string[], t: number): Promise<Map<string, { followers: number; muted: number; following: number }>> {
  const out = new Map<string, { followers: number; muted: number; following: number }>();
  for (let i = 0; i < accounts.length; i += 40) {
    const chunk = accounts.slice(i, i + 40);
    const res = await db.batch(chunk.flatMap((a) => [
      db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN what = 'blog' THEN 1 ELSE 0 END), 0) AS followers, COALESCE(SUM(CASE WHEN what = 'ignore' THEN 1 ELSE 0 END), 0) AS muted
         FROM (SELECT what, ROW_NUMBER() OVER (PARTITION BY follower ORDER BY block DESC, pos DESC, idx DESC) AS rn
               FROM follow_events WHERE following = ? AND ts < ?) WHERE rn = 1`,
      ).bind(a, t),
      db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN what = 'blog' THEN 1 ELSE 0 END), 0) AS following
         FROM (SELECT what, ROW_NUMBER() OVER (PARTITION BY following ORDER BY block DESC, pos DESC, idx DESC) AS rn
               FROM follow_events WHERE follower = ? AND ts < ?) WHERE rn = 1`,
      ).bind(a, t),
    ]));
    chunk.forEach((a, j) => {
      const f = ((res[2 * j].results ?? [])[0] ?? {}) as Record<string, any>;
      const g = ((res[2 * j + 1].results ?? [])[0] ?? {}) as Record<string, any>;
      out.set(a, { followers: Number(f.followers ?? 0), muted: Number(f.muted ?? 0), following: Number(g.following ?? 0) });
    });
  }
  return out;
}

// ------------------------------------------------------------------ the roll-up

async function getState(db: D1Database, job: string): Promise<number | null> {
  const r = await first<{ last_bucket: number }>(db, `SELECT last_bucket FROM rollup_state WHERE job = ?`, job);
  return r ? r.last_bucket : null;
}

async function setState(db: D1Database, job: string, bucket: number) {
  await db
    .prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET last_bucket=excluded.last_bucket, updated_at=excluded.updated_at`)
    .bind(job, bucket, Math.floor(Date.now() / 1000))
    .run();
}

const text = (h: HistData | null | undefined): string | null => (h ? JSON.stringify(h) : null);
const inList = (list: string[]) => (list.length ? ` AND account IN (${list.map(() => "?").join(",")})` : "");
/** The rows of one bucket (bound: grain, bucket, then the accounts): every account's through the bucket index, or the listed accounts' by key. */
const bucketRows = (list: string[]) =>
  `SELECT account, ev, bal FROM account_history${list.length ? "" : " INDEXED BY account_history_bucket"} WHERE grain = ? AND bucket = ?${inList(list)}`;

/**
 * Make the event counters of one bucket hold exactly `ev`, for `scope` (default: every account). Rows whose
 * counters are the same are not written; an account with no events any more loses its counters, and its row
 * when no balance level is left in it. Balance levels in the same rows are kept.
 */
async function writeEvents(db: D1Database, grain: Grain, bucket: number, ev: Map<string, HistData>, scope?: string[]): Promise<number> {
  const chunks = scope ? Array.from({ length: Math.ceil(scope.length / 90) }, (_, i) => scope.slice(i * 90, i * 90 + 90)) : [[]];
  let n = 0;
  for (const list of chunks) {
    const inScope = list.length ? new Set(list) : null;
    const stored = await all<{ account: string; ev: string | null; bal: string | null }>(db, bucketRows(list), grain, bucket, ...list);
    const before = new Map(stored.map((r) => [r.account, r]));
    const changed: { account: string; data: HistData | null }[] = [];
    for (const [account, data] of ev) {
      if (inScope && !inScope.has(account)) continue;
      n++;
      if (before.get(account)?.ev !== JSON.stringify(data)) changed.push({ account, data });
    }
    const stmts: Stmt[] = upsertStmts("ev", grain, bucket, changed);
    for (const r of stored) {
      if (ev.has(r.account) || (r.ev === null && r.bal !== null)) continue;
      // The balance level is tested again when the row is removed: the snapshot may have just written one.
      if (r.ev !== null) stmts.push({ sql: `UPDATE account_history SET ev = NULL WHERE account = ? AND grain = ? AND bucket = ?`, params: [r.account, grain, bucket] });
      stmts.push({ sql: `DELETE FROM account_history WHERE account = ? AND grain = ? AND bucket = ? AND ev IS NULL AND bal IS NULL`, params: [r.account, grain, bucket] });
    }
    await run(db, stmts);
  }
  return n;
}

/** Replace the event counters of one hour for every account. Balance levels in the same rows are kept. */
export async function writeHourEvents(db: D1Database, hour: number) {
  const ev = await computeEvents(db, hour, hour + HOUR);
  await writeEvents(db, "hour", hour, ev);
  return ev.size;
}

const CHILD: Record<string, Grain> = { day: "hour", week: "day", month: "day", year: "month" };

/** Time before which rows of a grain have been pruned (0: never). Months and years are never pruned. */
async function prunedBefore(db: D1Database, grain: Grain): Promise<number> {
  if (grain === "month" || grain === "year") return 0;
  return (await getState(db, `history_pruned_${grain}`)) ?? 0;
}

/**
 * Rebuild one bucket from the rows of the finer grain inside it, for `accounts` (default: every account with a
 * row in it). When those finer rows were already pruned, the counters are recomputed from the event tables
 * instead and the stored balance levels are kept: balance levels exist nowhere else, so they are never dropped.
 */
export async function rebuildBucket(db: D1Database, grain: "day" | "week" | "month" | "year", bucket: number, accounts?: string[]) {
  const end = bucketEnd(bucket, grain);
  const child = CHILD[grain];
  const complete = bucket >= (await prunedBefore(db, child));
  if (!complete) return writeEvents(db, grain, bucket, await computeEvents(db, bucket, end), accounts);
  const chunks = accounts ? Array.from({ length: Math.ceil(accounts.length / 90) }, (_, i) => accounts.slice(i * 90, i * 90 + 90)) : [[]];
  let n = 0;
  for (const list of chunks) {
    const [inner, stored] = await db.batch([
      db.prepare(`SELECT account, ev, bal FROM account_history WHERE grain = ? AND bucket >= ? AND bucket < ?${inList(list)} ORDER BY account, bucket`)
        .bind(child, bucket, end, ...list),
      db.prepare(bucketRows(list)).bind(grain, bucket, ...list),
    ]);
    type Row = { account: string; ev: string | null; bal: string | null };
    const groups = new Map<string, { ev: (HistData | null)[]; bal: (HistData | null)[] }>();
    for (const r of (inner.results ?? []) as Row[]) {
      const g = groups.get(r.account) ?? { ev: [], bal: [] };
      g.ev.push(parseHist(r.ev));
      g.bal.push(parseHist(r.bal));
      groups.set(r.account, g);
    }
    const before = new Map(((stored.results ?? []) as Row[]).map((r) => [r.account, r]));
    const merged = [...groups].map(([account, g]) => ({ account, ev: text(mergeHist(g.ev)), bal: text(mergeHist(g.bal)) }));
    // Only rows that changed are written; a row with nothing inside it any more is removed.
    const changed = merged.filter((m) => (m.ev !== null || m.bal !== null) && (before.get(m.account)?.ev !== m.ev || before.get(m.account)?.bal !== m.bal));
    const stmts: Stmt[] = [];
    for (let i = 0; i < changed.length; i += 19) {
      const chunk = changed.slice(i, i + 19);
      stmts.push({
        sql: `INSERT INTO account_history (account, grain, bucket, ev, bal) VALUES ${chunk.map(() => "(?,?,?,?,?)").join(",")}
              ON CONFLICT(account, grain, bucket) DO UPDATE SET ev = excluded.ev, bal = excluded.bal`,
        params: chunk.flatMap((m) => [m.account, grain, bucket, m.ev, m.bal]),
      });
    }
    const kept = new Set(merged.filter((m) => m.ev !== null || m.bal !== null).map((m) => m.account));
    for (const account of before.keys()) {
      if (!kept.has(account)) stmts.push({ sql: `DELETE FROM account_history WHERE account = ? AND grain = ? AND bucket = ?`, params: [account, grain, bucket] });
    }
    await run(db, stmts);
    n += merged.length;
  }
  return n;
}

/**
 * A closed day rolls into its ISO week and its month, and the month into its year. Only the accounts with a row
 * that day change, so only theirs are rebuilt.
 */
export async function closeDay(db: D1Database, day: number) {
  await rebuildBucket(db, "day", day);
  const active = (await all<{ account: string }>(db, `SELECT account FROM account_history WHERE grain = 'day' AND bucket = ?`, day)).map((r) => r.account);
  if (!active.length) return;
  await rebuildBucket(db, "week", bucketStart(day, "week"), active);
  await rebuildBucket(db, "month", bucketStart(day, "month"), active);
  await rebuildBucket(db, "year", bucketStart(day, "year"), active);
}

/** Delete rows past their retention, relative to the last hour processed (so a backfill never prunes early). */
export async function pruneHistory(db: D1Database, lastHour: number) {
  const cut = { hour: lastHour - KEEP.hour, day: bucketStart(lastHour, "day") - KEEP.day, week: bucketStart(lastHour, "week") - KEEP.week };
  for (const g of ["hour", "day", "week"] as const) {
    // The horizon first, and only forward: rows before it may be gone, so buckets that need them are rebuilt from events.
    if (cut[g] > (await prunedBefore(db, g))) await setState(db, `history_pruned_${g}`, cut[g]);
    await db.prepare(`DELETE FROM account_history WHERE grain = ? AND bucket < ?`).bind(g, cut[g]).run();
  }
}

/** Recompute the event counters of every history bucket that overlaps [from, to), from the event tables. Balance levels are kept. */
export async function recomputeHistory(db: D1Database, from: number, to: number) {
  let n = 0;
  for (const grain of ["day", "week", "month", "year"] as const) {
    for (let b = bucketStart(from, grain); b < to; b = bucketEnd(b, grain)) {
      if (grain === "day" && b >= (await prunedBefore(db, "hour"))) {
        for (let h = b; h < bucketEnd(b, "day"); h += HOUR) await writeHourEvents(db, h);
      }
      if (b < (await prunedBefore(db, grain))) continue; // that bucket's rows were pruned
      await writeEvents(db, grain, b, await computeEvents(db, b, bucketEnd(b, grain)));
      n++;
    }
  }
  return { buckets: n };
}

/**
 * Advance the history to the last ingested block: event counters for each closed hour (and the open one),
 * the day rows they belong to, and the week, month and year rows when a day closes. At most `maxHours` closed
 * hours per run, and none started once `budgetMs` is spent.
 */
export async function runHistory(db: D1Database, opts: { maxHours?: number; budgetMs?: number } = {}) {
  const deadline = opts.budgetMs && opts.budgetMs > 0 ? Date.now() + opts.budgetMs : Number.POSITIVE_INFINITY;
  const cursor = await first<{ block_ts: number }>(db, `SELECT block_ts FROM cursor WHERE name = 'scanner'`);
  const ingested = cursor?.block_ts;
  if (!ingested) return { hours: 0 };
  // While older blocks are being re-read, the event tables are incomplete: wait for the replay to finish.
  if (await first(db, `SELECT 1 AS x FROM rollup_state WHERE job IN ('replay_to','replay_done') LIMIT 1`)) return { hours: 0, waiting: "replay" };
  let last = await getState(db, "history_hour");
  if (last === null) {
    const g = await first<{ ts: number }>(db, `SELECT MIN(ts) AS ts FROM blocks`);
    if (!g?.ts) return { hours: 0 };
    last = bucketStart(g.ts, "hour") - HOUR;
  }
  const maxHours = opts.maxHours ?? 72;
  const openDays = new Set<number>();
  let done = 0;
  let days = 0;
  for (let h = last + HOUR; h + HOUR <= ingested && done < maxHours && Date.now() < deadline; h += HOUR) {
    await writeHourEvents(db, h);
    const day = bucketStart(h, "day");
    if (h + HOUR === day + DAY) {
      await closeDay(db, day);
      openDays.delete(day);
      days++;
    } else {
      openDays.add(day);
    }
    await setState(db, "history_hour", h);
    last = h;
    done++;
  }
  // The open hour, unless the cursor moved back (a rewind): an hour at or before the last one processed is left alone.
  const open = bucketStart(ingested, "hour");
  if (open > last) {
    await writeHourEvents(db, open);
    openDays.add(bucketStart(open, "day"));
  }
  for (const d of openDays) await rebuildBucket(db, "day", d);
  if (done) await pruneHistory(db, last);
  return { hours: done, days };
}

// ------------------------------------------------------------------ reading

export interface HistRow {
  bucket: number;
  ev: HistData | null;
  bal: HistData | null;
}

/** Rows of one grain in [from, to); the open week, month or year is rebuilt from its days so it includes today. */
export async function readHistory(db: D1Database, account: string, grain: Grain, from: number, to: number, now: number): Promise<HistRow[]> {
  const rows = (await all<{ bucket: number; ev: string | null; bal: string | null }>(
    db, `SELECT bucket, ev, bal FROM account_history WHERE account = ? AND grain = ? AND bucket >= ? AND bucket < ? ORDER BY bucket LIMIT 3000`,
    account, grain, from, to,
  )).map((r) => ({ bucket: r.bucket, ev: parseHist(r.ev), bal: parseHist(r.bal) }));
  if (grain === "week" || grain === "month" || grain === "year") {
    const open = bucketStart(now, grain);
    if (open >= from && open < to) {
      const live = await openBucket(db, account, grain, open, now);
      const i = rows.findIndex((r) => r.bucket === open);
      if (live) {
        if (i >= 0) rows[i] = live;
        else rows.push(live);
      } else if (i >= 0) rows.splice(i, 1);
    }
  }
  return rows.sort((a, b) => a.bucket - b.bucket);
}

async function openBucket(db: D1Database, account: string, grain: "week" | "month" | "year", start: number, now: number): Promise<HistRow | null> {
  const parts: HistRow[] = [];
  if (grain === "year") {
    const month = bucketStart(now, "month");
    parts.push(...(await all<{ bucket: number; ev: string | null; bal: string | null }>(
      db, `SELECT bucket, ev, bal FROM account_history WHERE account = ? AND grain = 'month' AND bucket >= ? AND bucket < ? ORDER BY bucket`, account, start, month,
    )).map((r) => ({ bucket: r.bucket, ev: parseHist(r.ev), bal: parseHist(r.bal) })));
    const cur = await openBucket(db, account, "month", month, now);
    if (cur) parts.push(cur);
  } else {
    parts.push(...(await all<{ bucket: number; ev: string | null; bal: string | null }>(
      db, `SELECT bucket, ev, bal FROM account_history WHERE account = ? AND grain = 'day' AND bucket >= ? AND bucket < ? ORDER BY bucket`,
      account, start, bucketEnd(start, grain),
    )).map((r) => ({ bucket: r.bucket, ev: parseHist(r.ev), bal: parseHist(r.bal) })));
  }
  if (!parts.length) return null;
  return { bucket: start, ev: mergeHist(parts.map((p) => p.ev)), bal: mergeHist(parts.map((p) => p.bal)) };
}

/**
 * The levels an account held at `before`: the balance levels of the latest row with balances that had ended by
 * then (any grain), and followers, mutes and following rebuilt from the follow transitions before it.
 */
export async function levelsBefore(db: D1Database, account: string, before: number): Promise<{ ev: HistData; bal: HistData }> {
  let best: { end: number; bal: HistData | null } | null = null;
  for (const g of ["hour", "day", "week", "month", "year"] as Grain[]) {
    // A row of grain g has ended by `before` when it starts before the bucket that contains `before`.
    const r = await first<{ bucket: number; bal: string | null }>(
      db, `SELECT bucket, bal FROM account_history WHERE account = ? AND grain = ? AND bucket < ? AND bal IS NOT NULL ORDER BY bucket DESC LIMIT 1`,
      account, g, bucketStart(before, g),
    );
    if (r && (!best || bucketEnd(r.bucket, g) > best.end)) best = { end: bucketEnd(r.bucket, g), bal: parseHist(r.bal) };
  }
  const f = (await followLevels(db, [account], before)).get(account)!;
  return {
    bal: closingLevels(best?.bal ?? null),
    ev: { fo: [f.followers, f.followers, f.followers, f.followers], fw: f.following, mu: f.muted },
  };
}
