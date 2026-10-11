// Tests for the per-account history, the new parser records, the year grain and the reports.
import { beforeAll, describe, expect, it } from "vitest";
import {
  applyReplayReset, balanceLevelStmts, bucketStart, buildReport, closeDay, compact, computeDay, DAY, getReport, HOUR, ingest, levelsBefore,
  mergeHist, parseRange, periodsClosedBy, pruneHistory, readHistory, replayGap, replayPending, replaySafe, replayStep, REPORT_KINDS, runDaily,
  runHistory, runHourly, storeClosedReports, syncMetricDefs, updateBalLevels, voteSub, type BalanceRow, type ChainClient, type RawBlock,
  type RawVop,
} from "@tower/core";
import { buildRouter, type ApiEnv } from "../apps/api/src/routes";
import { cfg, freshDb, ingestFixtures, loadFixture } from "./helpers";

const T0 = Date.parse("2026-10-05T00:00:00Z") / 1000; // a Monday
const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 19);
type Op = { type: string; value: Record<string, unknown> };

/** Block `num` at `T0 + secs`, with signed operations and virtual operations. */
function block(num: number, secs: number, ops: Op[]): RawBlock {
  return {
    previous: "", timestamp: iso(T0 + secs), witness: "w1", block_id: `id${num}`,
    transactions: ops.map((o) => ({ operations: [{ type: `${o.type}_operation`, value: o.value }] })),
    transaction_ids: ops.map((_, i) => `tx${num}-${i}`),
  };
}
function vop(num: number, secs: number, type: string, value: Record<string, unknown>, i = 0): RawVop {
  return { trx_id: "0", block: num, trx_in_block: 4294967295, op_in_trx: i, virtual_op: true, timestamp: iso(T0 + secs), op: { type: `${type}_operation`, value } };
}
async function apply(db: D1Database, num: number, secs: number, ops: Op[], vops: RawVop[] = []) {
  const parsed = await parseRange([block(num, secs, ops)], num, vops, cfg, { hashBody: async (b) => String(b.length) });
  const stmts = compact(parsed.stmts.items);
  stmts.push({
    sql: `INSERT INTO cursor (name, block, block_ts, updated_at) VALUES ('scanner', ?, ?, 0) ON CONFLICT(name) DO UPDATE SET block = excluded.block, block_ts = excluded.block_ts`,
    params: [num, T0 + secs],
  });
  await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
}
const follow = (follower: string, following: string, what: string[]): Op => ({
  type: "custom_json",
  value: { id: "follow", required_posting_auths: [follower], required_auths: [], json: JSON.stringify(["follow", { follower, following, what }]) },
});
const pixa = (x: number) => ({ amount: String(x), precision: 3, nai: "@@000000021" });
const pxs = (x: number) => ({ amount: String(x), precision: 3, nai: "@@000000013" });

describe("parser records for the new metrics", () => {
  it("logs vote direction, follow transitions, interest, burns, first comments, interest-rate votes and escrow amounts", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 0, [
      { type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: 10000 } },
      { type: "vote", value: { voter: "carol", author: "bob", permlink: "p", weight: -5000 } },
      follow("alice", "bob", ["blog"]),
      { type: "comment", value: { parent_author: "bob", parent_permlink: "p", author: "alice", permlink: "re-p", title: "", body: "nice", json_metadata: "{}" } },
      { type: "escrow_transfer", value: { from: "alice", to: "bob", agent: "carol", escrow_id: 7, hbd_amount: pxs(2000), hive_amount: pixa(5000), fee: pixa(10) } },
    ], [
      vop(1, 0, "interest", { owner: "bob", interest: pxs(123), is_saved_into_hbd_balance: false }, 0),
      vop(1, 0, "clear_null_account_balance", { total_cleared: [pixa(1500), pxs(20)] }, 1),
    ]);
    await apply(db, 2, 3, [{ type: "witness_set_properties", value: { owner: "w1", props: [["hbd_interest_rate", "e803"]], extensions: [] } }]);

    const subs = shim.sqlite.prepare(`SELECT account, sub FROM op_log WHERE type = 'vote' ORDER BY account`).all();
    expect(subs).toEqual([{ account: "alice", sub: "up" }, { account: "carol", sub: "down" }]);
    expect(voteSub(0)).toBe("unvote");
    expect(shim.sqlite.prepare(`SELECT follower, following, what FROM follow_events`).all()).toEqual([{ follower: "alice", following: "bob", what: "blog" }]);
    expect(shim.sqlite.prepare(`SELECT kind, account, pixa, pxs FROM ledger_events ORDER BY kind`).all()).toEqual([
      { kind: "burn", account: "null", pixa: 1500, pxs: 20 },
      { kind: "interest", account: "bob", pixa: 0, pxs: 123 },
    ]);
    expect((shim.sqlite.prepare(`SELECT first_comment_ts AS t FROM accounts WHERE name = 'alice'`).get() as { t: number }).t).toBe(T0);
    expect(shim.sqlite.prepare(`SELECT field, new_value FROM witness_events WHERE witness = 'w1'`).all()).toEqual([{ field: "pxs_interest_rate", new_value: "1000" }]);
    expect(shim.sqlite.prepare(`SELECT account, amount_in, asset_in, amount_out, asset_out FROM market_events WHERE op = 'escrow_transfer'`).get())
      .toEqual({ account: "alice", amount_in: 5000, asset_in: "PIXA", amount_out: 2000, asset_out: "PXS" });
  });

  it("fills vote direction on rows written by an older parser when a range is re-read", async () => {
    const { shim, db } = freshDb();
    shim.sqlite.prepare(`INSERT INTO op_log (block, pos, account, ts, type, sub) VALUES (1, 0, 'alice', ?, 'vote', NULL)`).run(T0);
    await apply(db, 1, 0, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: 2500 } }]);
    expect(shim.sqlite.prepare(`SELECT sub FROM op_log`).all()).toEqual([{ sub: "up" }]);
  });
});

describe("history merge rules", () => {
  it("sums counters, keeps level extremes and the last close", () => {
    const m = mergeHist([
      { ops: 2, ra: [1, 2, 3], pixa: [10, 8, 12, 9], fw: 4 },
      null,
      { ops: 3, ra: [1, 0, 0], pixa: [9, 5, 9, 7], fw: 6 },
    ]);
    expect(m).toEqual({ ops: 5, ra: [2, 2, 3], pixa: [10, 5, 12, 7], fw: 6 });
    expect(mergeHist([null, null])).toBeNull();
  });

  it("opens an hour's level at the value before the first change", () => {
    const b = (pix: number): BalanceRow => ({
      pixa: pix, pxs: 0, savings_pixa: 0, savings_pxs: 0, vests: 1000, delegated_out: 0, received: 0, withdraw_rate: 0,
      to_withdraw: 0, withdrawn: 0, next_withdrawal_ts: null, reward_pixa: 0, reward_pxs: 0, reward_vests: 0,
    });
    const first = updateBalLevels(null, b(100), b(150));
    expect(first.pixa).toEqual([100, 100, 150, 150]);
    const second = updateBalLevels(first, b(150), b(90));
    expect(second.pixa).toEqual([100, 90, 150, 90]);
    expect(second.vests).toEqual([1000, 1000, 1000, 1000]);
  });
});

describe("per-account history", () => {
  const { shim, db } = freshDb();
  const H = HOUR;

  beforeAll(async () => {
    // Monday 5 Oct: hour 0 alice follows bob and votes; hour 1 carol follows bob; hour 2 alice unfollows. Tuesday: alice posts.
    await apply(db, 1, 10, [follow("alice", "bob", ["blog"]), { type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: 10000 } }]);
    await apply(db, 2, H + 10, [follow("carol", "bob", ["blog"])]);
    await apply(db, 3, 2 * H + 10, [follow("alice", "bob", [])]);
    await apply(db, 4, DAY + 5 * H, [{ type: "comment", value: { parent_author: "", parent_permlink: "art", author: "alice", permlink: "a1", title: "", body: "data:image/webp;base64,UklGRhQAAABXRUJQVlA4TAgAAAAvAAAAAAAAAA==", json_metadata: "{}" } }]);
    // The scanner has reached Wednesday 01:00, so Monday and Tuesday are closed.
    shim.sqlite.prepare(`UPDATE cursor SET block_ts = ? WHERE name = 'scanner'`).run(T0 + 2 * DAY + H);
    await runHistory(db, { maxHours: 1000 });
  });

  it("rebuilds followers at every transition and rolls hours into the day", () => {
    const day = shim.sqlite.prepare(`SELECT ev FROM account_history WHERE account = 'bob' AND grain = 'day' AND bucket = ?`).get(T0) as { ev: string };
    const ev = JSON.parse(day.ev);
    expect(ev.fo).toEqual([0, 0, 2, 1]);
    expect(ev.fg).toBe(2);
    expect(ev.fl).toBe(1);
    expect(ev.ru).toBe(1);
    const alice = JSON.parse((shim.sqlite.prepare(`SELECT ev FROM account_history WHERE account = 'alice' AND grain = 'day' AND bucket = ?`).get(T0) as { ev: string }).ev);
    expect(alice.vu).toBe(1);
    expect(alice.fw).toBe(0);
  });

  it("rolls closed days into their week, month and year", () => {
    const rows = shim.sqlite.prepare(`SELECT grain, bucket, ev FROM account_history WHERE account = 'alice' AND grain IN ('week','month','year') ORDER BY grain`).all() as { grain: string; bucket: number; ev: string }[];
    expect(rows.map((r) => r.grain)).toEqual(["month", "week", "year"]);
    for (const r of rows) {
      const ev = JSON.parse(r.ev);
      expect(ev.art).toBe(1); // Tuesday's artwork
      expect(ev.vu).toBe(1); // Monday's vote
    }
    expect(rows.find((r) => r.grain === "week")!.bucket).toBe(T0);
  });

  it("records balance levels and reads the open week from its days", async () => {
    const hour = T0 + 2 * DAY; // Wednesday 00:00, the open day
    const bal = (p: number): BalanceRow => ({
      pixa: p, pxs: 500, savings_pixa: 0, savings_pxs: 0, vests: 2_000_000, delegated_out: 0, received: 0, withdraw_rate: 0,
      to_withdraw: 0, withdrawn: 0, next_withdrawal_ts: null, reward_pixa: 0, reward_pxs: 0, reward_vests: 0,
    });
    const stmts = await balanceLevelStmts(db, hour, [{ account: "alice", prev: bal(1000), next: bal(4000) }]);
    await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
    await runHistory(db, { maxHours: 1000 });
    const week = await readHistory(db, "alice", "week", T0, T0 + 7 * DAY, T0 + 2 * DAY + H);
    expect(week.length).toBe(1);
    expect(week[0].bal?.pixa).toEqual([1000, 1000, 4000, 4000]);
    expect(week[0].ev?.art).toBe(1);
    const before = await levelsBefore(db, "alice", T0 + 3 * DAY);
    expect((before.bal.pixa as number[])[3]).toBe(4000);
  });

  it("keeps hours for 48 hours and days for 62 days of processed time", async () => {
    shim.sqlite.prepare(`INSERT INTO account_history (account, grain, bucket, ev) VALUES ('old', 'hour', ?, '{"ops":1}'), ('old', 'day', ?, '{"ops":1}')`)
      .run(T0 - 3 * DAY, T0 - 70 * DAY);
    await closeDay(db, T0);
    await pruneHistory(db, T0 + 2 * DAY);
    const left = shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM account_history WHERE account = 'old'`).get() as { n: number };
    expect(left.n).toBe(0);
    const oldest = shim.sqlite.prepare(`SELECT MIN(bucket) AS b FROM account_history WHERE grain = 'hour'`).get() as { b: number };
    expect(oldest.b).toBeGreaterThanOrEqual(T0);
  });

  it("serves the history and the 30-day activity through the API", async () => {
    const router = buildRouter();
    const env = { DB: db, CACHE: { get: async () => null } } as unknown as ApiEnv;
    const call = async (path: string) => {
      const url = new URL(`http://x${path}`);
      const m = router.match("GET", url.pathname)!;
      if (!("route" in m)) throw new Error("no route");
      const res = await m.route.handler({ request: new Request(url), env, url, params: m.params, exec: {} as ExecutionContext });
      return { status: res.status, body: (await res.json()) as any };
    };
    const h = await call(`/v1/accounts/alice/history?grain=day&from=${T0}&to=${T0 + 3 * DAY}`);
    expect(h.status).toBe(200);
    expect(h.body.data.points.length).toBe(3);
    expect(h.body.data.points[1].activity.artworks).toBe(1);
    expect(h.body.data.points[2].balances.pixa.close).toBe(4);
    const a = await call(`/v1/accounts/alice/activity?days=7`);
    expect(a.body.data.current.activity.votes_up).toBe(1);
    expect(a.body.data.current.activity.artworks).toBe(1);
    const bob = await call(`/v1/accounts/bob/history?grain=hour&from=${T0}&to=${T0 + 4 * H}`);
    expect(bob.body.data.points.map((p: any) => p.social.followers?.close ?? null)).toEqual([1, 2, 1, 1]);
  });
});

describe("year grain and reports over real history", () => {
  const fixture = loadFixture();
  const { shim, db } = freshDb();
  const lastTs = Math.max(...fixture.map((b) => Date.parse(b.block.timestamp + "Z") / 1000));

  beforeAll(async () => {
    await ingestFixtures(db, fixture);
    db.prepare(
      `INSERT INTO chain_snapshots (ts, block, current_supply, virtual_supply, pxs_supply, vesting_fund_pixa, vesting_shares, feed_base, feed_quote,
         pxs_stop_percent, liquid_pixa, liquid_pxs, max_block_size, content_reward_percent, vesting_reward_percent, proposal_fund_percent, pxs_interest_rate)
       VALUES (?, 1, 100797710060, 113809957813, 251041764, 94064042753, 94064041963063, 1000, 51833, 2000, 5000000000, 100000000, 2097152, 7000, 0, 1500, 0)`,
    ).bind(lastTs - DAY).run();
    await syncMetricDefs(db);
    await runHourly(db, cfg, { maxHours: 100_000 });
    await runDaily(db, cfg, { maxDays: 1000, now: lastTs + DAY });
    await runHistory(db, { maxHours: 100_000 });
  }, 180_000);

  it("sums a year's counters from its months", () => {
    const year = shim.sqlite.prepare(`SELECT value FROM metric_rollup WHERE metric = 'artworks_created' AND grain = 'year' AND dim = ''`).get() as { value: number };
    const months = shim.sqlite.prepare(`SELECT SUM(value) AS v FROM metric_rollup WHERE metric = 'artworks_created' AND grain = 'month' AND dim = ''`).get() as { v: number };
    expect(year.value).toBe(months.v);
    expect(year.value).toBeGreaterThan(0);
  });

  it("builds every report for a day, a week and a month", async () => {
    const day = bucketStart(lastTs, "day") - DAY;
    for (const kind of REPORT_KINDS) {
      for (const period of ["day", "week", "month"] as const) {
        const r = await buildReport(db, cfg, kind, period, day, lastTs + DAY);
        expect(r.json.kind).toBe(kind);
        expect(r.md.startsWith("# Pixa")).toBe(true);
        expect(r.md).not.toContain("undefined");
        expect(r.md).not.toContain("NaN");
      }
    }
    const stats = await buildReport(db, cfg, "statistics", "month", day, lastTs + DAY);
    expect((stats.json.content as any).cumulative.artworks).toBeGreaterThan(0);
    const w = await buildReport(db, cfg, "witnesses", "month", day, lastTs + DAY);
    expect((w.json.production as any).produced).toBeGreaterThan(0);
  });

  it("stores the reports of closed periods once", async () => {
    const day = bucketStart(lastTs, "day") - DAY;
    const first = await storeClosedReports(db, cfg, day, lastTs + DAY);
    expect(first.length).toBe(periodsClosedBy(day).length * 3);
    const again = await storeClosedReports(db, cfg, day, lastTs + DAY);
    expect(again.length).toBe(0);
    const r = await getReport(db, cfg, "finance", "day", day, lastTs + DAY);
    expect(r.stored).toBe(true);
  });

  it("knows which periods a day closes", () => {
    const sunday = Date.parse("2026-10-11T00:00:00Z") / 1000;
    expect(periodsClosedBy(sunday).map((p) => p.period)).toEqual(["day", "week"]);
    const lastOfMonth = Date.parse("2026-09-30T00:00:00Z") / 1000;
    expect(periodsClosedBy(lastOfMonth).map((p) => p.period)).toEqual(["day", "month"]);
  });

  it("computes every new daily metric", async () => {
    const ids = ["inflation", "inflation_rate", "conversion_collateral", "escrow_open", "registrations_activated", "ever_active_accounts",
      "portal_subscribers", "payout_stats_30d", "artwork_engagement_7d", "top_artists_30d", "top_curators_30d"];
    const n = shim.sqlite.prepare(`SELECT COUNT(DISTINCT metric) AS n FROM metric_rollup WHERE grain = 'day' AND metric IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number };
    expect(n.n).toBe(ids.length);
    const people = shim.sqlite.prepare(`SELECT COUNT(DISTINCT account) AS n FROM account_history WHERE grain = 'month'`).get() as { n: number };
    expect(people.n).toBeGreaterThan(10);
  });
});

describe("review regressions", () => {
  const bal = (p: number): BalanceRow => ({
    pixa: p, pxs: 500, savings_pixa: 0, savings_pxs: 0, vests: 2_000_000, delegated_out: 0, received: 0, withdraw_rate: 0,
    to_withdraw: 0, withdrawn: 0, next_withdrawal_ts: null, reward_pixa: 0, reward_pxs: 0, reward_vests: 0,
  });
  const exec = async (db: D1Database, stmts: { sql: string; params: unknown[] }[]) => {
    if (stmts.length) await db.batch(stmts.map((x) => db.prepare(x.sql).bind(...(x.params as unknown[]))));
  };
  const api = (db: D1Database) => {
    const router = buildRouter();
    const env = { DB: db, CACHE: { get: async () => null } } as unknown as ApiEnv;
    return async (path: string) => {
      const url = new URL(`http://x${path}`);
      const m = router.match("GET", url.pathname)!;
      if (!("route" in m)) throw new Error("no route");
      const res = await m.route.handler({ request: new Request(url), env, url, params: m.params, exec: {} as ExecutionContext });
      return (await res.json()) as any;
    };
  };

  it("carries balances and followers set days before the requested range", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 10, [follow("carol", "alice", ["blog"])]);
    for (let d = 1; d <= 3; d++) await apply(db, 1 + d, d * DAY + 5 * HOUR, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: 100 } }]);
    await exec(db, await balanceLevelStmts(db, T0, [{ account: "alice", prev: bal(1000), next: bal(4000) }]));
    shim.sqlite.prepare(`UPDATE cursor SET block_ts = ? WHERE name = 'scanner'`).run(T0 + 4 * DAY + 6 * HOUR);
    await runHistory(db, { maxHours: 1000 });
    const before = await levelsBefore(db, "alice", T0 + 3 * DAY);
    expect((before.bal.pixa as number[])[3]).toBe(4000);
    expect((before.ev.fo as number[])[3]).toBe(1);
    const call = api(db);
    const day = await call(`/v1/accounts/alice/history?grain=day&from=${T0 + 2 * DAY}`);
    for (const point of day.data.points) {
      expect(point.balances.pixa.close).toBe(4);
      expect(point.social.followers.close).toBe(1);
    }
    const hour = await call(`/v1/accounts/alice/history?grain=hour`);
    expect(hour.data.points[0].balances.pixa.close).toBe(4);
    const act = await call(`/v1/accounts/alice/activity?days=7`);
    expect(act.data.followers).toBe(1);
  });

  it("never loses history when the scanner is rewound", async () => {
    const { shim, db } = freshDb();
    for (let h = 0; h < 24 * 4; h += 3) await apply(db, 1 + h, h * HOUR + 60, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: `p${h}`, weight: 100 } }]);
    await exec(db, await balanceLevelStmts(db, T0 + 2 * HOUR, [{ account: "alice", prev: bal(1000), next: bal(4000) }]));
    shim.sqlite.prepare(`UPDATE cursor SET block_ts = ? WHERE name = 'scanner'`).run(T0 + 4 * DAY + 6 * HOUR);
    await runHistory(db, { maxHours: 1000 });
    const read = () => shim.sqlite.prepare(`SELECT ev, bal FROM account_history WHERE account = 'alice' AND grain = ? AND bucket = ?`);
    const day0 = read().get("day", T0) as { ev: string; bal: string };
    const month = read().get("month", bucketStart(T0, "month")) as { ev: string; bal: string };
    expect(JSON.parse(month.ev).ops).toBe(32);
    // Rewind to day 0 10:30, then catch up again.
    for (const t of [T0 + 10 * HOUR + 1800, T0 + DAY + 23 * HOUR + 1800, T0 + 5 * DAY + HOUR]) {
      shim.sqlite.prepare(`UPDATE cursor SET block_ts = ? WHERE name = 'scanner'`).run(t);
      await runHistory(db, { maxHours: 72 });
    }
    expect(read().get("day", T0)).toEqual(day0);
    const after = read().get("month", bucketStart(T0, "month")) as { ev: string; bal: string };
    expect(JSON.parse(after.ev).ops).toBe(32);
    expect(JSON.parse(after.bal).pixa).toEqual([1000, 1000, 4000, 4000]);
  });

  it("rebuilds days whose hours were pruned from events, keeping their balance levels", async () => {
    const { shim, db } = freshDb();
    for (let h = 0; h < 24 * 4; h += 3) await apply(db, 1 + h, h * HOUR + 60, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: `p${h}`, weight: 100 } }]);
    await exec(db, await balanceLevelStmts(db, T0 + 2 * HOUR, [{ account: "alice", prev: bal(1000), next: bal(4000) }]));
    shim.sqlite.prepare(`UPDATE cursor SET block_ts = ? WHERE name = 'scanner'`).run(T0 + 4 * DAY + 6 * HOUR);
    await runHistory(db, { maxHours: 1000 });
    // Reset the history state, as the end of a replay does: everything is processed again from the first block.
    shim.sqlite.prepare(`DELETE FROM rollup_state WHERE job = 'history_hour'`).run();
    await runHistory(db, { maxHours: 1000 });
    const day0 = shim.sqlite.prepare(`SELECT ev, bal FROM account_history WHERE account = 'alice' AND grain = 'day' AND bucket = ?`).get(T0) as { ev: string; bal: string };
    expect(JSON.parse(day0.ev).vu).toBe(8);
    expect(JSON.parse(day0.bal).pixa).toEqual([1000, 1000, 4000, 4000]);
  });

  it("replays older blocks with event writes only, then resets the rollups", async () => {
    const { shim, db } = freshDb();
    // Data as an older parser left it: a vote without its direction.
    await apply(db, 1, 0, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: -100 } }]);
    await apply(db, 2, 3, [follow("alice", "bob", ["blog"])]);
    shim.sqlite.prepare(`UPDATE op_log SET sub = NULL`).run();
    shim.sqlite.prepare(`DELETE FROM follow_events`).run();
    shim.sqlite.prepare(`DELETE FROM follows`).run(); // a later unfollow: replaying the follow must not bring it back
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_next', 1, 0), ('replay_to', 2, 0), ('hour', ?, 1), ('day', ?, 1)`).run(T0, T0);
    const blocks = [block(1, 0, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: -100 } }]), block(2, 3, [follow("alice", "bob", ["blog"])])];
    const client = {
      nodeCount: 1,
      getDynamicGlobalProperties: async () => ({ last_irreversible_block_num: 2, head_block_number: 2 }),
      getBlockRange: async (from: number, count: number) => ({ blocks: blocks.slice(from - 1, from - 1 + count), bytes: 100, node: "fake" }),
      getVirtualOps: async () => [],
      getBlockHeaderId: async () => null,
      demote: () => {},
    } as unknown as ChainClient;
    const step = await replayStep(db, client, { ...cfg, maxBlocksPerTick: 1 });
    expect(step.pending).toBe(true);
    expect(shim.sqlite.prepare(`SELECT last_bucket FROM rollup_state WHERE job = 'replay_next'`).get()).toEqual({ last_bucket: 2 });
    const done = await replayStep(db, client, cfg);
    expect(done.done).toBe(true);
    expect(shim.sqlite.prepare(`SELECT sub FROM op_log WHERE type = 'vote'`).get()).toEqual({ sub: "down" });
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM follow_events`).get()).toEqual({ n: 1 });
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM follows`).get()).toEqual({ n: 0 });
    expect(shim.sqlite.prepare(`SELECT block FROM cursor`).get()).toEqual({ block: 2 });
    // Done, not yet reset: event-based jobs still wait, so none can write a state the reset is about to clear.
    expect(shim.sqlite.prepare(`SELECT job FROM rollup_state ORDER BY job`).all()).toEqual([{ job: "day" }, { job: "hour" }, { job: "replay_done" }]);
    expect(await replayPending(db)).toBe(true);
    expect(await runHistory(db)).toEqual({ hours: 0, waiting: "replay" });
    // The job runner applies the reset: rollups and history start again from the first block.
    expect(await applyReplayReset(db)).toBe(true);
    expect(shim.sqlite.prepare(`SELECT job FROM rollup_state ORDER BY job`).all()).toEqual([]);
    expect(await replayPending(db)).toBe(false);
    expect(await applyReplayReset(db)).toBe(false);
  });

  it("ignores Hivemind list operations in follows", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 0, [follow("alice", "bob", ["blog"])]);
    await apply(db, 2, 3, [follow("alice", "bob", ["blacklist"])]);
    expect(shim.sqlite.prepare(`SELECT what FROM follows`).all()).toEqual([{ what: "blog" }]);
    expect(shim.sqlite.prepare(`SELECT what FROM follow_events`).all()).toEqual([{ what: "blog" }]);
  });

  it("closes no day before the hourly rollup has run", async () => {
    const { db } = freshDb();
    await apply(db, 1, 0, [{ type: "vote", value: { voter: "alice", author: "bob", permlink: "p", weight: 100 } }]);
    await apply(db, 2, 3 * DAY, []);
    const r = await runDaily(db, cfg, { maxDays: 10 });
    expect(r.closed).toEqual([]);
  });
});

describe("replay robustness", () => {
  /** A node serving `blocks` (block n at index n - 1), or failing, or answering with nothing. */
  const node = (blocks: RawBlock[], mode: "ok" | "fail" | "empty" = "ok") => ({
    nodeCount: 1,
    getDynamicGlobalProperties: async () => ({ last_irreversible_block_num: blocks.length, head_block_number: blocks.length }),
    getBlockRange: async (from: number, count: number) => {
      if (mode === "fail") throw new Error("node down");
      return { blocks: mode === "empty" ? [] : blocks.slice(from - 1, from - 1 + count), bytes: 100, node: "fake" };
    },
    getVirtualOps: async () => [],
    getBlockHeaderId: async () => null,
    demote: () => {},
  }) as unknown as ChainClient;
  const stateOf = (shim: ReturnType<typeof freshDb>["shim"], job: string) =>
    (shim.sqlite.prepare(`SELECT last_bucket FROM rollup_state WHERE job = ?`).get(job) as { last_bucket: number } | undefined)?.last_bucket ?? null;
  const markers = (shim: ReturnType<typeof freshDb>["shim"], next: number, to: number, updatedAt = 1) =>
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_next', ?, ?), ('replay_to', ?, ?)`).run(next, updatedAt, to, updatedAt);

  it("backs off after a failure, halves its batch, raises one alert after five in a row and resumes", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 0, []);
    markers(shim, 1, 1);
    const chain = [block(1, 0, [])];
    const first = await replayStep(db, node(chain, "fail"), cfg);
    expect(first).toMatchObject({ pending: true, error: "node down" });
    expect(stateOf(shim, "replay_errors")).toBe(1);
    expect(stateOf(shim, "replay_batch")).toBe(cfg.backfillBatch / 2);
    expect(stateOf(shim, "replay_retry_at")! - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(29);
    // Within the backoff nothing is tried.
    expect(await replayStep(db, node(chain, "fail"), cfg)).toEqual({ pending: true, waiting: true });
    for (let i = 0; i < 5; i++) {
      shim.sqlite.prepare(`UPDATE rollup_state SET last_bucket = 0 WHERE job = 'replay_retry_at'`).run();
      await replayStep(db, node(chain, "fail"), cfg);
    }
    expect(stateOf(shim, "replay_errors")).toBe(6);
    expect(shim.sqlite.prepare(`SELECT block, kind, severity, subject FROM invariant_events`).all())
      .toEqual([{ block: 1, kind: "replay_stalled", severity: "amber", subject: null }]);
    shim.sqlite.prepare(`UPDATE rollup_state SET last_bucket = 0 WHERE job = 'replay_retry_at'`).run();
    const ok = await replayStep(db, node(chain), cfg);
    expect(ok.done).toBe(true);
    expect(stateOf(shim, "replay_errors")).toBeNull();
    expect(stateOf(shim, "replay_done")).toBe(1);
  });

  it("counts a node that returns no blocks as a failure", async () => {
    const { shim, db } = freshDb();
    await apply(db, 1, 0, []);
    markers(shim, 1, 1);
    const r = await replayStep(db, node([block(1, 0, [])], "empty"), cfg);
    expect(r.error).toMatch(/no blocks/);
    expect(stateOf(shim, "replay_errors")).toBe(1);
    expect(stateOf(shim, "replay_next")).toBe(1);
  });

  it("first extends the target to blocks the previous version ingested after the migration", async () => {
    const { shim, db } = freshDb();
    for (const n of [1, 2, 3]) await apply(db, n, n * 3, []);
    markers(shim, 1, 1, 0); // as the migration wrote them, when the cursor was at block 1
    const chain = [1, 2, 3].map((n) => block(n, n * 3, []));
    const r = await replayStep(db, node(chain), { ...cfg, maxBlocksPerTick: 1 });
    expect(r).toMatchObject({ pending: true, to: 1, remaining: 2 });
    expect(stateOf(shim, "replay_to")).toBe(3);
    expect((await replayStep(db, node(chain), cfg)).done).toBe(true);
  });

  it("commits the last parsed block with the cursor, and replays a gap left by another version", async () => {
    const { shim, db } = freshDb();
    const chain = [1, 2, 3, 4, 5].map((n) => block(n, n * 3, []));
    await ingest(db, node(chain.slice(0, 3)), cfg);
    expect(stateOf(shim, "parsed_to")).toBe(3);
    expect(shim.sqlite.prepare(`SELECT block FROM cursor`).get()).toEqual({ block: 3 });
    expect(await replayGap(db, cfg)).toBeNull();
    // An older deploy (no parsed_to) moves the cursor on to 5.
    shim.sqlite.prepare(`UPDATE cursor SET block = 5`).run();
    expect(await replayGap(db, cfg)).toEqual({ from: 4, to: 5 });
    expect([stateOf(shim, "replay_next"), stateOf(shim, "replay_to")]).toEqual([4, 5]);
    // A replay already under way is widened, never narrowed.
    shim.sqlite.prepare(`UPDATE rollup_state SET last_bucket = 2 WHERE job = 'replay_next'`).run();
    shim.sqlite.prepare(`UPDATE cursor SET block = 9`).run();
    await replayGap(db, cfg);
    expect([stateOf(shim, "replay_next"), stateOf(shim, "replay_to")]).toEqual([2, 9]);
  });

  it("does not back off or alert when a step committed ranges before failing", async () => {
    const { shim, db } = freshDb();
    const chain = Array.from({ length: 12 }, (_, i) => block(i + 1, (i + 1) * 3, []));
    for (let n = 1; n <= 12; n++) await apply(db, n, n * 3, []);
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_next', 1, 1), ('replay_to', 12, 1), ('replay_batch', 2, 1)`).run();
    let calls = 0;
    const flaky = {
      ...node(chain),
      getBlockRange: async (from: number, count: number) => {
        if (++calls % 3 === 0) throw new Error("timeout"); // every third request fails
        return { blocks: chain.slice(from - 1, from - 1 + Math.min(count, 2)), bytes: 100, node: "fake" };
      },
    } as unknown as ChainClient;
    const r = await replayStep(db, flaky, cfg);
    expect(r).toMatchObject({ pending: true, error: "timeout", to: 4 });
    expect(stateOf(shim, "replay_next")).toBe(5);
    expect([stateOf(shim, "replay_errors"), stateOf(shim, "replay_retry_at")]).toEqual([null, null]);
    expect(stateOf(shim, "replay_batch")).toBe(1);
    // No backoff: the next step goes on at once.
    expect((await replayStep(db, flaky, cfg)).waiting).toBeUndefined();
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM invariant_events`).get()).toEqual({ n: 0 });
  });

  /** Witness parameter sets as the replay (event writes only) or live ingestion write them. */
  const rate = (hex: string): Op => ({ type: "witness_set_properties", value: { owner: "w1", props: [["hbd_interest_rate", hex]], extensions: [] } });
  async function replayBlock(db: D1Database, num: number, secs: number, ops: Op[]) {
    const parsed = await parseRange([block(num, secs, ops)], num, [], cfg, { hashBody: async (b) => String(b.length) });
    await db.batch(compact(replaySafe(parsed.stmts.items)).map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
  }
  const rateRows = (shim: ReturnType<typeof freshDb>["shim"]) =>
    shim.sqlite.prepare(`SELECT block, old_value, new_value FROM witness_events WHERE field = 'pxs_interest_rate' ORDER BY block`).all();

  it("logs every witness parameter set during a replay, then keeps only real changes", async () => {
    // History: block 10 sets 1000, block 500 sets 1500. Live block 900 re-sends 1500 while the replay has only
    // reached block 10: compared with that, it looks like a change from 1000.
    const { shim, db } = freshDb();
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_next', 11, 1), ('replay_to', 600, 1)`).run();
    await replayBlock(db, 10, 30, [rate("e803")]);
    await apply(db, 900, 2700, [rate("dc05")]);
    await replayBlock(db, 500, 1500, [rate("dc05")]);
    shim.sqlite.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_next','replay_to')`).run();
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_done', 600, 1)`).run();
    await applyReplayReset(db);
    expect(rateRows(shim)).toEqual([
      { block: 10, old_value: null, new_value: "1000" },
      { block: 500, old_value: "1000", new_value: "1500" },
    ]);
  });

  it("keeps a real change logged live during a replay that a partial history made look like none", async () => {
    // History: block 10 sets 1000, block 500 sets 1500. Live block 900 goes back to 1000 while the replay has only
    // reached block 10: compared with that, it looks like no change and would have been dropped.
    const { shim, db } = freshDb();
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_next', 11, 1), ('replay_to', 600, 1)`).run();
    await replayBlock(db, 10, 30, [rate("e803")]);
    await apply(db, 900, 2700, [rate("e803")]);
    await replayBlock(db, 500, 1500, [rate("dc05")]);
    shim.sqlite.prepare(`DELETE FROM rollup_state WHERE job IN ('replay_next','replay_to')`).run();
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_done', 600, 1)`).run();
    await applyReplayReset(db);
    expect(rateRows(shim)).toEqual([
      { block: 10, old_value: null, new_value: "1000" },
      { block: 500, old_value: "1000", new_value: "1500" },
      { block: 900, old_value: "1500", new_value: "1000" },
    ]);
    // Outside a replay, an unchanged value is not logged.
    await apply(db, 950, 2850, [rate("e803")]);
    expect(rateRows(shim)).toHaveLength(3);
  });

  it("never moves the hourly state past a day whose aggregate failed", async () => {
    const { shim, db } = freshDb();
    const vote = (voter: string): Op => ({ type: "vote", value: { voter, author: "bob", permlink: "p", weight: 10000 } });
    await apply(db, 1, HOUR, [vote("a")]);
    await apply(db, 2, DAY + HOUR, [vote("c")]);
    await apply(db, 3, 2 * DAY + HOUR, []);
    // A day row left from before a reset.
    shim.sqlite.prepare(`INSERT INTO metric_rollup (metric, grain, dim, bucket, value) VALUES ('votes_cast', 'day', '', ?, 999)`).run(T0);
    // The first aggregate (day 0's, built from its hours) fails once, as a D1 timeout would.
    let fail = true;
    const flaky = new Proxy(db as object, {
      get(target, prop) {
        const t = target as Record<string | symbol, unknown>;
        if (prop === "batch") {
          return async (stmts: { sql?: string }[]) => {
            if (fail && stmts.some((x) => /SELECT metric, \?, dim, \?, SUM\(value\)/.test(String(x.sql)))) {
              fail = false;
              throw new Error("D1 timeout");
            }
            return (t.batch as (s: unknown[]) => Promise<unknown>).call(target, stmts);
          };
        }
        const v = t[prop];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as D1Database;
    await expect(runHourly(flaky, cfg, { maxHours: 720 })).rejects.toThrow(/D1 timeout/);
    expect(stateOf(shim, "hour")).toBe(T0 + 22 * HOUR);
    expect((await runDaily(db, cfg, { maxDays: 31 })).closed).toEqual([]);
    await runHourly(db, cfg, { maxHours: 720 });
    expect(shim.sqlite.prepare(`SELECT value FROM metric_rollup WHERE metric = 'votes_cast' AND grain = 'day' AND dim = '' AND bucket = ?`).get(T0)).toEqual({ value: 1 });
    expect((await runDaily(db, cfg, { maxDays: 31 })).closed).toEqual([T0, T0 + DAY]);
  });

  it("counts accounts nobody followed at the end of each day, from the follow history", async () => {
    const { shim, db } = freshDb();
    shim.sqlite.exec(`INSERT INTO accounts (name, is_system, is_portal, created_ts) VALUES ('alice', 0, 0, 0), ('bob', 0, 0, 0)`);
    const voteBy = (voter: string): Op => ({ type: "vote", value: { voter, author: "x", permlink: "p", weight: 100 } });
    await apply(db, 1, HOUR, [follow("alice", "bob", ["blog"]), voteBy("bob")]); // day 0: alice follows bob
    await apply(db, 2, 2 * DAY + HOUR, [follow("alice", "bob", []), voteBy("bob")]); // day 2: alice unfollows
    await apply(db, 3, 4 * DAY, []);
    const value = async (d: number) => {
      await computeDay(db, cfg, T0 + d * DAY, T0 + 4 * DAY, T0 + 30 * DAY, "isolated_active_accounts");
      return (shim.sqlite.prepare(`SELECT value FROM metric_rollup WHERE metric = 'isolated_active_accounts' AND bucket = ?`).get(T0 + d * DAY) as { value: number }).value;
    };
    // bob was followed at the end of day 0 (alice, the only other active account, was not); not at the end of day 2.
    expect(await value(0)).toBe(1);
    expect(await value(2)).toBe(2);
  });

  it("fills in what a witness parameter changed from once the replay has read its earlier changes", async () => {
    const { shim, db } = freshDb();
    const add = shim.sqlite.prepare(`INSERT INTO witness_events (block, pos, ts, witness, op, field, old_value, new_value) VALUES (?, 0, 0, ?, 'witness_set_properties', ?, ?, ?)`);
    // Logged live after the deploy, before the replay reached the earlier history.
    add.run(50, "w1", "pxs_interest_rate", null, "1000");
    add.run(60, "w1", "pxs_interest_rate", "1000", "1500");
    add.run(70, "w2", "pxs_interest_rate", null, "0");
    add.run(80, "", "proxy:alice", null, "bob");
    // Written by the replay.
    add.run(10, "w1", "pxs_interest_rate", null, "1000");
    add.run(5, "w2", "pxs_interest_rate", null, "300");
    add.run(8, "", "proxy:alice", null, "bob");
    shim.sqlite.prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('replay_done', 90, 1)`).run();
    expect(await applyReplayReset(db)).toBe(true);
    expect(shim.sqlite.prepare(`SELECT block, witness, field, old_value, new_value FROM witness_events ORDER BY block`).all()).toEqual([
      { block: 5, witness: "w2", field: "pxs_interest_rate", old_value: null, new_value: "300" },
      { block: 8, witness: "", field: "proxy:alice", old_value: null, new_value: "bob" },
      { block: 10, witness: "w1", field: "pxs_interest_rate", old_value: null, new_value: "1000" },
      { block: 60, witness: "w1", field: "pxs_interest_rate", old_value: "1000", new_value: "1500" },
      { block: 70, witness: "w2", field: "pxs_interest_rate", old_value: "300", new_value: "0" },
      { block: 80, witness: "", field: "proxy:alice", old_value: null, new_value: "bob" },
    ]);
  });
});
