-- 0005: witness votes the chain has already removed.
--
-- The chain drops all witness votes of an account when it sets a proxy, gives up its voting rights or has not
-- voted for a year. The parser now follows these; this removes the rows kept from before.

-- Votes cast before the account last set a proxy: also those of accounts that vote for themselves again.
DELETE FROM witness_votes
WHERE (voter, witness) IN (
  SELECT v.voter, v.witness
  FROM (SELECT substr(field, 7) AS account, MAX(block) AS block FROM witness_events
        WHERE field LIKE 'proxy:%' AND new_value <> '' GROUP BY 1) p
  JOIN witness_votes v ON v.voter = p.account
  WHERE v.since_block < p.block);

-- Accounts that have no votes or a proxy on chain, except votes cast after their state was last read (an hour of
-- margin). Without a full account refresh yet, nothing is removed here.
DELETE FROM witness_votes
WHERE voter IN (SELECT account FROM balances WHERE witnesses_voted_for = 0 OR proxy IS NOT NULL)
  AND since_block <= (
    SELECT num FROM blocks
    WHERE ts <= (SELECT last_bucket - 3600 FROM rollup_state WHERE job = 'balances_refreshed')
    ORDER BY ts DESC LIMIT 1);
