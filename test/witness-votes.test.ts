// The witness votes the Tower counts must be those the chain counts: the chain also drops all votes of an account at once.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compact, METRIC_BY_ID, parseRange, processInvariants, replaySafe, type RawBlock, type RawVop } from "@tower/core";
import { cfg, freshDb, root } from "./helpers";

type Op = { type: string; value: Record<string, unknown> };
const T0 = Date.parse("2026-10-01T00:00:00Z") / 1000;
const iso = (num: number) => new Date((T0 + num * 3) * 1000).toISOString().slice(0, 19);

function blockOf(num: number, ops: Op[]): RawBlock {
  return {
    previous: "", timestamp: iso(num), witness: "w", block_id: `id${num}`,
    transactions: ops.map((o) => ({ operations: [{ type: `${o.type}_operation`, value: o.value }] })),
    transaction_ids: ops.map((_, i) => `tx${num}-${i}`),
  };
}

/** A virtual operation at the end of a block or, with `trx`, right after the signed operation that caused it. */
const vopOf = (num: number, i: number, o: Op, trx = 4294967295): RawVop => ({
  trx_id: "0", block: num, trx_in_block: trx, op_in_trx: trx === 4294967295 ? i + 1 : 1, virtual_op: true, timestamp: iso(num),
  op: { type: `${o.type}_operation`, value: o.value },
}) as RawVop;

/** Blocks from `start` on, committed as one range. */
async function apply(db: D1Database, start: number, blocks: { ops?: Op[]; vops?: Op[]; trx?: number }[], replay = false) {
  const parsed = await parseRange(
    blocks.map((b, i) => blockOf(start + i, b.ops ?? [])), start,
    blocks.flatMap((b, i) => (b.vops ?? []).map((o, k) => vopOf(start + i, k, o, b.trx))), cfg,
  );
  const stmts = compact(replay ? replaySafe(parsed.stmts.items) : parsed.stmts.items);
  await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
  return { parsed, stmts };
}

const vote = (account: string, witness: string, approve = true): Op => ({ type: "account_witness_vote", value: { account, witness, approve } });
const proxy = (account: string, to: string): Op => ({ type: "account_witness_proxy", value: { account, proxy: to } });
const cleared = (account: string, from: string): Op => ({ type: "proxy_cleared", value: { account, proxy: from } });

type Shim = ReturnType<typeof freshDb>["shim"];
const rows = (shim: Shim, sql: string) => (shim.sqlite.prepare(sql).all() as Record<string, unknown>[]).map((r) => Object.values(r).join(">"));
const votes = (shim: Shim) => rows(shim, `SELECT voter, witness FROM witness_votes ORDER BY voter, witness`);
const proxies = (shim: Shim) => rows(shim, `SELECT account, proxy FROM proxies ORDER BY account`);
const red = (shim: Shim) => rows(shim, `SELECT kind, subject FROM invariant_events WHERE severity <> 'info'`);

describe("witness votes the chain removes by itself", () => {
  it("setting a proxy removes the account's votes, and only those", async () => {
    const { shim, db } = freshDb();
    await apply(db, 10, [{ ops: [vote("alice", "w1"), vote("alice", "w2"), vote("bob", "w1")] }]);
    await apply(db, 11, [{ ops: [proxy("alice", "carol")] }]);
    expect(votes(shim)).toEqual(["bob>w1"]);
    // Taking the proxy away brings no vote back; the account votes again.
    await apply(db, 12, [{ ops: [proxy("alice", "")], vops: [cleared("alice", "carol")], trx: 0 }]);
    expect(votes(shim)).toEqual(["bob>w1"]);
    await apply(db, 13, [{ ops: [vote("alice", "w3")] }]);
    expect(votes(shim)).toEqual(["alice>w3", "bob>w1"]);
  });

  it.each(["declined_voting_rights", "expired_account_notification"])("%s removes the account's votes", async (type) => {
    const { shim, db } = freshDb();
    await apply(db, 10, [{ ops: [vote("alice", "w1"), vote("bob", "w1")] }]);
    await apply(db, 11, [{ vops: [{ type, value: { account: "alice" } }] }]);
    expect(votes(shim)).toEqual(["bob>w1"]);
    expect(red(shim)).toEqual([]);
  });

  it("keeps the chain's order inside one range, and a replay of it changes nothing", async () => {
    const { shim, db } = freshDb();
    const range = [
      { ops: [vote("alice", "w1")] },
      { ops: [proxy("alice", "carol")] },
      { ops: [proxy("alice", "")], vops: [cleared("alice", "carol")], trx: 0 },
      { ops: [vote("alice", "w2")] },
    ];
    await apply(db, 10, range);
    expect(votes(shim)).toEqual(["alice>w2"]);
    await apply(db, 10, range);
    expect(votes(shim)).toEqual(["alice>w2"]);
    await apply(db, 10, range, true);
    expect(votes(shim)).toEqual(["alice>w2"]);
  });

  it("an account that changes its proxy keeps the new one", async () => {
    const { shim, db } = freshDb();
    await apply(db, 10, [{ ops: [proxy("alice", "carol")] }]);
    await apply(db, 11, [{ ops: [proxy("alice", "dave")], vops: [cleared("alice", "carol")], trx: 0 }]);
    expect(proxies(shim)).toEqual(["alice>dave"]);
    await apply(db, 12, [{ vops: [cleared("alice", "dave")] }]);
    expect(proxies(shim)).toEqual([]);
  });

  it("follows the node's numbering inside a transaction: a virtual operation comes before the next signed one", async () => {
    const { shim, db } = freshDb();
    await apply(db, 10, [{ ops: [proxy("alice", "carol")] }]);
    // One transaction: signed operation 0, its virtual one (number 1), signed operation 1 (number 2).
    const two = blockOf(11, [proxy("alice", "")]);
    two.transactions[0].operations.push({ type: "account_witness_proxy_operation", value: { account: "alice", proxy: "carol" } });
    const parsed = await parseRange([two], 11, [vopOf(11, 0, cleared("alice", "carol"), 0)], cfg);
    await db.batch(compact(parsed.stmts.items).map((s) => db.prepare(s.sql).bind(...(s.params as unknown[]))));
    expect(proxies(shim)).toEqual(["alice>carol"]);
  });
});

describe("migration 0005", () => {
  const sql = readFileSync(`${root}/migrations/0005_stale_witness_votes.sql`, "utf8");
  const seeded = () => {
    const { shim } = freshDb();
    const put = (s: string, ...a: (string | number | null)[]) => shim.sqlite.prepare(s).run(...a);
    for (const num of [100, 1000, 2000, 3000]) {
      put(`INSERT INTO blocks (num, ts, witness, tx_count, op_count, vop_count, size_bytes) VALUES (?, ?, 'w', 0, 0, 0, 0)`, num, T0 + num * 3);
    }
    for (const [account, proxied, n] of [["none", null, 0], ["proxied", "carol", 0], ["votes", null, 1], ["recent", null, 0]] as const) {
      put(`INSERT INTO balances (account, proxy, witnesses_voted_for) VALUES (?,?,?)`, account, proxied, n);
      put(`INSERT INTO witness_votes (voter, witness, since_block) VALUES (?, 'w1', ?)`, account, account === "recent" ? 2500 : 100);
    }
    put(`INSERT INTO witness_votes (voter, witness, since_block) VALUES ('unread', 'w1', 100)`);
    return { shim, put };
  };

  it("removes the rows of accounts without votes, not recent ones or accounts it never read", () => {
    const { shim, put } = seeded();
    put(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES ('balances_refreshed', ?, 0)`, T0 + 3000 * 3);
    shim.sqlite.exec(sql);
    expect(votes(shim)).toEqual(["recent>w1", "unread>w1", "votes>w1"]);
  });

  it("removes the votes from before a proxy also when the account votes for itself again", () => {
    const { shim, put } = seeded();
    const event = (num: number, to: string) =>
      put(`INSERT INTO witness_events (block, pos, ts, witness, op, field, new_value) VALUES (?, 0, 0, ?, 'account_witness_proxy', 'proxy:votes', ?)`, num, to, to);
    event(1000, "carol");
    event(2000, "");
    put(`INSERT INTO witness_votes (voter, witness, since_block) VALUES ('votes', 'w3', 2500)`);
    shim.sqlite.exec(sql);
    expect(votes(shim)).toEqual(["none>w1", "proxied>w1", "recent>w1", "unread>w1", "votes>w3"]);
  });

  it("removes nothing before the accounts were read once", () => {
    const { shim } = seeded();
    shim.sqlite.exec(sql);
    expect(votes(shim)).toHaveLength(5);
  });
});

describe("NFT operations", () => {
  it("are known: activity is counted and no alert is raised", async () => {
    const { shim, db } = freshDb();
    const buy: Op = { type: "nft", value: { account: "bob", action: { type: "nft_buy", value: { author: "alice", permlink: "p", edition: 1 } }, extensions: [] } };
    const pxs = (amount: string) => ({ amount, precision: 3, nai: "@@000000013" });
    const { parsed } = await apply(db, 10, [{
      ops: [buy], trx: 0,
      vops: [
        { type: "nft_sold", value: { seller: "carol", buyer: "bob", author: "alice", permlink: "p", edition: 1, price: pxs("2000"), royalty: pxs("100") } },
        { type: "nft_royalty", value: { creator: "alice", seller: "carol", buyer: "bob", permlink: "p", edition: 1, royalty: pxs("100") } },
      ],
    }]);
    expect(parsed.stats.unknown).toEqual({});
    expect(red(shim)).toEqual([]);
    expect(rows(shim, `SELECT account, type FROM op_log`)).toEqual(["bob>nft"]);
  });
});

const restriction = (account: string, blacklist: "transfer" | "vote", restricted: boolean): Op =>
  ({ type: "account_restriction_changed", value: { account, blacklist, restricted } });

describe("restrictions by the witnesses' lists", () => {
  it("the vote list removes the witness votes and the proxy; the transfer list and the end of a restriction do not", async () => {
    const { shim, db } = freshDb();
    await apply(db, 10, [{ ops: [vote("alice", "w1"), vote("alice", "w2"), vote("bob", "w1"), proxy("carol", "bob")] }]);
    await apply(db, 11, [{ vops: [restriction("alice", "transfer", true), restriction("bob", "transfer", true)] }]);
    expect(votes(shim)).toEqual(["alice>w1", "alice>w2", "bob>w1"]);
    await apply(db, 12, [{ vops: [restriction("alice", "vote", true), cleared("carol", "bob"), restriction("carol", "vote", true)] }]);
    expect(votes(shim)).toEqual(["bob>w1"]);
    expect(proxies(shim)).toEqual([]);
    await apply(db, 13, [{ vops: [restriction("alice", "vote", false)] }]);
    expect(votes(shim)).toEqual(["bob>w1"]);
    await apply(db, 14, [{ ops: [vote("alice", "w3")] }]);
    await apply(db, 15, [{ vops: [restriction("alice", "transfer", false)] }]);
    expect(votes(shim)).toEqual(["alice>w3", "bob>w1"]);
  });

  it("the start, the end and a new vote in one range keep the chain's order", async () => {
    const { shim, db } = freshDb();
    const range = [
      { ops: [vote("alice", "w1"), vote("bob", "w1")] },
      { vops: [restriction("alice", "vote", true), restriction("bob", "vote", true)] },
      { vops: [restriction("alice", "vote", false)] },
      { ops: [vote("alice", "w2")] },
    ];
    for (const replay of [false, false, true]) {
      await apply(db, 10, range, replay);
      expect(votes(shim)).toEqual(["alice>w2"]);
    }
    expect(rows(shim, `SELECT subject, detail FROM invariant_events ORDER BY block, pos`)).toHaveLength(3);
  });

  it("raises no alert, and hundreds of names at once neither delay another alert nor flood the database", async () => {
    const { shim, db } = freshDb();
    const names = Array.from({ length: 800 }, (_, i) => `acc${i}`);
    const [voting, proxied] = [names.slice(0, 400), names.slice(400)];
    for (let i = 0; i < 400; i += 200) {
      await apply(db, 10 + i / 200, [{ ops: [...voting.slice(i, i + 200).map((a) => vote(a, "w1")), ...proxied.slice(i, i + 200).map((a) => proxy(a, "boss"))] }]);
    }
    await apply(db, 15, [{ ops: [vote("boss", "w1"), proxy("free", "boss")] }]);
    expect(votes(shim)).toHaveLength(401);
    expect(proxies(shim)).toHaveLength(401);
    const { parsed, stmts } = await apply(db, 20, [{
      vops: [
        ...voting.flatMap((a) => [restriction(a, "transfer", true), restriction(a, "vote", true)]),
        ...proxied.flatMap((a) => [restriction(a, "transfer", true), cleared(a, "boss"), restriction(a, "vote", true)]),
        { type: "not_yet_known", value: {} },
      ],
    }]);
    expect(votes(shim)).toEqual(["boss>w1"]);
    expect(proxies(shim)).toEqual(["free>boss"]);
    expect(parsed.stats.unknown).toEqual({ not_yet_known: 1 });
    expect(stmts.length).toBeLessThan(200);
    expect(Math.max(...stmts.map((s) => s.params.length))).toBeLessThanOrEqual(100);
    const events = await processInvariants(db);
    expect(events.map((e) => [e.key, e.severity])).toEqual([["invariant|unknown_op|not_yet_known", "red"]]);
    expect(rows(shim, `SELECT COUNT(*) FROM invariant_events WHERE kind = 'account_restriction' AND severity = 'info'`)).toEqual(["1600"]);
  });
});

describe("PXS returned from a conversion", () => {
  const nai = (amount: string, id: string) => ({ amount, precision: 3, nai: id });
  const pxs = (amount: string) => nai(amount, "@@000000013");
  const pixa = (amount: string) => nai(amount, "@@000000021");

  it("is recorded for the owner, whole or in part, and does not count as converted", async () => {
    const { shim, db } = freshDb();
    const { parsed } = await apply(db, 10, [{
      vops: [
        { type: "fill_convert_request", value: { owner: "alice", requestid: 1, amount_in: pxs("700"), amount_out: pixa("900000") } },
        { type: "convert_request_returned", value: { owner: "alice", requestid: 1, amount: pxs("300") } },
        { type: "convert_request_returned", value: { owner: "bob", requestid: 7, amount: pxs("5000") } },
      ],
    }]);
    expect(parsed.stats.unknown).toEqual({});
    expect(red(shim)).toEqual([]);
    expect(rows(shim, `SELECT op, account, amount_in, amount_out, asset_out, json_extract(detail, '$.requestid') FROM market_events ORDER BY pos`)).toEqual([
      "fill_convert_request>alice>700>900000>PIXA>1",
      "convert_request_returned>alice>>300>PXS>1",
      "convert_request_returned>bob>>5000>PXS>7",
    ]);
    const burned = METRIC_BY_ID.get("burns")!;
    const day = Math.floor(T0 / 86400) * 86400;
    const r = shim.sqlite.prepare(burned.sql!).all(day, day + 86400) as { dim: string; value: number }[];
    expect(r.find((x) => x.dim === "pxs_converted")?.value).toBe(0.7);
  });
});
