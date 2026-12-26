// Daily metrics added for the witness, finance and network-statistics reports.
// Each function computes one closed day (or the window ending with it); see the catalogue in metrics.ts.

import { median, topShare } from "./formulas";
import { pixaEq, pricesAt, vestsRatio } from "./prices";
import type { DailySpec } from "./rollup";
import { all, first } from "./sql";
import { DAY, HOUR } from "./time";

type Row = { dim?: string; value: number | null; extra?: unknown };

const USERS = `is_system = 0 AND is_portal = 0`;
const FIRST_ACTION = `MIN(COALESCE(first_vote_ts, 1e12), COALESCE(first_post_ts, 1e12), COALESCE(first_comment_ts, 1e12))`;

/**
 * Votes and comments each artwork published in [?1, ?2) received within 7 days, the author's own excluded.
 * Each artwork's replies are read through the thread index (posts_root) and its votes through the votes key.
 * Left to itself SQLite reads the replies through (kind, created_ts), every reply older than the artwork's 7th
 * day for every artwork: tens of millions of rows for one day of artworks, and past D1's 30 seconds for a week.
 */
export const ENGAGEMENT_7D = `SELECT
   (SELECT COUNT(*) FROM votes v WHERE v.author = p.author AND v.permlink = p.permlink AND v.percent <> 0 AND v.voter <> p.author
      AND +v.ts < p.created_ts + 604800) AS votes,
   (SELECT COUNT(*) FROM posts c INDEXED BY posts_root WHERE c.root_author = p.author AND c.root_permlink = p.permlink AND c.kind = 'reply'
      AND c.author <> p.author AND c.created_ts < p.created_ts + 604800) AS comments
 FROM posts p WHERE p.kind = 'artwork' AND p.created_ts >= ?1 AND p.created_ts < ?2`;

/** Pixa Power bands for the distribution, in PXP (≈ VESTS on Pixa). */
export const STAKE_BANDS: { label: string; max: number }[] = [
  { label: "<1k", max: 1e3 },
  { label: "1k-10k", max: 1e4 },
  { label: "10k-100k", max: 1e5 },
  { label: "100k-1M", max: 1e6 },
  { label: "1M+", max: Infinity },
];
export const stakeBand = (pxp: number) => STAKE_BANDS.find((b) => pxp < b.max)?.label ?? "1M+";

interface SupplySnap {
  ts: number;
  current_supply: number;
  pxs_supply: number;
  virtual_supply: number;
  content_reward_percent: number | null;
  vesting_reward_percent: number | null;
  proposal_fund_percent: number | null;
}

/** The chain's supply around a time: the latest snapshot at or before it, within 3 hours. */
async function supplyAt(db: D1Database, ts: number): Promise<SupplySnap | null> {
  return first<SupplySnap>(
    db,
    `SELECT ts, current_supply, pxs_supply, virtual_supply, content_reward_percent, vesting_reward_percent, proposal_fund_percent
     FROM chain_snapshots WHERE ts <= ? AND ts > ? AND current_supply IS NOT NULL ORDER BY ts DESC LIMIT 1`,
    ts, ts - 3 * HOUR,
  );
}

/** New supply over [day, end) in PIXA equivalent, scaled to a full day, from the snapshots nearest each end. */
async function newSupply(db: D1Database, day: number, end: number) {
  const [a, b] = await Promise.all([supplyAt(db, day), supplyAt(db, end)]);
  if (!a || !b || b.ts <= a.ts) return { value: null, yearly: null, a, b };
  const p = await pricesAt(db, end);
  const raw = (b.current_supply - a.current_supply) / 1e3 + ((b.pxs_supply - a.pxs_supply) / 1e3) * p.pixaPerPxs;
  const value = (raw * DAY) / (b.ts - a.ts);
  const yearly = a.virtual_supply ? (value * 365) / (a.virtual_supply / 1e3) : null;
  return { value, yearly, a, b };
}

export const DAILY_STATS: Record<string, DailySpec> = {
  // ---------------------------------------------------------------- witnesses
  vote_concentration: {
    current: true,
    fn: async ({ db }) => {
      // Entities vote directly (no proxy); their weight is their own stake plus everything proxied to them.
      const rows = await all<{ account: string; w: number }>(
        db,
        `SELECT account, vests + COALESCE(proxied_vests, 0) AS w FROM balances WHERE proxy IS NULL AND witnesses_voted_for > 0 ORDER BY w DESC`,
      );
      const links = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM witness_votes`);
      const ws = rows.map((r) => r.w);
      const extra = { entities: rows.length, vote_links: links?.n ?? 0, largest: rows[0]?.account ?? null };
      return [1, 5, 10, 20, 50].map((k) => ({ dim: `top${k}`, value: topShare(ws, k), extra }));
    },
  },

  // ---------------------------------------------------------------- finance
  inflation: {
    fn: async ({ db, day, end }) => {
      const p = await pricesAt(db, end);
      const s = await newSupply(db, day, end);
      const paid = await all<{ type: string; v: number }>(
        db,
        `SELECT type, SUM(${pixaEq(p)}) AS v FROM rewards WHERE ts >= ? AND ts < ? AND type IN ('author','curation','beneficiary','producer','dpf_funding') GROUP BY type`,
        day, end,
      );
      const by = (t: string) => paid.find((x) => x.type === t)?.v ?? 0;
      const snap = s.b ?? s.a;
      const pct = (x: number | null | undefined) => (x === null || x === undefined ? null : x / 10000);
      const content = pct(snap?.content_reward_percent);
      const vesting = pct(snap?.vesting_reward_percent);
      const dpf = pct(snap?.proposal_fund_percent);
      return [
        {
          value: s.value,
          extra: {
            yearly_rate: s.yearly, from: s.a?.ts ?? null, to: s.b?.ts ?? null,
            split: { content, vesting, dpf, witnesses: content !== null && vesting !== null && dpf !== null ? 1 - content - vesting - dpf : null },
          },
        },
        { dim: "authors", value: by("author") },
        { dim: "curators", value: by("curation") },
        { dim: "beneficiaries", value: by("beneficiary") },
        { dim: "witnesses", value: by("producer") },
        { dim: "dpf", value: by("dpf_funding") },
      ];
    },
  },
  inflation_rate: {
    fn: async ({ db, day, end }) => {
      const s = await newSupply(db, day, end);
      return [{ value: s.yearly, extra: { new_supply_pixa: s.value } }];
    },
  },
  conversion_collateral: {
    fn: async ({ db, end }) => {
      const r = await first<{ pixa: number; n: number }>(
        db,
        `SELECT COALESCE(SUM(c.amount_in), 0) AS pixa, COUNT(*) AS n FROM market_events c
         WHERE c.op = 'collateralized_convert' AND c.ts < ?1 AND NOT EXISTS (
           SELECT 1 FROM market_events f WHERE f.op = 'fill_collateralized_convert_request' AND f.account = c.account
             AND json_extract(f.detail, '$.requestid') = json_extract(c.detail, '$.requestid') AND f.ts < ?1 AND f.block >= c.block)`,
        end,
      );
      return [{ value: (r?.pixa ?? 0) / 1e3, extra: { requests: r?.n ?? 0 } }];
    },
  },
  escrow_open: {
    fn: async ({ db, end }) => {
      const r = await first<{ pixa: number; pxs: number }>(
        db,
        `SELECT COALESCE(SUM(CASE WHEN op = 'escrow_transfer' THEN amount_in ELSE -amount_in END), 0) AS pixa,
                COALESCE(SUM(CASE WHEN op = 'escrow_transfer' THEN amount_out ELSE -amount_out END), 0) AS pxs
         FROM market_events WHERE op IN ('escrow_transfer','escrow_release','escrow_rejected') AND asset_in = 'PIXA' AND ts < ?`,
        end,
      );
      return [
        { dim: "pixa", value: Math.max(0, (r?.pixa ?? 0) / 1e3) },
        { dim: "pxs", value: Math.max(0, (r?.pxs ?? 0) / 1e3) },
      ];
    },
  },

  // ---------------------------------------------------------------- network statistics
  registrations_activated: {
    fn: async ({ db, day, end }) => {
      const rows = await all<{ created_ts: number; first: number }>(
        db, `SELECT created_ts, ${FIRST_ACTION} AS first FROM accounts WHERE ${USERS} AND created_ts >= ? AND created_ts < ?`, day, end,
      );
      const active = rows.filter((r) => r.first < 1e12);
      return [{
        value: active.length,
        extra: {
          created: rows.length, share: rows.length ? active.length / rows.length : null,
          median_days: median(active.map((r) => Math.max(0, r.first - r.created_ts) / DAY)),
        },
      }];
    },
  },
  ever_active_accounts: {
    fn: async ({ db, end }) => {
      const r = await first<{ registered: number; active: number }>(
        db,
        `SELECT COUNT(*) AS registered, COALESCE(SUM(CASE WHEN ${FIRST_ACTION} < ?1 THEN 1 ELSE 0 END), 0) AS active
         FROM accounts WHERE ${USERS} AND created_ts < ?1`,
        end,
      );
      return [{ value: r?.active ?? 0, extra: { registered: r?.registered ?? 0 } }];
    },
  },
  portal_subscribers: {
    fn: async ({ db, end }) => {
      const rows = await all<{ community: string; n: number }>(
        db,
        `SELECT community, SUM(CASE WHEN action = 'subscribe' THEN 1 ELSE 0 END) AS n FROM (
           SELECT community, actor, action, ROW_NUMBER() OVER (PARTITION BY community, actor ORDER BY block DESC, pos DESC, idx DESC) AS rn
           FROM community_ops WHERE action IN ('subscribe','unsubscribe') AND community IS NOT NULL AND ts < ?
         ) WHERE rn = 1 GROUP BY community`,
        end,
      );
      return rows.map((r) => ({ dim: r.community, value: r.n }));
    },
  },
  accounts_by_band: {
    current: true,
    fn: async (ctx) => bandRows(ctx.db, ctx.end, "accounts"),
  },
  stake_by_band: {
    current: true,
    fn: async (ctx) => bandRows(ctx.db, ctx.end, "stake"),
  },
  payout_stats_30d: {
    fn: async ({ db, end }) => {
      const rows = await all<{ author: string; permlink: string; kind: string; v: number }>(
        db,
        `SELECT author, permlink, kind, COALESCE(total_payout_pxs, 0) / 1e3 AS v FROM posts
         WHERE paid = 1 AND kind IN ('artwork','blog') AND payout_ts >= ? AND payout_ts < ?`,
        end - 30 * DAY, end,
      );
      const out: Row[] = [];
      for (const group of ["all", "artwork", "blog"]) {
        const xs = group === "all" ? rows : rows.filter((r) => r.kind === group);
        const top = xs.reduce<(typeof xs)[number] | null>((m, r) => (!m || r.v > m.v ? r : m), null);
        out.push(
          { dim: `${group}:max`, value: top?.v ?? null, extra: top ? { post: `${top.author}/${top.permlink}`, posts: xs.length } : { posts: 0 } },
          { dim: `${group}:avg`, value: xs.length ? xs.reduce((t, r) => t + r.v, 0) / xs.length : null },
          { dim: `${group}:median`, value: median(xs.map((r) => r.v)) },
        );
      }
      return out;
    },
  },

  // ---------------------------------------------------------------- artwork
  artwork_engagement_7d: {
    lagDays: 7,
    fn: async ({ db, day, end }) => {
      const rows = await all<{ votes: number; comments: number }>(db, ENGAGEMENT_7D, day, end);
      return [
        { dim: "votes", value: median(rows.map((r) => r.votes)), extra: { artworks: rows.length } },
        { dim: "comments", value: median(rows.map((r) => r.comments)), extra: { artworks: rows.length } },
      ];
    },
  },
  top_artists_30d: {
    fn: async ({ db, end }) => {
      const from = end - 30 * DAY;
      const p = await pricesAt(db, end);
      const byRewards = await all<{ account: string; v: number }>(
        db,
        `SELECT r.account, SUM(${pixaEq(p, "r.")}) AS v FROM rewards r JOIN posts x ON x.author = r.author AND x.permlink = r.permlink
         WHERE r.type = 'author' AND x.kind = 'artwork' AND r.ts >= ? AND r.ts < ? GROUP BY r.account ORDER BY v DESC, r.account`,
        from, end,
      );
      // Votes recorded by the end of the day only, so later votes do not change a past day when it is recomputed.
      // The votes table keeps each voter's latest vote on a post: a vote changed after the day no longer counts.
      const byVoters = await all<{ account: string; n: number }>(
        db,
        `SELECT p.author AS account, COUNT(DISTINCT v.voter) AS n FROM posts p JOIN votes v ON v.author = p.author AND v.permlink = p.permlink
         WHERE p.kind = 'artwork' AND p.created_ts >= ?1 AND p.created_ts < ?2 AND v.ts < ?2 AND v.percent > 0 AND v.voter <> p.author
         GROUP BY p.author ORDER BY n DESC, p.author LIMIT 10`,
        from, end,
      );
      return [{
        value: byRewards.length,
        extra: {
          by_rewards: byRewards.slice(0, 10).map((r) => ({ account: r.account, pixa_eq: r.v })),
          by_voters: byVoters.map((r) => ({ account: r.account, voters: r.n })),
        },
      }];
    },
  },
  top_curators_30d: {
    fn: async ({ db, end }) => {
      const from = end - 30 * DAY;
      const ratio = (await pricesAt(db, end)).vestsToPixa;
      const byRewards = await all<{ account: string; v: number }>(
        db, `SELECT account, SUM(vests) / 1e6 AS v FROM rewards WHERE type = 'curation' AND ts >= ? AND ts < ? GROUP BY account ORDER BY v DESC, account`, from, end,
      );
      const byArtworks = await all<{ account: string; n: number }>(
        db,
        `SELECT v.voter AS account, COUNT(*) AS n FROM votes v JOIN posts p ON p.author = v.author AND p.permlink = v.permlink
         WHERE p.kind = 'artwork' AND v.percent > 0 AND v.voter <> v.author AND v.ts >= ? AND v.ts < ? GROUP BY v.voter ORDER BY n DESC, v.voter LIMIT 10`,
        from, end,
      );
      return [{
        value: byRewards.length,
        extra: {
          by_rewards: byRewards.slice(0, 10).map((r) => ({ account: r.account, pxp: r.v * ratio })),
          by_artworks_voted: byArtworks.map((r) => ({ account: r.account, artworks: r.n })),
        },
      }];
    },
  },
};

/** Day-grain metrics recomputed for the last 30 days every day, because later activity changes them. */
export const REFRESHED_DAILY = ["registrations_activated"];

async function bandRows(db: D1Database, end: number, what: "accounts" | "stake"): Promise<Row[]> {
  const ratio = await vestsRatio(db);
  const rows = await all<{ vests: number; eff: number; active: number }>(
    db,
    `SELECT b.vests AS vests, b.vests - COALESCE(b.delegated_out, 0) + COALESCE(b.received, 0) AS eff,
       EXISTS (SELECT 1 FROM op_log o WHERE o.account = b.account AND o.ts >= ? AND o.type IN ('vote','comment')) AS active
     FROM balances b JOIN accounts a ON a.name = b.account WHERE a.is_system = 0 AND a.is_portal = 0`,
    end - 30 * DAY,
  );
  const acc = new Map(STAKE_BANDS.map((b) => [b.label, { accounts: 0, inactive: 0, eff: 0, effInactive: 0, pxp: 0, pxpInactive: 0 }]));
  let total = 0;
  for (const r of rows) {
    const own = (r.vests / 1e6) * ratio;
    const eff = (r.eff / 1e6) * ratio;
    const a = acc.get(stakeBand(own))!;
    a.accounts++;
    a.pxp += own;
    if (!r.active) {
      a.inactive++;
      a.pxpInactive += own;
    }
    const e = acc.get(stakeBand(eff))!;
    e.eff++;
    if (!r.active) e.effInactive++;
    total += own;
  }
  return STAKE_BANDS.map((b) => {
    const a = acc.get(b.label)!;
    return what === "accounts"
      ? { dim: b.label, value: a.accounts, extra: { inactive: a.inactive, effective: a.eff, effective_inactive: a.effInactive } }
      : { dim: b.label, value: total ? a.pxp / total : null, extra: { pxp: a.pxp, inactive_pxp: a.pxpInactive, inactive_share: a.pxp ? a.pxpInactive / a.pxp : null } };
  });
}
