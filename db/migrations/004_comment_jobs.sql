ALTER TABLE autoworker.jobs
    ADD COLUMN comment_actor_id bigint CHECK (comment_actor_id > 0),
    ADD COLUMN comment_body_sha text CHECK (comment_body_sha ~ '^[0-9a-f]{64}$'),
    ADD COLUMN reply_template text CHECK (reply_template = 'approval_required' AND action = 'reply'),
    ADD CHECK ((comment_actor_id IS NULL) = (comment_body_sha IS NULL)),
    ADD CHECK (comment_actor_id IS NULL OR note_id IS NOT NULL);

-- A provider can redeliver the same note with a different webhook delivery ID.
-- Keep note receipts for the same retention window as authenticated deliveries.
CREATE TABLE autoworker.comment_receipts (
    project_key text NOT NULL,
    subject_kind text NOT NULL CHECK (subject_kind IN ('work_item', 'review')),
    subject_iid bigint NOT NULL CHECK (subject_iid > 0),
    note_id bigint NOT NULL CHECK (note_id > 0),
    delivery_id uuid NOT NULL REFERENCES autoworker.deliveries (id) ON DELETE CASCADE,
    PRIMARY KEY (project_key, subject_kind, subject_iid, note_id)
);

CREATE INDEX comment_receipts_delivery ON autoworker.comment_receipts (delivery_id);

CREATE UNIQUE INDEX one_publication_per_reply_marker ON autoworker.publications (reply_marker)
    WHERE reply_marker IS NOT NULL;
