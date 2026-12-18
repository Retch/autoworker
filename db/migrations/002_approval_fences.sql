CREATE TABLE autoworker.approval_withdrawals (
    binding_id text NOT NULL,
    work_item_project_key text NOT NULL,
    work_item_iid bigint NOT NULL CHECK (work_item_iid > 0),
    observed_at timestamptz NOT NULL,
    occurred_at timestamptz,
    untimed_at timestamptz,
    PRIMARY KEY (binding_id, work_item_project_key, work_item_iid)
);

CREATE TABLE autoworker.binding_invalidations (
    binding_id text PRIMARY KEY,
    invalidated_at timestamptz NOT NULL
);
ALTER TABLE autoworker.approval_generations ADD COLUMN grant_occurred_at timestamptz;
