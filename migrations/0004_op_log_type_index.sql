-- 0004: operations by type and time.
--
-- Several metrics read one operation type over a period (votes, comments by app, custom_json by id). With the
-- time index alone they read every operation of the period and keep one type; this index reads that type only.
-- D1 bills rows scanned, and its dashboard recommends this index for the Tower's queries.
CREATE INDEX IF NOT EXISTS op_log_type_ts ON op_log(type, ts);
