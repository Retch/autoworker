import type { RuntimeTransaction } from "./store.js";

/** Shared SQL assignments; callers bind the cancellation reason as $2. */
export const CANCELLATION_ASSIGNMENTS = `
  state = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN 'cancelled' ELSE 'cancel_requested' END,
  terminal_at = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN clock_timestamp() ELSE terminal_at END,
  cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
  cancel_reason_code = COALESCE(cancel_reason_code, $2),
  reason_code = COALESCE(reason_code, $2)
`;

/** Request a local cancellation without changing approval or binding scope. */
export async function requestJobCancellation(tx: RuntimeTransaction, jobId: string): Promise<boolean> {
  const { rows } = await tx.executeSql(`
    UPDATE autoworker.jobs
    SET ${CANCELLATION_ASSIGNMENTS}
    WHERE id = $1 AND terminal_at IS NULL AND state <> 'cancel_requested'
    RETURNING id
  `, [jobId, "MANUAL_CANCEL"]);
  return rows.length === 1;
}
