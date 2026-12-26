// D1 bills every row written and every row scanned. These tests pin down what keeps both low: a bucket that did
// not change is not written again, block metrics above the hour are derived from stored rows, the open week,
// month and year wait for the hour to close, and no periodic query walks a whole table.
import { beforeAll, describe, expect, it } from "vitest";
import {
  bucketEnd, bucketStart, ChainClient, compact, computeDay, DAY, ENGAGEMENT_7D, HOUR, METRIC_BY_ID, parseRange, refreshAccounts, runHistory, runHourly,
  syncMetricDefs, type Grain, type RawBlock,
} from "@tower/core";
import { buildRouter, type ApiEnv } from "../apps/api/src/routes";
import { cfg, freshDb, ingestFixtures, loadFixture } from "./helpers";

type Shim = ReturnType<typeof freshDb>["shim"];

/** The same database, counting the rows each statement changed, per table. */
function counted(db: D1Database) {
  const writes = new Map<string, number>();
  const note = (sql: string, changes: number) => {
    const table = sql.match(/^\s*(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+(\w+)/i)?.[1];
    if (table && changes) writes.set(table, (writes.get(table) ?? 0) + changes);
  };
  type Inner = { sql: string; bind(...a: unknown[]): Inner; run(): Promise<{ meta: { changes: number } }> };
  const wrap = (st: Inner): unknown =>
    new Proxy(st as object, {
      get(target, prop) {
        const t = target as Inner & Record<string | symbol, unknown>;
        if (prop === "inner") return t;
        if (prop === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
        if (prop === "run") return async () => {
          const r = await t.run();
          note(t.sql, r.meta.changes);
          return r;
        };
        const v = t[prop];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  const raw = db as unknown as { prepare(sql: string): Inner; batch(s: Inner[]): Promise<{ meta?: { changes?: number } }[]> };
  const proxy = {
    prepare: (sql: string) => wrap(raw.prepare(sql)),
    batch: async (stmts: { inner: Inner }[]) => {
      const res = await raw.batch(stmts.map((s) => s.inner));
      res.forEach((r, i) => note(stmts[i].inner.sql, r.meta?.changes ?? 0));
      return res;
    },
  };
  return { db: proxy as unknown as D1Database, writes };
}

const T0 = Date.parse("2026-10-05T00:00:00Z") / 1000; // a Monday
const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 19);
type Op = { type: string; value: Record<string, unknown> };

/** One block at `T0 + secs` with these signed operations, committed with the cursor as the scanner does. */
async function apply(db: D1Database, num: number, secs: number, ops: Op[]) {
  const block: RawBlock = {
    previous: "", timestamp: iso(T0 + secs), witness: "w1", block_id: `id${num}`,
    transactions: ops.map((o) => ({ operations: [{ type: `${o.type}_operation`, value: o.value }] })),
    transaction_ids: ops.map((_, i) => `tx${num}-${i}`),
  };
  const parsed = await parseRange([block], num, [], cfg, { hashBody: async (b) => String(b.length) });
  const stmts = compact(parsed.stmts.items);
  stmts.push({
    sql: `INSERT INTO cursor (name, block, block_ts, updated_at) VALUES ('scanner', ?, ?, 0) ON CONFLICT(name) DO UPDATE SET block = excluded.block, block_ts = excluded.block_ts`,
    params: [num, T0 + secs],
  });
  await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
}
const vote = (voter: string): Op => ({ type: "vote", value: { voter, author: "bob", permlink: "p", weight: 10000 } });
const valueOf = (shim: Shim, metric: string, grain: Grain, bucket: number, dim = "") =>
  (shim.sqlite.prepare(`SELECT value FROM metric_rollup WHERE metric = ? AND grain = ? AND dim = ? AND bucket = ?`).get(metric, grain, dim, bucket) as { value: number } | undefined)?.value ?? null;

describe("rollups over real history", () => {
  const fixture = loadFixture();
  const { shim, db } = freshDb();
  const lastTs = Math.max(...fixture.map((b) => Date.parse(b.block.timestamp + "Z") / 1000));

  beforeAll(async () => {
    await ingestFixtures(db, fixture);
    await db.prepare(`INSERT INTO chain_snapshots (ts, block, vesting_fund_pixa, vesting_shares, feed_base, feed_quote, max_block_size) VALUES (?, 1, 94064042753, 94064041963063, 1000, 51833, 2097152)`)
      .bind(lastTs - DAY).run();
    await syncMetricDefs(db);
    await runHourly(db, cfg, { maxHours: 100_000 });
    await runHistory(db, { maxHours: 100_000 });
  }, 120_000);

  it("derives block metrics above the hour to exactly what a scan of the blocks gives", () => {
    let buckets = 0;
    for (const grain of ["day", "week", "month", "year"] as const) {
      const starts = (shim.sqlite.prepare(`SELECT DISTINCT bucket FROM metric_rollup WHERE metric = 'blocks_produced' AND grain = ?`).all(grain) as { bucket: number }[]).map((r) => r.bucket);
      expect(starts.length).toBeGreaterThan(0);
      for (const bucket of starts) {
        for (const id of ["tps", "tx_per_block", "block_utilization", "block_production"]) {
          const scanned = shim.sqlite.prepare(METRIC_BY_ID.get(id)!.sql!).all(bucket, bucketEnd(bucket, grain)) as { dim: string; value: number | null; extra?: string | null }[];
          const stored = shim.sqlite.prepare(`SELECT dim, value, extra FROM metric_rollup WHERE metric = ? AND grain = ? AND bucket = ?`).all(id, grain, bucket) as { dim: string; value: number | null; extra: string | null }[];
          const shape = (rows: { dim: string; value: number | null; extra?: string | null }[]) =>
            rows.map((r) => ({ dim: r.dim, value: r.value, extra: r.extra ?? null })).sort((a, b) => (a.dim < b.dim ? -1 : 1));
          expect(shape(stored), `${id} ${grain} ${bucket}`).toEqual(shape(scanned));
        }
        buckets++;
      }
    }
    expect(buckets).toBeGreaterThan(8);
  });

  it("writes nothing when a bucket is computed again and nothing changed", async () => {
    const c = counted(db);
    await runHourly(c.db, cfg, { maxHours: 100_000, coarseEvery: 0 });
    expect(c.writes.get("metric_rollup") ?? 0).toBe(0);
    await runHistory(c.db, { maxHours: 100_000 });
    expect(c.writes.get("account_history") ?? 0).toBe(0);
    await syncMetricDefs(c.db);
    expect(c.writes.get("metric_defs") ?? 0).toBe(0);
    const day = bucketStart(lastTs, "day") - DAY;
    await computeDay(db, cfg, day, lastTs, day + 2 * DAY);
    await computeDay(c.db, cfg, day, lastTs, day + 2 * DAY);
    expect(c.writes.get("metric_rollup") ?? 0).toBe(0);
  });

  it("reads an artwork's comments through the thread index", () => {
    const plan = (shim.sqlite.prepare(`EXPLAIN QUERY PLAN ${ENGAGEMENT_7D}`).all(0, 1) as { detail: string }[]).map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH c USING INDEX posts_root/);
    expect(plan).toMatch(/SEARCH v USING PRIMARY KEY \(author=\? AND permlink=\?\)/);
  });
});

describe("open buckets", () => {
  it("refreshes the open day on every run, the open week, month and year when an hour closes", async () => {
    const { shim, db } = freshDb();
    const month = bucketStart(T0, "month");
    const at = (grain: Grain) => valueOf(shim, "votes_cast", grain, grain === "month" ? month : bucketStart(T0, grain));
    await apply(db, 1, 10, [vote("a")]);
    await runHourly(db, cfg, { maxHours: 100 });
    expect([at("hour"), at("day"), at("week"), at("month"), at("year")]).toEqual([1, 1, 1, 1, 1]);
    // Five minutes later, in the same hour: the hour and the day follow, the longer periods wait.
    await apply(db, 2, 310, [vote("b")]);
    const c = counted(db);
    await runHourly(c.db, cfg, { maxHours: 100 });
    expect([at("hour"), at("day"), at("week"), at("month"), at("year")]).toEqual([2, 2, 1, 1, 1]);
    // Only the rows that moved were written: the vote counts (total, up) of the hour and of the day, with their
    // active accounts and voters; the blocks, transactions and operations of both.
    expect(c.writes.get("metric_rollup")).toBeLessThan(60);
    // A shorter refresh interval brings them up at once.
    await runHourly(db, cfg, { maxHours: 100, coarseEvery: 0 });
    expect([at("week"), at("month"), at("year")]).toEqual([2, 2, 2]);
    // The hour closes: everything is current again, and the closed hour keeps its two votes.
    await apply(db, 3, HOUR + 20, [vote("c")]);
    await runHourly(db, cfg, { maxHours: 100 });
    expect([at("hour"), at("day"), at("week"), at("month"), at("year")]).toEqual([2, 3, 3, 3, 3]);
    expect(valueOf(shim, "votes_cast", "hour", T0 + HOUR)).toBe(1);
    expect(valueOf(shim, "tps", "month", month, "peak")).toBe(valueOf(shim, "tps", "day", T0, "peak"));
  });

  it("drops a row whose source rows are gone, and nothing else", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 10, [vote("a")]);
    await runHourly(db, cfg, { maxHours: 100 });
    // Rows left from before a reset: a counter dimension and a range dimension the events no longer produce.
    shim.sqlite.prepare(`INSERT INTO metric_rollup (metric, grain, dim, bucket, value) VALUES ('votes_cast', 'day', 'stale', ?, 7), ('block_production', 'day', 'gone', ?, 1)`).run(T0, T0);
    await runHourly(db, cfg, { maxHours: 100 });
    expect(valueOf(shim, "votes_cast", "day", T0, "stale")).toBeNull();
    expect(valueOf(shim, "block_production", "day", T0, "gone")).toBeNull();
    expect(valueOf(shim, "votes_cast", "day", T0, "up")).toBe(1);
    expect(valueOf(shim, "block_production", "day", T0, "w1")).toBe(1);
  });
});

describe("account refresh", () => {
  const amount = (x: number, nai: string, precision: number) => ({ amount: String(x), precision, nai });
  const account = (i: number) => ({
    name: `acct${String(i).padStart(4, "0")}`, created: "2026-09-10T00:00:00", recovery_account: "pixa",
    balance: amount(1000 + i, "@@000000021", 3), pxs_balance: amount(5, "@@000000013", 3), savings_balance: amount(0, "@@000000021", 3),
    savings_pxs_balance: amount(0, "@@000000013", 3), vesting_shares: amount(2_000_000 + i, "@@000000037", 6),
    delegated_vesting_shares: amount(0, "@@000000037", 6), received_vesting_shares: amount(0, "@@000000037", 6),
    vesting_withdraw_rate: amount(0, "@@000000037", 6), next_vesting_withdrawal: "1969-12-31T23:59:59", to_withdraw: 0, withdrawn: 0,
    reward_pixa_balance: amount(0, "@@000000021", 3), reward_pxs_balance: amount(0, "@@000000013", 3), reward_vesting_balance: amount(0, "@@000000037", 6),
    proxy: "", witnesses_voted_for: 0, last_post: "1970-01-01T00:00:00", last_vote_time: "1970-01-01T00:00:00", proxied_vsf_votes: [0, 0, 0, 0],
    posting: { account_auths: i % 2 ? [["pixagram", 1]] : [] },
  });

  it("asks the chain in pages and writes only the accounts, balances and grants that changed", async () => {
    const { shim, db } = freshDb();
    const accounts = Array.from({ length: 450 }, (_, i) => account(i));
    const limits: number[] = [];
    const client = new ChainClient(["http://node.test"], {
      fetcher: (async (_url: unknown, init: { body: string }) => {
        const { method, params } = JSON.parse(init.body);
        if (method !== "database_api.list_accounts") throw new Error(`unexpected ${method}`);
        limits.push(params.limit);
        const page = accounts.filter((a) => a.name >= params.start).slice(0, params.limit);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { accounts: page } }));
      }) as unknown as typeof fetch,
    });
    const count = (table: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

    expect(await refreshAccounts(db, client, cfg, T0 + 300)).toBe(450);
    expect([count("accounts"), count("balances"), count("posting_grants")]).toEqual([450, 450, 225]);
    // An account object carries a profile with a pixel-art avatar: pages stay small enough to arrive in time.
    expect(Math.max(...limits)).toBeLessThanOrEqual(200);
    expect(limits.length).toBeGreaterThanOrEqual(3);

    // Nothing moved on chain: nothing is written, except the time of the refresh.
    const quiet = counted(db);
    await refreshAccounts(quiet.db, client, cfg, T0 + 600);
    expect([...quiet.writes.keys()]).toEqual(["rollup_state"]);
    expect((shim.sqlite.prepare(`SELECT last_bucket FROM rollup_state WHERE job = 'balances_refreshed'`).get() as { last_bucket: number }).last_bucket).toBe(T0 + 600);

    // One account receives PIXA, one grants posting authority, one withdraws it.
    accounts[7].balance = amount(9_999, "@@000000021", 3);
    accounts[8].posting = { account_auths: [["pixagram", 1]] };
    accounts[9].posting = { account_auths: [] };
    const busy = counted(db);
    await refreshAccounts(busy.db, client, cfg, T0 + 900);
    expect(busy.writes.get("balances")).toBe(1);
    expect(busy.writes.get("posting_grants")).toBe(2);
    expect(busy.writes.get("account_history")).toBe(1);
    expect(busy.writes.get("accounts") ?? 0).toBe(0);
    const row = shim.sqlite.prepare(`SELECT pixa, updated_ts, hist_hour FROM balances WHERE account = 'acct0007'`).get() as Record<string, number>;
    expect(row).toEqual({ pixa: 9_999, updated_ts: T0 + 900, hist_hour: T0 });
    expect(count("posting_grants")).toBe(225);
    const level = JSON.parse((shim.sqlite.prepare(`SELECT bal FROM account_history WHERE account = 'acct0007' AND grain = 'hour' AND bucket = ?`).get(T0) as { bal: string }).bal);
    expect(level.pixa).toEqual([1007, 1007, 9_999, 9_999]);

    // The API gives the time the balances were last read from the chain, not the time the row last changed.
    const router = buildRouter();
    const url = new URL("http://x/v1/accounts/acct0003");
    const m = router.match("GET", url.pathname)!;
    if (!("route" in m)) throw new Error("no route");
    const res = await m.route.handler({ request: new Request(url), env: { DB: db } as unknown as ApiEnv, url, params: m.params, exec: {} as ExecutionContext });
    expect(((await res.json()) as { data: { balances: { updated: string } } }).data.balances.updated).toBe(new Date((T0 + 900) * 1000).toISOString());
  });
});

describe("API reads", () => {
  it("serves the newest gauges and a day of blocks per witness from single passes", async () => {
    const { shim, db } = freshDb();
    const now = T0 + 5 * HOUR;
    shim.sqlite.prepare(`INSERT INTO cursor (name, block, block_ts, updated_at) VALUES ('scanner', 5000, ?, 0)`).run(now);
    const gauge = shim.sqlite.prepare(`INSERT INTO metric_rollup (metric, grain, dim, bucket, value, extra) VALUES (?,?,?,?,?,?)`);
    gauge.run("capture_cost", "hour", "majority", T0 + 3 * HOUR, 100, null);
    gauge.run("capture_cost", "hour", "majority", T0 + 4 * HOUR, 250, '{"seats":11}');
    gauge.run("capture_cost", "hour", "stall_finality", T0 + 4 * HOUR, 120, null);
    gauge.run("witness_bench", "hour", "", T0 + 2 * HOUR, 3, null); // last written two hours earlier
    gauge.run("witness_vote_participation", "day", "", T0, 0.4, null);
    gauge.run("transactions", "hour", "", T0 + 4 * HOUR, 77, null);
    const snap = shim.sqlite.prepare(`INSERT INTO witness_snapshots (ts, witness, rank, votes, total_missed, feed_base, feed_quote, signing_key, creation_fee, max_block_size) VALUES (?,?,?,?,0,1000,50000,'PIX5x',3000,65536)`);
    snap.run(now - 60, "alpha", 1, "2000000");
    snap.run(now - 60, "beta", 2, "1000000");
    const blk = shim.sqlite.prepare(`INSERT INTO blocks (num, ts, witness, tx_count, op_count, vop_count, size_bytes) VALUES (?,?,?,0,0,0,0)`);
    blk.run(1, now - 2 * DAY, "alpha"); // older than 24 hours
    blk.run(2, now - HOUR, "alpha");
    blk.run(3, now - 30, "alpha");
    blk.run(4, now - 20, "beta");
    shim.sqlite.prepare(`INSERT INTO witness_missed (block, pos, ts, witness) VALUES (5, 1, ?, 'beta')`).run(now - 10);
    shim.sqlite.prepare(`INSERT INTO witness_votes (voter, witness, since_block) VALUES ('v1', 'alpha', 1), ('v2', 'alpha', 1), ('v1', 'beta', 1)`).run();

    const router = buildRouter();
    const call = async (path: string) => {
      const url = new URL(`http://x${path}`);
      const m = router.match("GET", url.pathname)!;
      if (!("route" in m)) throw new Error("no route");
      const res = await m.route.handler({ request: new Request(url), env: { DB: db } as unknown as ApiEnv, url, params: m.params, exec: {} as ExecutionContext });
      return ((await res.json()) as { data: any }).data;
    };
    const g = await call("/v1/governance");
    expect(g.capture_cost_pxp.map((x: { dim: string; value: number }) => [x.dim, x.value]).sort()).toEqual([["majority", 250], ["stall_finality", 120]]);
    expect(g.capture_cost_pxp.find((x: { dim: string }) => x.dim === "majority").extra).toEqual({ seats: 11 });
    expect(g.bench).toBe(3);
    expect(g.witness_vote_participation).toBe(0.4);
    const w = await call("/v1/witnesses");
    expect(w.map((x: Record<string, unknown>) => [x.witness, x.produced_24h, x.missed_24h, x.voters])).toEqual([["alpha", 2, 0, 2], ["beta", 1, 1, 1]]);
  });
});
