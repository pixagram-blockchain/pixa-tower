-- 0003: witness, finance and network reports; per-account history; the year grain.
--
-- The parser now records fields earlier scans did not (vote direction, interest, burns, follow transitions,
-- first comments, interest-rate votes, escrow and conversion amounts). The last statements below ask the
-- scanner to re-read the blocks already scanned: it replays them after each live tick, with event writes only,
-- so live figures, current-state tables and alerts stay exact meanwhile. When the replay is done, rollups and
-- account history are rebuilt from the first block.

-- ---------------------------------------------------------------- per-account history
-- One row per account and calendar bucket (UTC; weeks start Monday). A row exists only for a bucket in
-- which the account did something or its balances changed; readers carry the last level forward.
--   ev   counters from chain events (summed when rolling up) and follower levels
--   bal  balance levels from account snapshots: [open, low, high, close] or a closing value
-- Hours roll into their day at midnight, days into their ISO week on Monday and into their month on the 1st,
-- months into their year on 1 January. Kept: hours 48 h, days 62 days, weeks 2 years, months and years forever.
CREATE TABLE account_history (
  account TEXT NOT NULL,
  grain TEXT NOT NULL,          -- hour | day | week | month | year
  bucket INTEGER NOT NULL,      -- bucket start, Unix seconds
  ev TEXT,
  bal TEXT,
  PRIMARY KEY (account, grain, bucket)
) WITHOUT ROWID;
CREATE INDEX account_history_bucket ON account_history(grain, bucket);

-- Follow, unfollow and mute transitions in chain order: followers at any time are rebuilt from them
-- (the follows table only holds the current state).
CREATE TABLE follow_events (
  block INTEGER NOT NULL,
  pos INTEGER NOT NULL,
  idx INTEGER NOT NULL,         -- item × 1000 + position in the item's list
  ts INTEGER NOT NULL,
  follower TEXT NOT NULL,
  following TEXT NOT NULL,
  what TEXT NOT NULL,           -- blog | ignore | '' (unfollow)
  PRIMARY KEY (block, pos, idx)
);
CREATE INDEX follow_events_ts ON follow_events(ts);
CREATE INDEX follow_events_following ON follow_events(following, block, pos, idx);
CREATE INDEX follow_events_follower ON follow_events(follower, block, pos, idx);
CREATE INDEX follow_events_pair ON follow_events(follower, following, block, pos, idx);

-- Amounts that change balances outside transfers and rewards.
CREATE TABLE ledger_events (
  block INTEGER NOT NULL,
  pos INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,           -- interest (PXS savings interest) | burn (null account cleared) | proposal_fee
  account TEXT NOT NULL,
  pixa INTEGER NOT NULL DEFAULT 0,
  pxs INTEGER NOT NULL DEFAULT 0,
  vests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (block, pos)
);
CREATE INDEX ledger_events_kind_ts ON ledger_events(kind, ts);
CREATE INDEX ledger_events_account ON ledger_events(account, ts);

-- Reports written when their period closes, so a past report never changes. Copies go to R2 when bound.
CREATE TABLE reports (
  kind TEXT NOT NULL,           -- witnesses | finance | statistics
  period TEXT NOT NULL,         -- day | week | month
  bucket INTEGER NOT NULL,      -- period start
  json TEXT NOT NULL,
  md TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, period, bucket)
);

-- ---------------------------------------------------------------- new columns
ALTER TABLE accounts ADD COLUMN first_comment_ts INTEGER;
CREATE INDEX accounts_first_artwork ON accounts(first_artwork_ts) WHERE first_artwork_ts IS NOT NULL;
ALTER TABLE balances ADD COLUMN proxied_vests INTEGER;     -- stake proxied to the account (witness votes)
ALTER TABLE balances ADD COLUMN hist_hour INTEGER;         -- hour of the last balance level written to account_history
ALTER TABLE witness_snapshots ADD COLUMN interest_rate INTEGER;  -- PXS savings interest voted, basis points
ALTER TABLE chain_snapshots ADD COLUMN pxs_interest_rate INTEGER;
ALTER TABLE chain_snapshots ADD COLUMN content_reward_percent INTEGER;
ALTER TABLE chain_snapshots ADD COLUMN vesting_reward_percent INTEGER;
ALTER TABLE chain_snapshots ADD COLUMN proposal_fund_percent INTEGER;
ALTER TABLE chain_snapshots ADD COLUMN market_bid REAL;    -- internal market, PIXA per PXS
ALTER TABLE chain_snapshots ADD COLUMN market_ask REAL;
ALTER TABLE chain_snapshots ADD COLUMN market_last REAL;

-- ---------------------------------------------------------------- thresholds for the new metrics
INSERT OR IGNORE INTO thresholds (metric, dim, grain, op, amber, red, window_buckets, owner, action_hint) VALUES
('block_production', '', 'day', 'lt', 0.99, 0.95, 1, 'witness operators', 'Blocks are being missed: see the witness report for who and when'),
('vote_concentration', 'top1', 'day', 'gt', 0.33, 0.5, 1, 'stakeholders', 'One entity holds a large share of witness-voting stake: raise participation');

-- Conversion requests are matched to their fills by owner.
CREATE INDEX market_events_op ON market_events(op, account);
-- A witness parameter change is compared with the same witness's previous value of that field.
CREATE INDEX witness_events_field ON witness_events(witness, field, block, pos);

-- ---------------------------------------------------------------- replay
-- Re-read blocks 1 to the current cursor (the scanner extends the target to wherever it is when it first sees
-- these rows, updated_at 0). On an empty database there is no cursor, so nothing is asked.
INSERT OR REPLACE INTO rollup_state (job, last_bucket, updated_at) SELECT 'replay_next', 1, 0 FROM cursor WHERE name = 'scanner';
INSERT OR REPLACE INTO rollup_state (job, last_bucket, updated_at) SELECT 'replay_to', block, 0 FROM cursor WHERE name = 'scanner';
