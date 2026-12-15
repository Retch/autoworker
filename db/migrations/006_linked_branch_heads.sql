-- Existing links are deliberately left unverified. A live branch HEAD is not
-- evidence of the SHA that was historically confirmed by Autoworker.
ALTER TABLE autoworker.work_links
    ADD COLUMN target_branch text,
    ADD COLUMN confirmed_sha text,
    ADD CONSTRAINT work_links_branch_evidence_pair CHECK (
        (target_branch IS NULL AND confirmed_sha IS NULL)
        OR (
            target_branch IS NOT NULL
            AND confirmed_sha IS NOT NULL
            AND target_branch = btrim(target_branch)
            AND length(target_branch) > 0
            AND target_branch !~ '^[[:space:]]'
            AND target_branch !~ '[[:space:]]$'
            AND target_branch !~ '^[[:space:]]*$'
            AND confirmed_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
        )
    );
