/**
 * GitLab exposes the same note visibility as `internal` and, on older
 * instances, `confidential`. A positive value in either field is private.
 * At least one flag must be explicit; absent or malformed visibility is not public.
 */
export function isInternalNote(value: unknown): boolean {
  const note = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
  if (!note) throw new Error("GitLab returned a note without visibility metadata.");

  if (note.internal === true || note.confidential === true) return true;

  const hasInternal = Object.hasOwn(note, "internal");
  const hasConfidential = Object.hasOwn(note, "confidential");
  if (
    (hasInternal && typeof note.internal !== "boolean") ||
    (hasConfidential && typeof note.confidential !== "boolean") ||
    (!hasInternal && !hasConfidential)
  ) {
    throw new Error("GitLab returned malformed note visibility metadata.");
  }
  return false;
}
