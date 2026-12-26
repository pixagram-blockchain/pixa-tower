// Every 5 minutes: read chain state that is not in blocks (supply, feed, witnesses, balances, proposals),
// store snapshot rows and write gauge metrics. Returns the overview the API serves from KV.

import { amountOf, parseAmount, parsePrice, pick, pixaPerPxs } from "./assets";
import { PORTAL_RE, type TowerConfig } from "./config";
import { captureCost, isNullKey, sharedKeys, type WitnessInfo } from "./governance";
import { median } from "./formulas";
import { balanceLevelStmts, balancesChanged, type BalanceRow } from "./history";
import { gaugeStmts } from "./rollup";
import type { ChainClient } from "./rpc";
import { all, compact, first, type Stmt } from "./sql";
import { bucketStart, chainTime, DAY, HOUR } from "./time";

type Obj = Record<string, any>;

export interface SnapshotOptions {
  refreshBalances: boolean; // full account refresh this run
  now?: number;
}

export interface Overview {
  as_of_block: number;
  as_of_time: string;
  generated_at: string;
  head_block: number;
  lib: number;
  ingest_lag_blocks: number;
  kpis: Record<string, number | null>;
  supply: Record<string, number | null>;
  governance: Record<string, unknown>;
  open_alerts: number;
}

const toPixa = (raw: unknown) => amountOf(raw, "PIXA");
const toPxs = (raw: unknown) => amountOf(raw, "PXS");
const toVests = (raw: unknown) => amountOf(raw, "VESTS");

// Snapshot writes touch distinct rows, so their single-row upserts can be merged (fewer D1 statements).
const SNAPSHOT_TABLES = ["accounts", "balances", "posting_grants", "witness_snapshots", "metric_rollup", "proposals", "communities", "chain_snapshots"];

const BALANCE_COLS = `pixa, pxs, savings_pixa, savings_pxs, vests, delegated_out, received, withdraw_rate, to_withdraw, withdrawn,
  next_withdrawal_ts, reward_pixa, reward_pxs, reward_vests, hist_hour`;
/** Columns of a balances row that are not balance levels. A row is written again only when one of them or a level changed. */
const OTHER_COLS = ["proxy", "witnesses_voted_for", "recovery_account", "last_post_ts", "last_vote_ts", "proxied_vests"] as const;

/**
 * Accounts per chain request. An account comes with its profile, and on Pixa a profile carries a pixel-art
 * avatar: 1,000 accounts are over 10 MB and take longer than the default call timeout.
 */
const ACCOUNT_PAGE = 200;
const ACCOUNT_TIMEOUT_MS = 30_000;

/** rollup_state job: time of the last refresh of every account (balances.updated_ts is the time a row last changed). */
export const BALANCES_REFRESHED = "balances_refreshed";

/** Sum of proxied_vsf_votes: stake that other accounts proxy to this one, at every proxy level. */
function proxiedVests(a: Obj): number {
  const list = Array.isArray(a.proxied_vsf_votes) ? a.proxied_vsf_votes : [];
  return list.reduce((t: number, x: unknown) => t + (Number(x) || 0), 0);
}

async function batch(db: D1Database, all: Stmt[], size = 400) {
  const stmts = compact(all, 99, SNAPSHOT_TABLES);
  for (let i = 0; i < stmts.length; i += size) {
    await db.batch(stmts.slice(i, i + size).map((s) => db.prepare(s.sql).bind(...s.params)));
  }
}

/** The same value once stored and read back: undefined and non-finite numbers are stored as NULL. */
const stored = (v: unknown) => (v === undefined || (typeof v === "number" && !Number.isFinite(v)) ? null : v);
const same = (a: unknown, b: unknown) => stored(a) === stored(b);

/**
 * Refresh balances, recovery and posting grants: every account (in pages), or only `names`.
 * Accounts whose balances changed get their new levels recorded in the current hour of account_history.
 * Every account is read from the chain, but only what differs from the stored rows is written: on a quiet
 * chain most accounts do not change between two refreshes, and D1 bills every row written.
 */
export async function refreshAccounts(db: D1Database, client: ChainClient, cfg: TowerConfig, now: number, names?: string[]): Promise<number> {
  let start = "";
  let total = 0;
  const hour = bucketStart(now, "hour");
  for (let guard = 0; guard < 10_000; guard++) {
    let page: Obj[];
    let more: boolean;
    if (names) {
      const chunk = names.slice(guard * ACCOUNT_PAGE, guard * ACCOUNT_PAGE + ACCOUNT_PAGE);
      if (chunk.length === 0) break;
      const r = await client.call<{ accounts: Obj[] }>("database_api.find_accounts", { accounts: chunk }, { timeoutMs: ACCOUNT_TIMEOUT_MS });
      page = r.accounts ?? [];
      more = names.length > (guard + 1) * ACCOUNT_PAGE;
    } else {
      const r = await client.call<{ accounts: Obj[] }>("database_api.list_accounts", { start, limit: ACCOUNT_PAGE, order: "by_name" }, { timeoutMs: ACCOUNT_TIMEOUT_MS });
      page = (r.accounts ?? []).filter((a) => a.name !== start || start === "");
      more = (r.accounts ?? []).length >= ACCOUNT_PAGE;
      if (page.length) start = r.accounts[r.accounts.length - 1].name;
    }
    if (page.length === 0) break;
    // What is stored for these accounts: balances, the account row and posting grants.
    type StoredBalance = BalanceRow & { hist_hour: number | null } & Record<(typeof OTHER_COLS)[number], unknown>;
    type StoredAccount = { name: string; created_ts: number | null; recovery_account: string | null; is_system: number; is_portal: number };
    const prev = new Map<string, StoredBalance>();
    const known = new Map<string, StoredAccount>();
    const grants = new Map<string, Set<string>>();
    for (let i = 0; i < page.length; i += 90) {
      const list = page.slice(i, i + 90).map((a) => a.name as string);
      const marks = list.map(() => "?").join(",");
      const [b, a, g] = await db.batch([
        db.prepare(`SELECT account, ${BALANCE_COLS}, ${OTHER_COLS.join(", ")} FROM balances WHERE account IN (${marks})`).bind(...list),
        db.prepare(`SELECT name, created_ts, recovery_account, is_system, is_portal FROM accounts WHERE name IN (${marks})`).bind(...list),
        db.prepare(`SELECT account, grantee FROM posting_grants WHERE account IN (${marks})`).bind(...list),
      ]);
      for (const r of (b.results ?? []) as (StoredBalance & { account: string })[]) prev.set(r.account, r);
      for (const r of (a.results ?? []) as StoredAccount[]) known.set(r.name, r);
      for (const r of (g.results ?? []) as { account: string; grantee: string }[]) grants.set(r.account, (grants.get(r.account) ?? new Set()).add(r.grantee));
    }
    const changes: { account: string; prev: BalanceRow | undefined; next: BalanceRow }[] = [];
    const stmts: Stmt[] = [];
    for (const a of page) {
      const name: string = a.name;
      const created = a.created ? chainTime(a.created) : null;
      const account = {
        created_ts: created && created > 0 ? created : null, recovery_account: a.recovery_account ?? null,
        is_system: cfg.systemAccounts.has(name) ? 1 : 0, is_portal: PORTAL_RE.test(name) ? 1 : 0,
      };
      const row = known.get(name);
      // The creation time is only ever filled in, never replaced (the scanner's is the block's).
      if (!row || (row.created_ts === null && account.created_ts !== null) || !same(row.recovery_account, account.recovery_account)
        || row.is_system !== account.is_system || row.is_portal !== account.is_portal) {
        stmts.push({
          sql: `INSERT INTO accounts (name, created_ts, recovery_account, is_system, is_portal) VALUES (?,?,?,?,?)
                ON CONFLICT(name) DO UPDATE SET created_ts = COALESCE(accounts.created_ts, excluded.created_ts),
                  recovery_account = excluded.recovery_account, is_system = excluded.is_system, is_portal = excluded.is_portal`,
          params: [name, account.created_ts, account.recovery_account, account.is_system, account.is_portal],
        });
      }
      const nextTs = a.next_vesting_withdrawal ? chainTime(a.next_vesting_withdrawal) : null;
      const bal: BalanceRow = {
        pixa: toPixa(a.balance), pxs: toPxs(pick(a, ["pxs_balance", "hbd_balance"])), savings_pixa: toPixa(a.savings_balance),
        savings_pxs: toPxs(pick(a, ["savings_pxs_balance", "savings_hbd_balance"])), vests: toVests(a.vesting_shares),
        delegated_out: toVests(a.delegated_vesting_shares), received: toVests(a.received_vesting_shares),
        withdraw_rate: toVests(a.vesting_withdraw_rate), next_withdrawal_ts: nextTs && nextTs > 0 ? nextTs : null,
        to_withdraw: Number(a.to_withdraw ?? 0), withdrawn: Number(a.withdrawn ?? 0),
        reward_pixa: toPixa(pick(a, ["reward_pixa_balance", "reward_hive_balance"])), reward_pxs: toPxs(pick(a, ["reward_pxs_balance", "reward_hbd_balance"])),
        reward_vests: toVests(a.reward_vesting_balance),
      };
      const other: Record<(typeof OTHER_COLS)[number], unknown> = {
        proxy: a.proxy || null, witnesses_voted_for: Number(a.witnesses_voted_for ?? 0), recovery_account: a.recovery_account ?? null,
        last_post_ts: a.last_post ? chainTime(a.last_post) : null, last_vote_ts: a.last_vote_time ? chainTime(a.last_vote_time) : null,
        proxied_vests: proxiedVests(a),
      };
      const before = prev.get(name);
      const record = !before || before.hist_hour === null || balancesChanged(before, bal);
      if (record) changes.push({ account: name, prev: before, next: bal });
      const histHour = record ? hour : before?.hist_hour ?? null;
      const unchanged = !!before && before.hist_hour === histHour
        && (Object.keys(bal) as (keyof BalanceRow)[]).every((k) => same(before[k], bal[k])) && OTHER_COLS.every((k) => same(before[k], other[k]));
      if (!unchanged) {
        stmts.push({
          sql: `INSERT INTO balances (account, pixa, pxs, savings_pixa, savings_pxs, vests, delegated_out, received, withdraw_rate,
                  next_withdrawal_ts, to_withdraw, withdrawn, reward_pixa, reward_pxs, reward_vests, proxy, witnesses_voted_for,
                  recovery_account, last_post_ts, last_vote_ts, updated_ts, proxied_vests, hist_hour)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(account) DO UPDATE SET pixa=excluded.pixa, pxs=excluded.pxs, savings_pixa=excluded.savings_pixa,
                  savings_pxs=excluded.savings_pxs, vests=excluded.vests, delegated_out=excluded.delegated_out, received=excluded.received,
                  withdraw_rate=excluded.withdraw_rate, next_withdrawal_ts=excluded.next_withdrawal_ts, to_withdraw=excluded.to_withdraw,
                  withdrawn=excluded.withdrawn, reward_pixa=excluded.reward_pixa, reward_pxs=excluded.reward_pxs,
                  reward_vests=excluded.reward_vests, proxy=excluded.proxy, witnesses_voted_for=excluded.witnesses_voted_for,
                  recovery_account=excluded.recovery_account, last_post_ts=excluded.last_post_ts, last_vote_ts=excluded.last_vote_ts,
                  updated_ts=excluded.updated_ts, proxied_vests=excluded.proxied_vests, hist_hour=excluded.hist_hour`,
          params: [
            name, bal.pixa, bal.pxs, bal.savings_pixa, bal.savings_pxs, bal.vests, bal.delegated_out, bal.received, bal.withdraw_rate,
            bal.next_withdrawal_ts, bal.to_withdraw, bal.withdrawn, bal.reward_pixa, bal.reward_pxs, bal.reward_vests,
            other.proxy, other.witnesses_voted_for, other.recovery_account, other.last_post_ts, other.last_vote_ts, now,
            other.proxied_vests, histHour,
          ],
        });
      }
      // Posting grants: add the new ones, remove those the account withdrew.
      const had = grants.get(name) ?? new Set<string>();
      const has = new Set<string>(((a.posting?.account_auths ?? []) as [string, number][]).map(([grantee]) => grantee));
      for (const grantee of had) {
        if (!has.has(grantee)) stmts.push({ sql: `DELETE FROM posting_grants WHERE account = ? AND grantee = ?`, params: [name, grantee] });
      }
      for (const grantee of has) {
        if (!had.has(grantee)) stmts.push({ sql: `INSERT OR IGNORE INTO posting_grants (account, grantee, updated_ts) VALUES (?,?,?)`, params: [name, grantee, now] });
      }
    }
    stmts.push(...(await balanceLevelStmts(db, hour, changes)));
    await batch(db, stmts);
    total += page.length;
    if (!more) break;
  }
  if (!names) {
    await db
      .prepare(`INSERT INTO rollup_state (job, last_bucket, updated_at) VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET last_bucket = excluded.last_bucket, updated_at = excluded.updated_at`)
      .bind(BALANCES_REFRESHED, now, now)
      .run();
  }
  return total;
}

/**
 * Accounts whose balances may have moved in (since, until] (chain time): refreshed between full refreshes.
 * Besides the accounts that signed an operation: both sides of transfers, rewards and interest, power-downs and
 * returned delegations, conversions and both sides of market fills, and accounts created since.
 * Two statements, because D1 allows five terms in a compound SELECT.
 */
async function touchedAccounts(db: D1Database, since: number, until: number, limit = 5000): Promise<string[]> {
  const res = await db.batch([
    db.prepare(
      `SELECT account AS a FROM op_log INDEXED BY op_log_ts WHERE ts > ?1 AND ts <= ?2
       UNION SELECT receiver FROM transfers WHERE ts > ?1 AND ts <= ?2
       UNION SELECT sender FROM transfers WHERE ts > ?1 AND ts <= ?2
       UNION SELECT account FROM rewards WHERE ts > ?1 AND ts <= ?2
       UNION SELECT account FROM ledger_events WHERE ts > ?1 AND ts <= ?2
       LIMIT ${limit}`,
    ).bind(since, until),
    db.prepare(
      `SELECT account AS a FROM stake_events WHERE ts > ?1 AND ts <= ?2
       UNION SELECT counterparty FROM stake_events WHERE ts > ?1 AND ts <= ?2 AND counterparty IS NOT NULL
       UNION SELECT account FROM market_events WHERE ts > ?1 AND ts <= ?2
       UNION SELECT json_extract(detail, '$.counterparty') FROM market_events WHERE ts > ?1 AND ts <= ?2 AND op = 'fill_order' AND json_valid(detail)
       UNION SELECT name FROM accounts WHERE created_ts > ?1 AND created_ts <= ?2
       LIMIT ${limit}`,
    ).bind(since, until),
  ]);
  const names = new Set<string>();
  for (const r of res) {
    for (const row of (r.results ?? []) as { a: unknown }[]) if (typeof row.a === "string" && row.a.length > 0) names.add(row.a);
  }
  return [...names].slice(0, limit);
}

async function listWitnesses(client: ChainClient): Promise<Obj[]> {
  const out: Obj[] = [];
  let start = "";
  for (let guard = 0; guard < 100; guard++) {
    const r = await client.call<{ witnesses: Obj[] }>("database_api.list_witnesses", { start, limit: 1000, order: "by_name" });
    const page = (r.witnesses ?? []).filter((w) => w.owner !== start || start === "");
    out.push(...page);
    if ((r.witnesses ?? []).length < 1000) break;
    start = r.witnesses[r.witnesses.length - 1].owner;
  }
  return out;
}

async function listProposals(client: ChainClient): Promise<Obj[]> {
  const r = await client.call<{ proposals: Obj[] }>("database_api.list_proposals", {
    start: [], limit: 1000, order: "by_creator", order_direction: "ascending", status: "all",
  });
  return r.proposals ?? [];
}

/** A witness's PXS interest-rate vote in basis points, or null when its props do not carry one. */
function witnessRate(w: Obj): number | null {
  const v = pick(w.props ?? {}, ["pxs_interest_rate", "hbd_interest_rate", "sbd_interest_rate"]);
  return v === undefined || v === null ? null : Number(v);
}

export async function snapshot(db: D1Database, client: ChainClient, cfg: TowerConfig, opts: SnapshotOptions): Promise<Overview> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const [dgp, median_price, fund, schedule, witnesses, proposals, accountCount, dpf, ticker] = await Promise.all([
    client.getDynamicGlobalProperties() as Promise<Obj>,
    client.call<Obj>("condenser_api.get_current_median_history_price", []),
    client.call<Obj>("condenser_api.get_reward_fund", ["post"]),
    client.call<Obj>("database_api.get_witness_schedule", {}),
    listWitnesses(client),
    listProposals(client).catch(() => [] as Obj[]),
    client.call<number>("condenser_api.get_account_count", []),
    client.call<{ accounts: Obj[] }>("database_api.find_accounts", { accounts: [cfg.dpfAccount] }).then((r) => r.accounts?.[0] ?? null),
    client.call<Obj>("condenser_api.get_ticker", []).catch(() => null),
  ]);

  const cursor = await first<{ block: number; block_ts: number }>(db, `SELECT block, block_ts FROM cursor WHERE name = 'scanner'`);
  if (opts.refreshBalances) await refreshAccounts(db, client, cfg, now);
  else if (cursor?.block_ts) {
    // Between full refreshes, refresh the accounts that operations touched in the last 10 minutes.
    const touched = await touchedAccounts(db, cursor.block_ts - 600, cursor.block_ts);
    if (touched.length) await refreshAccounts(db, client, cfg, now, touched);
  }
  const lib = Number(dgp.last_irreversible_block_num);
  const head = Number(dgp.head_block_number);
  const ingested = cursor?.block ?? 0;
  const ingestedTs = cursor?.block_ts ?? now;

  // ---- supply
  const currentSupply = toPixa(dgp.current_supply);
  const virtualSupply = toPixa(dgp.virtual_supply);
  const pxsSupply = toPxs(pick(dgp, ["current_pxs_supply", "current_hbd_supply"]));
  const vestingFund = toPixa(pick(dgp, ["total_vesting_fund_pixa", "total_vesting_fund_hive"]));
  const vestingShares = toVests(dgp.total_vesting_shares);
  const pendingVestingPixa = toPixa(pick(dgp, ["pending_rewarded_vesting_pixa", "pending_rewarded_vesting_hive"]));
  const rewardPool = toPixa(fund.reward_balance);
  const price = parsePrice(median_price);
  const feed = price ? pixaPerPxs(price) : NaN;
  const vestsRatio = vestingShares ? (vestingFund / 1e3) / (vestingShares / 1e6) : 1;
  const debtRatio = virtualSupply ? ((pxsSupply / 1e3) * feed) / (virtualSupply / 1e3) : null;
  const dpfPxs = dpf ? toPxs(pick(dpf, ["pxs_balance", "hbd_balance"])) + toPxs(pick(dpf, ["savings_pxs_balance", "savings_hbd_balance"])) : 0;
  // The ticker quotes PXS per PIXA; the Tower uses PIXA per PXS. Zero means no trade or no order.
  const inv = (x: unknown) => (Number(x) > 0 ? 1 / Number(x) : null);
  const marketLast = inv(ticker?.latest);
  const marketBid = inv(ticker?.lowest_ask); // the lowest ask in PXS per PIXA is the best bid in PIXA per PXS
  const marketAsk = inv(ticker?.highest_bid);
  const interestRate = Number(pick(dgp, ["pxs_interest_rate", "hbd_interest_rate"]) ?? schedule.median_props?.pxs_interest_rate ?? 0);
  const pctOf = (keys: string[]) => {
    const v = pick(dgp, keys);
    return v === undefined || v === null ? null : Number(v);
  };
  const dpfPixa = dpf ? toPixa(dpf.balance) + toPixa(dpf.savings_balance) : 0;

  const liquid = await first<{ pixa: number; pxs: number; n: number; rp: number; rx: number; rv: number; unclaimed: number }>(
    db,
    `SELECT COALESCE(SUM(pixa + savings_pixa), 0) AS pixa, COALESCE(SUM(pxs + savings_pxs), 0) AS pxs, COUNT(*) AS n,
            COALESCE(SUM(reward_pixa), 0) AS rp, COALESCE(SUM(reward_pxs), 0) AS rx, COALESCE(SUM(reward_vests), 0) AS rv,
            SUM(CASE WHEN reward_pixa > 0 OR reward_pxs > 0 OR reward_vests > 0 THEN 1 ELSE 0 END) AS unclaimed
     FROM balances WHERE account <> ?`,
    cfg.dpfAccount,
  );
  const liquidPixa = liquid && liquid.n ? liquid.pixa : null;
  const liquidPxs = liquid && liquid.n ? liquid.pxs : null;
  const supplyMethod = currentSupply - vestingFund - rewardPool - pendingVestingPixa;

  // ---- witnesses
  const maxVoted = Number(schedule.max_voted_witnesses ?? 20);
  const maxRunner = Number(schedule.max_runner_witnesses ?? 1);
  const hfRequired = Number(schedule.hardfork_required_witnesses ?? 17);
  const majorityVersion = String(schedule.majority_version ?? "");
  const infos: WitnessInfo[] = witnesses.map((w) => ({
    owner: w.owner, votes: Number(w.votes), signing_key: w.signing_key, running_version: w.running_version,
    hardfork_version_vote: w.hardfork_version_vote, last_confirmed_block_num: Number(w.last_confirmed_block_num ?? 0),
    last_pxs_exchange_update: chainTime(pick<string>(w, ["last_pxs_exchange_update", "last_hbd_exchange_update"]) ?? "1970-01-01T00:00:00"),
  }));
  const capture = captureCost({ witnesses: infos, maxVoted, maxRunner, hfRequired, vestsToPixa: vestsRatio });
  const electedSet = new Set(capture.elected);
  const ranked = infos.filter((w) => !isNullKey(w.signing_key)).sort((a, b) => b.votes - a.votes);
  const rankOf = new Map(ranked.map((w, i) => [w.owner, i + 1]));
  const feeds = witnesses
    .filter((w) => electedSet.has(w.owner))
    .map((w) => ({ owner: w.owner, price: parsePrice(pick(w, ["pxs_exchange_rate", "hbd_exchange_rate"])) }))
    .filter((x) => x.price)
    .map((x) => ({ owner: x.owner, value: pixaPerPxs(x.price!) }))
    .filter((x) => Number.isFinite(x.value) && x.value > 0);
  const feedMedian = median(feeds.map((f) => f.value));
  const feedSpread = feedMedian && feeds.length > 1 ? (Math.max(...feeds.map((f) => f.value)) - Math.min(...feeds.map((f) => f.value))) / feedMedian : feeds.length ? 0 : null;

  // Non-system user stake, for the "share of stake" view of capture cost and participation.
  const userStake = await first<{ vests: number; voting: number }>(
    db,
    `SELECT COALESCE(SUM(b.vests), 0) AS vests,
            COALESCE(SUM(CASE WHEN b.witnesses_voted_for > 0 OR b.proxy IS NOT NULL THEN b.vests ELSE 0 END), 0) AS voting
     FROM balances b JOIN accounts a ON a.name = b.account WHERE a.is_system = 0 AND a.is_portal = 0`,
  );
  const proxyTop = await first<{ proxy: string; vests: number }>(
    db,
    `SELECT b.proxy, SUM(b.vests) AS vests FROM balances b JOIN accounts a ON a.name = b.account
     WHERE a.is_system = 0 AND a.is_portal = 0 AND b.proxy IS NOT NULL GROUP BY b.proxy ORDER BY vests DESC LIMIT 1`,
  );

  // ---- DPF
  // Payments to the fund itself (the return proposal) flow back in: only payments to others draw it down.
  const dpfPaid24h = await first<{ v: number }>(
    db, `SELECT COALESCE(SUM(pxs), 0) AS v FROM rewards WHERE type = 'dpf' AND account <> ? AND ts >= ?`, cfg.dpfAccount, ingestedTs - DAY,
  );
  const active = proposals.filter((p) => p.status === "active");
  const returnProposal = proposals.find((p) => Number(p.id ?? p.proposal_id) === 2);
  const returnVotes = returnProposal ? Number(returnProposal.total_votes) : 0;

  // ---- content totals and live
  // op_log is read through its time index, between two bounds: with a lower bound alone SQLite prefers to walk
  // the whole table in account order for COUNT(DISTINCT account), every operation ever logged, on every snapshot.
  const totals = await first<Record<string, number>>(
    db,
    `SELECT
       (SELECT COUNT(*) FROM posts WHERE kind = 'artwork' AND deleted = 0) AS artworks,
       (SELECT COUNT(*) FROM posts WHERE kind = 'artwork' AND deleted <> 0) AS artworks_deleted,
       (SELECT COUNT(*) FROM posts WHERE kind = 'blog' AND deleted = 0) AS blogs,
       (SELECT COUNT(*) FROM posts WHERE kind = 'reply' AND deleted <> 2) AS replies,
       (SELECT COUNT(*) FROM accounts WHERE is_portal = 1) AS portals,
       (SELECT COUNT(*) FROM accounts WHERE is_system = 0 AND is_portal = 0 AND created_ts IS NOT NULL) AS users,
       (SELECT COUNT(*) FROM accounts WHERE is_system = 1) AS system,
       (SELECT COALESCE(SUM(pending_payout_pxs), 0) FROM posts WHERE paid = 0) AS pending,
       (SELECT COUNT(DISTINCT account) FROM op_log INDEXED BY op_log_ts WHERE ts > ?1 - 900 AND ts <= ?1
          AND type NOT IN ('feed_publish','witness_set_properties','witness_update')) AS live,
       (SELECT COALESCE(SUM(CASE WHEN next_withdrawal_ts <= ?2 + 604800 THEN withdraw_rate ELSE 0 END), 0) FROM balances WHERE withdraw_rate > 0) AS pd7,
       (SELECT COALESCE(SUM(MIN(withdraw_rate * (1 + MAX(0, (?2 + 2592000 - next_withdrawal_ts) / 604800)), MAX(0, to_withdraw - withdrawn))), 0)
          FROM balances WHERE withdraw_rate > 0 AND next_withdrawal_ts <= ?2 + 2592000) AS pd30`,
    ingestedTs, now,
  );
  const t = totals ?? {};

  // ---- write snapshot rows
  const stmts: Stmt[] = [];
  stmts.push({
    sql: `INSERT OR REPLACE INTO chain_snapshots (ts, block, head_block, lib, current_supply, virtual_supply, pxs_supply, dpf_pxs, dpf_pixa,
            vesting_fund_pixa, vesting_shares, reward_fund_pixa, recent_claims, pending_rewarded_vesting_pixa, feed_base, feed_quote,
            pxs_print_rate, pxs_stop_percent, creation_fee, max_block_size, liquid_pixa, liquid_pxs, liquid_pixa_supply_method,
            account_count, witness_count, scheduled_witnesses, max_voted_witnesses, hf_required_witnesses, majority_version,
            pxs_interest_rate, content_reward_percent, vesting_reward_percent, proposal_fund_percent, market_bid, market_ask, market_last)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    params: [
      now, ingested, head, lib, currentSupply, virtualSupply, pxsSupply, dpfPxs, dpfPixa, vestingFund, vestingShares, rewardPool,
      String(fund.recent_claims ?? ""), pendingVestingPixa, price?.base.amount ?? null, price?.quote.amount ?? null,
      Number(pick(dgp, ["pxs_print_rate", "hbd_print_rate"]) ?? 0), Number(pick(dgp, ["pxs_stop_percent", "hbd_stop_percent"]) ?? 2000),
      toPixa(schedule.median_props?.account_creation_fee), Number(dgp.maximum_block_size ?? 0), liquidPixa, liquidPxs, supplyMethod,
      accountCount, ranked.length, Number(schedule.num_scheduled_witnesses ?? 0), maxVoted, hfRequired, majorityVersion,
      interestRate, pctOf(["content_reward_percent"]), pctOf(["vesting_reward_percent"]), pctOf(["proposal_fund_percent", "sps_fund_percent", "dpf_fund_percent"]),
      marketBid, marketAsk, marketLast,
    ],
  });
  for (const w of witnesses) {
    const p = parsePrice(pick(w, ["pxs_exchange_rate", "hbd_exchange_rate"]));
    const elected = electedSet.has(w.owner);
    stmts.push({
      sql: `INSERT OR REPLACE INTO witness_snapshots (ts, witness, rank, votes, total_missed, last_confirmed_block, last_feed_ts, feed_base,
              feed_quote, running_version, hf_version_vote, signing_key, url, creation_fee, max_block_size, interest_rate)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      params: [
        now, w.owner, elected ? rankOf.get(w.owner) ?? null : null, String(w.votes), Number(w.total_missed ?? 0),
        Number(w.last_confirmed_block_num ?? 0),
        chainTime(pick<string>(w, ["last_pxs_exchange_update", "last_hbd_exchange_update"]) ?? "1970-01-01T00:00:00"),
        p?.base.amount ?? null, p?.quote.amount ?? null, w.running_version ?? null, w.hardfork_version_vote ?? null,
        w.signing_key ?? null, String(w.url ?? "").slice(0, 256), toPixa(w.props?.account_creation_fee), Number(w.props?.maximum_block_size ?? 0),
        witnessRate(w),
      ],
    });
  }
  for (const p of proposals) {
    stmts.push({
      sql: `INSERT INTO proposals (id, creator, receiver, daily_pay, start_ts, end_ts, subject, permlink, total_votes, status, updated_ts)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET receiver=excluded.receiver, daily_pay=excluded.daily_pay, start_ts=excluded.start_ts,
              end_ts=excluded.end_ts, subject=excluded.subject, total_votes=excluded.total_votes, status=excluded.status, updated_ts=excluded.updated_ts
            WHERE proposals.receiver IS NOT excluded.receiver OR proposals.daily_pay IS NOT excluded.daily_pay OR proposals.start_ts IS NOT excluded.start_ts
              OR proposals.end_ts IS NOT excluded.end_ts OR proposals.subject IS NOT excluded.subject OR proposals.total_votes IS NOT excluded.total_votes
              OR proposals.status IS NOT excluded.status`,
      params: [
        Number(p.id ?? p.proposal_id), p.creator, p.receiver, toPxs(p.daily_pay), chainTime(p.start_date), chainTime(p.end_date),
        String(p.subject ?? "").slice(0, 300), p.permlink, String(p.total_votes ?? "0"), p.status ?? null, now,
      ],
    });
  }

  // ---- gauges
  const g = (metric: string, rows: { dim?: string; value: number | null; extra?: unknown }[]) => stmts.push(...gaugeStmts(metric, now, rows));
  const units = (x: number | null, d = 1e3) => (x === null ? null : x / d);
  g("live_now", [{ value: t.live ?? 0 }]);
  g("total_accounts", [
    { value: accountCount },
    { dim: "users", value: t.users ?? null },
    { dim: "portals", value: t.portals ?? null },
    { dim: "system", value: t.system ?? null },
  ]);
  g("total_artworks", [{ value: t.artworks ?? 0 }, { dim: "deleted", value: t.artworks_deleted ?? 0 }]);
  g("total_blog_posts", [{ value: t.blogs ?? 0 }]);
  g("total_replies", [{ value: t.replies ?? 0 }]);
  g("total_communities", [{ value: t.portals ?? 0 }]);
  g("deletion_rate", [{ value: (t.artworks ?? 0) + (t.artworks_deleted ?? 0) ? (t.artworks_deleted ?? 0) / ((t.artworks ?? 0) + (t.artworks_deleted ?? 0)) : null }]);
  g("current_supply", [{ value: units(currentSupply) }]);
  g("virtual_supply", [{ value: units(virtualSupply) }]);
  g("pxs_supply", [{ value: units(pxsSupply) }]);
  g("dpf_balance", [{ value: units(dpfPxs), extra: { pixa: units(dpfPixa) } }]);
  g("liquid_pixa", [{ value: units(liquidPixa) }]);
  g("liquid_pxs", [{ value: units(liquidPxs) }]);
  const liquidTotal = liquidPixa !== null && liquidPxs !== null && Number.isFinite(feed) ? liquidPixa / 1e3 + (liquidPxs / 1e3) * feed : null;
  g("liquid_total", [{ value: liquidTotal, extra: { pixa: units(liquidPixa), pxs: units(liquidPxs), pixa_per_pxs: feed } }]);
  g("liquid_supply_gap", [{
    value: liquidPixa !== null && currentSupply ? (supplyMethod - liquidPixa - (liquid?.rp ?? 0) - dpfPixa) / currentSupply : null,
    extra: { supply_method: units(supplyMethod), balances_method: units(liquidPixa), reward_balances: units(liquid?.rp ?? 0), dpf_pixa: units(dpfPixa) },
  }]);
  g("staked_pixa", [{ value: units(vestingFund) }]);
  g("vests_ratio", [{ value: vestsRatio }]);
  g("reward_pool", [{ value: units(rewardPool) }]);
  g("feed_price", [{ value: Number.isFinite(feed) ? feed : null }]);
  g("feed_spread", [{ value: feedSpread, extra: { witnesses: feeds.length } }]);
  g("pxs_debt_ratio", [{ value: debtRatio, extra: { stop: Number(pick(dgp, ["pxs_stop_percent", "hbd_stop_percent"]) ?? 2000) / 10000, haircut: 0.3 } }]);
  g("account_creation_fee", [{ value: units(toPixa(schedule.median_props?.account_creation_fee)) }]);
  g("pending_payout", [{ value: units(t.pending ?? 0) }]);
  g("unclaimed_rewards", [{ value: liquid?.unclaimed ?? 0, extra: { pixa: units(liquid?.rp ?? 0), pxs: units(liquid?.rx ?? 0), vests: units(liquid?.rv ?? 0, 1e6) } }]);
  g("powerdown_queue", [
    { dim: "7d", value: ((t.pd7 ?? 0) / 1e6) * vestsRatio },
    { dim: "30d", value: ((t.pd30 ?? 0) / 1e6) * vestsRatio },
  ]);
  g("ingest_lag", [{ value: Math.max(0, lib - ingested) }]);
  g("head_block", [{ value: head }]);

  const userVests = userStake?.vests ?? 0;
  g("witness_count", [{ value: ranked.length, extra: { elected: capture.elected.length, scheduled: Number(schedule.num_scheduled_witnesses ?? 0), max_voted: maxVoted } }]);
  g("free_witness_seats", [{ value: capture.freeSeats }]);
  g("witness_bench", [{ value: capture.bench }]);
  g("capture_cost", capture.targets.map((x) => ({
    dim: x.goal,
    value: Number.isFinite(x.costPxp) ? x.costPxp : null,
    extra: { seats: x.seats, free_seats: x.freeSeats, displace: x.displace, weakest_displaced: x.weakestDisplaced,
      share_of_user_stake: userVests && Number.isFinite(x.costVests) ? x.costVests / userVests : null },
  })));
  g("vote_margin", [{ value: capture.marginVests === null ? null : (capture.marginVests / 1e6) * vestsRatio }]);
  const electedInfos = infos.filter((w) => electedSet.has(w.owner));
  g("hf_readiness", [{
    value: electedInfos.length ? electedInfos.filter((w) => w.running_version === majorityVersion).length / electedInfos.length : null,
    extra: { majority_version: majorityVersion, required: hfRequired, elected: electedInfos.length },
  }]);
  const shared = sharedKeys(infos);
  g("shared_signing_keys", [{ value: shared.length, extra: shared }]);
  g("witness_feed_age", electedInfos.map((w) => ({ dim: w.owner, value: w.last_pxs_exchange_update ? (now - w.last_pxs_exchange_update) / HOUR : null })));
  g("witness_feed_deviation", feeds.map((f) => ({ dim: f.owner, value: feedMedian ? f.value / feedMedian - 1 : null })));
  g("witness_vote_participation", [{ value: userVests ? (userStake?.voting ?? 0) / userVests : null }]);
  g("proxy_top_share", [{ value: proxyTop && userStake?.voting ? proxyTop.vests / userStake.voting : 0, extra: { proxy: proxyTop?.proxy ?? null } }]);
  g("dpf_runway", [{ value: dpfPaid24h && dpfPaid24h.v > 0 ? dpfPxs / dpfPaid24h.v : null, extra: { paid_24h: units(dpfPaid24h?.v ?? 0) } }]);
  g("dpf_return_margin", active
    .filter((p) => Number(p.id ?? p.proposal_id) !== 2)
    .map((p) => ({ dim: String(p.id ?? p.proposal_id), value: returnVotes ? Number(p.total_votes) / returnVotes - 1 : null, extra: { subject: String(p.subject ?? "").slice(0, 120), receiver: p.receiver } })));

  // ---- finance and witness-report gauges
  const F = Number.isFinite(feed) ? feed : 0;
  const R = vestsRatio;
  const groups = await all<{ grp: string; pixa: number; pxs: number; spixa: number; spxs: number; vests: number; upixa: number; upxs: number; uvests: number; n: number }>(
    db,
    `SELECT grp, SUM(COALESCE(pixa,0)) AS pixa, SUM(COALESCE(pxs,0)) AS pxs, SUM(COALESCE(savings_pixa,0)) AS spixa, SUM(COALESCE(savings_pxs,0)) AS spxs,
            SUM(COALESCE(vests,0)) AS vests, SUM(COALESCE(reward_pixa,0)) AS upixa, SUM(COALESCE(reward_pxs,0)) AS upxs, SUM(COALESCE(reward_vests,0)) AS uvests, COUNT(*) AS n
     FROM (SELECT b.*, CASE WHEN b.account = ?1 THEN 'dpf' WHEN b.account IN (SELECT value FROM json_each(?2)) THEN 'exchange'
                            WHEN COALESCE(a.is_system, 0) = 1 THEN 'system' ELSE 'user' END AS grp
           FROM balances b LEFT JOIN accounts a ON a.name = b.account)
     GROUP BY grp`,
    cfg.dpfAccount, JSON.stringify([...cfg.exchangeAccounts]),
  );
  const grp = (k: string) => groups.find((x) => x.grp === k);
  const whole = (x: ReturnType<typeof grp>) =>
    x ? (x.pixa + x.spixa + x.upixa) / 1e3 + ((x.pxs + x.spxs + x.upxs) / 1e3) * F + ((x.vests + x.uvests) / 1e6) * R : 0;
  const user = grp("user");
  if (user && F) {
    const virtual = virtualSupply / 1e3;
    const parts: Record<string, number> = {
      liquid: user.pixa / 1e3 + (user.pxs / 1e3) * F,
      savings: user.spixa / 1e3 + (user.spxs / 1e3) * F,
      staked: (user.vests / 1e6) * R,
      unclaimed: user.upixa / 1e3 + (user.upxs / 1e3) * F + (user.uvests / 1e6) * R,
      dpf: whole(grp("dpf")),
      exchanges: whole(grp("exchange")),
      system: whole(grp("system")),
    };
    parts.other = virtual - Object.values(parts).reduce((t, x) => t + x, 0);
    g("supply_split", Object.entries(parts).map(([dim, value]) => ({ dim, value, extra: { share: virtual ? value / virtual : null } })));
  }
  g("pxs_supply", [{ value: units(pxsSupply) }, { dim: "outside_dpf", value: units(pxsSupply - dpfPxs) }]);
  const savings = await first<{ pxs: number; holders: number }>(
    db, `SELECT COALESCE(SUM(savings_pxs), 0) AS pxs, COALESCE(SUM(CASE WHEN savings_pxs > 0 THEN 1 ELSE 0 END), 0) AS holders FROM balances WHERE account <> ?`, cfg.dpfAccount,
  );
  g("pxs_savings", [{ value: units(savings?.pxs ?? 0) }, { dim: "holders", value: savings?.holders ?? 0 }]);
  const deleg = await first<{ vests: number; n: number }>(db, `SELECT COALESCE(SUM(vests), 0) AS vests, COUNT(*) AS n FROM delegations`);
  g("delegated_total", [{ value: ((deleg?.vests ?? 0) / 1e6) * R, extra: { delegations: deleg?.n ?? 0 } }]);
  const ex = grp("exchange");
  if (cfg.exchangeAccounts.size) {
    g("exchange_holdings", [{ dim: "pixa", value: ex ? (ex.pixa + ex.spixa) / 1e3 : 0 }, { dim: "pxs", value: ex ? (ex.pxs + ex.spxs) / 1e3 : 0 }]);
  }
  const keyed = witnesses.filter((w) => !isNullKey(w.signing_key));
  g("witness_interest_rate", [
    { value: interestRate / 100 },
    ...keyed.map((w) => ({ dim: String(w.owner), value: witnessRate(w) === null ? null : witnessRate(w)! / 100 })),
  ]);
  const ages = electedInfos.map((w) => (w.last_pxs_exchange_update ? (now - w.last_pxs_exchange_update) / 60 : Infinity));
  const band = (lo: number, hi: number) => ages.filter((a) => a >= lo && a < hi).length;
  g("feed_freshness", [
    { dim: "<15m", value: band(-Infinity, 15) }, { dim: "15-30m", value: band(15, 30) }, { dim: "30-60m", value: band(30, 60) },
    { dim: "1-24h", value: band(60, 1440) }, { dim: ">24h", value: band(1440, Infinity) },
  ]);
  const versions = new Map<string, number>();
  const hfVotes = new Map<string, number>();
  for (const w of keyed) {
    versions.set(String(w.running_version ?? "unknown"), (versions.get(String(w.running_version ?? "unknown")) ?? 0) + 1);
    hfVotes.set(String(w.hardfork_version_vote ?? "unknown"), (hfVotes.get(String(w.hardfork_version_vote ?? "unknown")) ?? 0) + 1);
  }
  g("witness_versions", [...versions].map(([dim, value]) => ({ dim, value, extra: { hf_votes: Object.fromEntries(hfVotes) } })));
  g("market_price", [{ value: marketLast, extra: { bid: marketBid, ask: marketAsk } }]);
  const mid = marketBid && marketAsk ? (marketBid + marketAsk) / 2 : null;
  g("market_spread", [{ value: mid && marketBid && marketAsk ? (marketAsk - marketBid) / mid : null, extra: { bid: marketBid, ask: marketAsk } }]);

  // Community titles and subscriber counts come from Hivemind (best effort: not consensus data).
  try {
    let last: string | undefined;
    for (let page = 0; page < 50; page++) {
      const params: Record<string, unknown> = { limit: 100 };
      if (last) params.last = last;
      const list = await client.call<Obj[]>("bridge.list_communities", params);
      if (!Array.isArray(list) || list.length === 0) break;
      for (const c of list) {
        stmts.push({
          sql: `INSERT INTO communities (name, title, about, lang, type_id, subscribers, created_at, updated_ts) VALUES (?,?,?,?,?,?,?,?)
                ON CONFLICT(name) DO UPDATE SET title=excluded.title, about=excluded.about, lang=excluded.lang, type_id=excluded.type_id,
                  subscribers=excluded.subscribers, updated_ts=excluded.updated_ts
                WHERE communities.title IS NOT excluded.title OR communities.about IS NOT excluded.about OR communities.lang IS NOT excluded.lang
                  OR communities.type_id IS NOT excluded.type_id OR communities.subscribers IS NOT excluded.subscribers`,
          params: [c.name, String(c.title ?? "").slice(0, 64), String(c.about ?? "").slice(0, 200), c.lang ?? null, c.type_id ?? null,
            Number(c.subscribers ?? 0), c.created_at ?? null, now],
        });
      }
      if (list.length < 100) break;
      last = list[list.length - 1].name;
    }
  } catch {
    // Hivemind unavailable: keep the previous rows.
  }

  await batch(db, stmts);

  const openAlerts = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM alerts WHERE state <> 'closed'`);
  const recent = await all<{ type: string; v: number }>(
    db,
    `SELECT type, SUM(pixa / 1e3 + pxs / 1e3 * ?2 + vests / 1e6 * ?3) AS v FROM rewards WHERE ts >= ?1 AND type IN ('author','curation','beneficiary') GROUP BY type`,
    ingestedTs - DAY, Number.isFinite(feed) ? feed : 0, vestsRatio,
  );
  const tps = await first<{ tx: number }>(db, `SELECT COALESCE(SUM(tx_count), 0) AS tx FROM blocks WHERE ts > ?`, ingestedTs - HOUR);
  const dau = await first<{ n: number }>(
    db,
    `SELECT COUNT(DISTINCT account) AS n FROM op_log INDEXED BY op_log_ts WHERE ts > ? AND ts <= ?
       AND type NOT IN ('feed_publish','witness_set_properties','witness_update')`,
    ingestedTs - DAY, ingestedTs,
  );

  return {
    as_of_block: ingested,
    as_of_time: new Date(ingestedTs * 1000).toISOString(),
    generated_at: new Date(now * 1000).toISOString(),
    head_block: head,
    lib,
    ingest_lag_blocks: Math.max(0, lib - ingested),
    kpis: {
      total_accounts: accountCount,
      user_accounts: t.users ?? null,
      live_now: t.live ?? 0,
      active_24h: dau?.n ?? 0,
      tps_1h: (tps?.tx ?? 0) / HOUR,
      total_artworks: t.artworks ?? 0,
      total_blog_posts: t.blogs ?? 0,
      total_replies: t.replies ?? 0,
      total_communities: t.portals ?? 0,
      pending_payout_pxs: units(t.pending ?? 0),
      rewards_24h_author_pixa_eq: recent.find((r) => r.type === "author")?.v ?? 0,
      rewards_24h_curation_pixa_eq: recent.find((r) => r.type === "curation")?.v ?? 0,
      rewards_24h_beneficiary_pixa_eq: recent.find((r) => r.type === "beneficiary")?.v ?? 0,
    },
    supply: {
      current_supply_pixa: units(currentSupply),
      virtual_supply_pixa: units(virtualSupply),
      pxs_supply: units(pxsSupply),
      dpf_pxs: units(dpfPxs),
      liquid_pixa: units(liquidPixa),
      liquid_pxs: units(liquidPxs),
      liquid_total_pixa_eq: liquidTotal,
      staked_pixa: units(vestingFund),
      vests_ratio: vestsRatio,
      reward_pool_pixa: units(rewardPool),
      feed_pixa_per_pxs: Number.isFinite(feed) ? feed : null,
      pxs_debt_ratio: debtRatio,
    },
    governance: {
      witnesses: ranked.length,
      elected: capture.elected,
      free_seats: capture.freeSeats,
      bench: capture.bench,
      capture_cost: capture.targets,
      hf_required_witnesses: hfRequired,
      majority_version: majorityVersion,
      shared_signing_keys: shared,
    },
    open_alerts: openAlerts?.n ?? 0,
  };
}


