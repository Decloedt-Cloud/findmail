/**
 * The request a brand profile was searched for, read off its stored snapshot.
 *
 * One onboarding row is reused across requests, so the snapshot is what says
 * which search a row belongs to. Same rule the wayo-ads match read follows.
 */
export function snapshotRequestId(snapshot: unknown) {
  if (!snapshot || typeof snapshot !== "object") return "";
  const id = (snapshot as { requestId?: unknown }).requestId;
  return typeof id === "string" ? id : "";
}
