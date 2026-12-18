ALTER TABLE autoworker.jobs
    ADD COLUMN cancel_reason_code text CHECK (cancel_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$');

-- A terminal diagnostic cannot tell us why cancellation was requested.
UPDATE autoworker.jobs
SET cancel_reason_code = reason_code
WHERE cancel_requested_at IS NOT NULL
  AND state IN ('cancel_requested', 'cancelled')
  AND reason_code IN ('MANUAL_CANCEL', 'APPROVAL_LABEL_REMOVED', 'WORK_ITEM_CLOSED',
                      'APPROVAL_NOT_LIVE', 'BINDING_CHANGED');
