CREATE TABLE autoworker.active_revision (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision text CHECK (revision ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
);

INSERT INTO autoworker.active_revision (singleton) VALUES (true);

CREATE TABLE autoworker.deliveries (
    id uuid PRIMARY KEY,
    source_id text NOT NULL,
    provider_delivery_id text NOT NULL,
    config_revision text NOT NULL CHECK (config_revision ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    event_type text,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processed', 'ignored', 'failed')),
    reason_code text CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    raw_payload bytea,
    terminal_at timestamptz,
    UNIQUE (source_id, provider_delivery_id),
    CHECK ((state = 'pending') = (raw_payload IS NOT NULL)),
    CHECK ((state = 'pending') = (terminal_at IS NULL))
);

CREATE INDEX deliveries_terminal_at ON autoworker.deliveries (terminal_at) WHERE terminal_at IS NOT NULL;
CREATE INDEX deliveries_pending ON autoworker.deliveries (id) WHERE state = 'pending';

CREATE TABLE autoworker.approval_generations (
    id uuid PRIMARY KEY,
    binding_id text NOT NULL,
    work_item_source_id text NOT NULL,
    work_item_project_key text NOT NULL,
    work_item_iid bigint NOT NULL CHECK (work_item_iid > 0),
    repository_key text NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    config_revision text NOT NULL CHECK (config_revision ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    granted_at timestamptz NOT NULL,
    revoked_at timestamptz,
    revocation_reason text,
    UNIQUE (binding_id, work_item_source_id, work_item_project_key, work_item_iid, generation)
);

CREATE UNIQUE INDEX one_live_approval ON autoworker.approval_generations
    (binding_id, work_item_source_id, work_item_project_key, work_item_iid) WHERE revoked_at IS NULL;

CREATE TABLE autoworker.jobs (
    id uuid PRIMARY KEY,
    -- Retaining a job does not extend the webhook deduplication window.
    delivery_id uuid REFERENCES autoworker.deliveries (id) ON DELETE SET NULL,
    approval_id uuid REFERENCES autoworker.approval_generations (id),
    config_revision text NOT NULL CHECK (config_revision ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    binding_id text NOT NULL,
    work_item_source_id text NOT NULL,
    work_item_project_key text NOT NULL,
    work_item_iid bigint NOT NULL CHECK (work_item_iid > 0),
    repository_source_id text NOT NULL,
    repository_key text NOT NULL,
    review_iid bigint CHECK (review_iid > 0),
    comment_subject text CHECK (comment_subject IN ('work_item', 'review')),
    note_id bigint CHECK (note_id > 0),
    action text NOT NULL CHECK (action IN ('implement', 'follow_up', 'reply', 'clarify')),
    not_before timestamptz NOT NULL,
    state text NOT NULL DEFAULT 'waiting' CHECK (
        state IN ('waiting', 'running', 'publishing', 'succeeded', 'cancel_requested', 'cancelled', 'failed', 'needs_attention')
    ),
    reason_code text CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    attempt_id uuid,
    started_at timestamptz,
    cancel_requested_at timestamptz,
    runner_stopped_at timestamptz,
    completed_steps text[] NOT NULL DEFAULT '{}',
    check_result text CHECK (check_result IN ('passed', 'failed', 'not_run')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    terminal_at timestamptz,
    CHECK ((note_id IS NULL) = (comment_subject IS NULL)),
    CHECK (comment_subject <> 'review' OR review_iid IS NOT NULL),
    CHECK (action IN ('reply', 'clarify') OR approval_id IS NOT NULL),
    CHECK ((state IN ('succeeded', 'cancelled', 'failed', 'needs_attention')) = (terminal_at IS NOT NULL))
);

CREATE INDEX jobs_delivery ON autoworker.jobs (delivery_id) WHERE delivery_id IS NOT NULL;
CREATE INDEX jobs_active_approval ON autoworker.jobs (approval_id) WHERE approval_id IS NOT NULL AND terminal_at IS NULL;
CREATE INDEX jobs_terminal_at ON autoworker.jobs (terminal_at) WHERE terminal_at IS NOT NULL;
CREATE INDEX jobs_nonterminal ON autoworker.jobs (id) WHERE terminal_at IS NULL;

-- A durable lookup independent of the job history window.
CREATE TABLE autoworker.work_links (
    repository_key text NOT NULL,
    bot_branch text NOT NULL,
    work_item_source_id text NOT NULL,
    work_item_project_key text NOT NULL,
    work_item_iid bigint NOT NULL CHECK (work_item_iid > 0),
    review_iid bigint CHECK (review_iid > 0),
    review_url text,
    PRIMARY KEY (repository_key, bot_branch),
    UNIQUE (repository_key, review_iid),
    UNIQUE (repository_key, work_item_source_id, work_item_project_key, work_item_iid)
);

CREATE TABLE autoworker.publications (
    job_id uuid PRIMARY KEY REFERENCES autoworker.jobs (id) ON DELETE CASCADE,
    bot_branch text,
    target_branch text,
    expected_branch_sha text,
    candidate_sha text,
    pushed_sha text,
    review_iid bigint CHECK (review_iid > 0),
    review_url text,
    reply_marker text,
    reply_note_id bigint CHECK (reply_note_id > 0),
    outcome text NOT NULL DEFAULT 'intent' CHECK (
        outcome IN ('intent', 'confirmed', 'ambiguous', 'conflict')
    ),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
