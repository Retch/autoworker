CREATE TABLE autoworker.pending_bot_branches (
    repository_key text NOT NULL,
    bot_branch text NOT NULL,
    work_item_source_id text NOT NULL,
    work_item_project_key text NOT NULL,
    work_item_iid bigint NOT NULL CHECK (work_item_iid > 0),
    implementation_binding_id text NOT NULL,
    confirmed_approval_id uuid NOT NULL,
    target_branch text NOT NULL,
    confirmed_sha text NOT NULL CHECK (confirmed_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    confirmed_job_id uuid NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (repository_key, bot_branch)
);

-- Only recover a unique, recorded implementation push with a known target and
-- no linked review or unresolved provider submission. Ambiguous history is
-- intentionally left for operator reconciliation. An intent with a recorded
-- push may be backfilled; workers fence adoption until that intent is settled.
INSERT INTO autoworker.pending_bot_branches (
    repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
    implementation_binding_id, confirmed_approval_id, target_branch, confirmed_sha, confirmed_job_id, confirmed_at
)
SELECT j.repository_key, p.bot_branch, j.work_item_source_id, j.work_item_project_key, j.work_item_iid,
       j.binding_id, j.approval_id, p.target_branch, p.pushed_sha, j.id, p.updated_at
FROM autoworker.publications p
JOIN autoworker.jobs j ON j.id = p.job_id
WHERE j.action = 'implement'
  AND p.bot_branch IS NOT NULL
  AND p.target_branch IS NOT NULL
  AND p.pushed_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
  AND p.review_iid IS NULL
  AND p.dispatching IS NULL
   AND p.outcome IN ('intent', 'confirmed', 'abandoned')
  AND NOT EXISTS (
      SELECT 1 FROM autoworker.work_links w
      WHERE w.repository_key = j.repository_key AND w.bot_branch = p.bot_branch
  )
  AND NOT EXISTS (
      SELECT 1
      FROM autoworker.publications candidate
      JOIN autoworker.jobs candidate_job ON candidate_job.id = candidate.job_id
      WHERE candidate_job.repository_key = j.repository_key AND candidate.bot_branch = p.bot_branch
      GROUP BY candidate_job.repository_key, candidate.bot_branch
      HAVING count(*) <> 1
  )
  AND NOT EXISTS (
      SELECT 1
      FROM autoworker.publications unresolved
      JOIN autoworker.jobs unresolved_job ON unresolved_job.id = unresolved.job_id
      WHERE unresolved_job.repository_key = j.repository_key
        AND unresolved.bot_branch = p.bot_branch
        AND (unresolved.dispatching IS NOT NULL OR unresolved.outcome = 'ambiguous')
  );
