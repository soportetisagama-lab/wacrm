/** How long a full read is good for: within it, a resync asks only for changes. */
export const FULL_RELOAD_EVERY_MS = 10 * 60_000;

/** Re-read a little before the last change seen, for writes still in flight. */
const OVERLAP_MS = 2 * 60_000;

/** What the last successful reads left behind. */
export interface ListReadState {
  /** When the last full read finished (local clock). */
  fullReadAt: number;
  /** Latest `updated_at` read so far (database clock), in ms. */
  latestUpdatedAt: number;
}

/** Latest `updated_at` of the rows, or `previous` if none is later. */
export function latestUpdate(
  rows: { updated_at?: string | null }[],
  previous = 0,
): number {
  let latest = previous;
  for (const { updated_at } of rows) {
    const ms = updated_at ? Date.parse(updated_at) : NaN;
    if (ms > latest) latest = ms;
  }
  return latest;
}

/**
 * From which `updated_at` a resync must read, or null to read the whole list:
 * - never read in full, or too long ago (picks up deleted chats and contact or
 *   tag edits by others, which don't touch the conversation).
 * - the user's chats can stop being visible (an Asesor who loses a chat):
 *   asking for changes would never report the ones that left.
 */
export function changesSince(
  state: ListReadState | null,
  { canLoseChats, now }: { canLoseChats: boolean; now: number },
): string | null {
  if (!state || canLoseChats || state.latestUpdatedAt === 0) return null;
  if (now - state.fullReadAt >= FULL_RELOAD_EVERY_MS) return null;
  return new Date(state.latestUpdatedAt - OVERLAP_MS).toISOString();
}
