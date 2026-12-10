ALTER TABLE autoworker.publications
    ADD COLUMN dispatching text CHECK (dispatching IN ('push', 'draft', 'reply')),
    ADD COLUMN review_head_sha text CHECK (review_head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    DROP CONSTRAINT publications_outcome_check,
    ADD CHECK (outcome IN ('intent', 'confirmed', 'ambiguous', 'conflict', 'abandoned'));

CREATE INDEX publications_bot_branch ON autoworker.publications (bot_branch)
    WHERE bot_branch IS NOT NULL AND outcome IN ('intent', 'ambiguous');

ALTER TABLE autoworker.work_links ADD COLUMN implementation_binding_id text;

ALTER TABLE autoworker.jobs ADD COLUMN runner_started_at timestamptz;
-- Older running attempts did not distinguish admission from a child launch.
UPDATE autoworker.jobs SET runner_started_at = started_at WHERE started_at IS NOT NULL;

CREATE INDEX publications_in_flight ON autoworker.publications (job_id) WHERE dispatching IS NOT NULL;

CREATE TABLE autoworker.worker_volume (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    id uuid NOT NULL
);
