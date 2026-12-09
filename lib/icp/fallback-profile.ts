/**
 * Recognising the profile `fallbackChannelIcp` wrote.
 *
 * Before the hold existed, `writeChannelIcp` could not fail: a missing key, a 429
 * or an unreadable reply all produced a profile assembled from the channel's own
 * keywords, and that profile was stored and embedded like a real one. Nothing in
 * the row recorded which it was, so the only way to find the fabricated ones is
 * the text they were built from — which is deterministic.
 *
 * The signature is exact, not heuristic: `fallbackChannelIcp` writes
 * `name = "<title> viewers"` (cut at 120) and `description = "People who watch
 * <title>…"` (cut at 500). Both must match. A model that names an audience "<title>
 * viewers" is possible; one that also opens every description with "People who
 * watch <the same title>" is not.
 */

/** The description every fallback profile opens with. */
const FALLBACK_DESCRIPTION_PREFIX = "People who watch ";

/** The name `fallbackChannelIcp` derives from the channel title. */
export function fallbackProfileName(channelName: string): string {
  return `${channelName} viewers`.slice(0, 120);
}

/** The profile fields the signature needs to read. */
type StoredProfile = Record<string, unknown>;

/**
 * True when the stored profile is the keyword fallback for this channel.
 *
 * A long title makes the description end mid-sentence (`slice(0, 500)`), so the
 * opening is compared rather than the whole string. The exact name equality does
 * the rest of the work.
 */
export function isFallbackProfile(channelName: string, value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const profile = value as StoredProfile;
  if (typeof profile.name !== "string" || typeof profile.description !== "string") return false;
  return (
    profile.name === fallbackProfileName(channelName)
    && profile.description.startsWith(FALLBACK_DESCRIPTION_PREFIX)
  );
}

/**
 * The shape of a fallback, ignoring which title it was built from.
 *
 * `isFallbackProfile` compares the stored name to the channel's *current* title. A
 * channel renamed after the profile was written no longer matches, so the dry run
 * reports these separately — as a probe only. They are never reset: a model could
 * legitimately write "<something> viewers" and open with "People who watch", and
 * the count decides whether that blind spot is worth looking into by hand.
 */
export function looksLikeFallbackShape(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const profile = value as StoredProfile;
  return (
    typeof profile.name === "string"
    && profile.name.endsWith(" viewers")
    && typeof profile.description === "string"
    && profile.description.startsWith(FALLBACK_DESCRIPTION_PREFIX)
  );
}

/**
 * How many of the four lists a real reply usually fills are empty. The fallback
 * always leaves all of them empty, so this is a second, independent signal for the
 * dry run to report — never used to decide on its own.
 */
export function emptyListCount(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const profile = value as StoredProfile;
  return ["problems", "goals", "useCases", "productCategories"].filter((field) => {
    const list = profile[field];
    return !Array.isArray(list) || list.length === 0;
  }).length;
}
