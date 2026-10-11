// Prices used to express amounts in one unit: PIXA per VESTS (Pixa Power) and PIXA per PXS (the feed).

import { median } from "./formulas";
import { all, first } from "./sql";
import { DAY } from "./time";

export interface Prices {
  vestsToPixa: number;
  pixaPerPxs: number;
}

/** Prices near `ts`: the chain's median feed from the nearest snapshot, else the median of each witness's latest feed. */
export async function pricesAt(db: D1Database, ts: number): Promise<Prices> {
  type Snap = { vesting_fund_pixa: number; vesting_shares: number; feed_base: number | null; feed_quote: number | null };
  const cols = `SELECT vesting_fund_pixa, vesting_shares, feed_base, feed_quote FROM chain_snapshots`;
  const near = await first<Snap>(db, `${cols} WHERE ts <= ? AND ts > ? ORDER BY ts DESC LIMIT 1`, ts, ts - 2 * DAY);
  const any = near ?? (await first<Snap>(db, `${cols} WHERE ts <= ? ORDER BY ts DESC LIMIT 1`, ts)) ?? (await first<Snap>(db, `${cols} ORDER BY ts ASC LIMIT 1`));
  const vestsToPixa = any && any.vesting_shares ? (any.vesting_fund_pixa / 1e3) / (any.vesting_shares / 1e6) : 1;
  if (near?.feed_base && near.feed_quote) return { vestsToPixa, pixaPerPxs: near.feed_quote / near.feed_base };
  const feeds = await all<{ p: number }>(
    db,
    `SELECT f.quote * 1.0 / f.base AS p FROM feeds f
     JOIN (SELECT witness, MAX(ts) AS t FROM feeds WHERE ts <= ?1 AND ts > ?1 - 604800 GROUP BY witness) l ON l.witness = f.witness AND l.t = f.ts
     WHERE f.base > 0`,
    ts,
  );
  const m = median(feeds.map((f) => f.p));
  if (m) return { vestsToPixa, pixaPerPxs: m };
  return { vestsToPixa, pixaPerPxs: any?.feed_base && any.feed_quote ? any.feed_quote / any.feed_base : 0 };
}

/** SQL expression for a row's pixa, pxs and vests columns in PIXA. */
export const pixaEq = (p: Prices, alias = "") =>
  `(${alias}pixa / 1e3 + ${alias}pxs / 1e3 * ${p.pixaPerPxs} + ${alias}vests / 1e6 * ${p.vestsToPixa})`;

/** PIXA per VESTS from the latest snapshot (about 1 on Pixa). */
export async function vestsRatio(db: D1Database): Promise<number> {
  const r = await first<{ vesting_fund_pixa: number; vesting_shares: number }>(
    db, `SELECT vesting_fund_pixa, vesting_shares FROM chain_snapshots ORDER BY ts DESC LIMIT 1`,
  );
  return r && r.vesting_shares ? (r.vesting_fund_pixa / 1e3) / (r.vesting_shares / 1e6) : 1;
}
