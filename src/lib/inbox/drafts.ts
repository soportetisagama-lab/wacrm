import { useCallback, useSyncExternalStore } from "react";

/**
 * Unsent text per chat, like WhatsApp's drafts: it stays with its chat when
 * another one is opened, and survives a reload. Kept in this browser only,
 * separately for each user (PCs are shared).
 */
const PREFIX = "wacrm:borradores:";
/** Oldest ones are dropped past this, so the storage can't grow forever. */
const MAX_DRAFTS = 200;

type Drafts = Record<string, string>;
const cache = new Map<string, Drafts>();
const listeners = new Set<() => void>();

function read(userId: string): Drafts {
  let drafts = cache.get(userId);
  if (!drafts) {
    drafts = {};
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(PREFIX + userId) ?? "{}");
      if (stored && typeof stored === "object") {
        for (const [id, text] of Object.entries(stored)) {
          if (typeof text === "string") drafts[id] = text;
        }
      }
    } catch {
      // Blocked or damaged storage: drafts live in memory only.
    }
    cache.set(userId, drafts);
  }
  return drafts;
}

export function getDraft(userId: string, conversationId: string): string {
  return read(userId)[conversationId] ?? "";
}

export function setDraft(userId: string, conversationId: string, text: string): void {
  if (getDraft(userId, conversationId) === text) return;
  const next = { ...read(userId) };
  delete next[conversationId]; // re-added last: insertion order is age
  if (text) next[conversationId] = text;
  const ids = Object.keys(next);
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX_DRAFTS))) delete next[id];
  cache.set(userId, next);
  try {
    localStorage.setItem(PREFIX + userId, JSON.stringify(next));
  } catch {
    // Same as above.
  }
  for (const notify of listeners) notify();
}

function onStorage(e: StorageEvent) {
  // Another tab wrote (key null = everything cleared).
  if (e.key !== null && !e.key.startsWith(PREFIX)) return;
  if (e.key === null) cache.clear();
  else cache.delete(e.key.slice(PREFIX.length));
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

/** The draft of one chat; re-renders only when that draft changes. */
export function useDraft(
  userId: string | undefined,
  conversationId: string,
): [string, (next: string | ((prev: string) => string)) => void] {
  const owner = userId ?? "";
  const text = useSyncExternalStore(
    subscribe,
    () => getDraft(owner, conversationId),
    () => "",
  );
  const setText = useCallback(
    (next: string | ((prev: string) => string)) =>
      setDraft(
        owner,
        conversationId,
        typeof next === "function" ? next(getDraft(owner, conversationId)) : next,
      ),
    [owner, conversationId],
  );
  return [text, setText];
}
