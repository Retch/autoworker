-- The obsolete template check rejects non-reply actions even when the template
-- is NULL. Dropping the column also removes that check, regardless of its name.
ALTER TABLE autoworker.jobs DROP COLUMN reply_template;
