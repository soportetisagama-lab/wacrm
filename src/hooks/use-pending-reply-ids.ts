"use client";

import { useEffect, useMemo, useState } from "react";
import type { Conversation } from "@/types";

/** Lets a burst of messages settle before asking again. */
const SETTLE_MS = 1500;
const RETRY_MS = 10_000;

/**
 * Chats the signed-in user still has to answer, from the same endpoint as
 * the "Tienes N chats por responder" reminder so both always agree. Asked
 * again whenever one of their chats gets a message. `null` until loaded.
 */
export function usePendingReplyIds(
  conversations: Conversation[],
  userId: string | undefined,
  resyncToken: number,
): ReadonlySet<string> | null {
  const [ids, setIds] = useState<ReadonlySet<string> | null>(null);

  const activity = useMemo(() => {
    let mine = 0;
    let latest = "";
    for (const c of conversations) {
      if (c.assigned_agent_id !== userId || c.status === "closed") continue;
      mine += 1;
      if (c.last_message_at && c.last_message_at > latest) latest = c.last_message_at;
    }
    return `${mine}|${latest}`;
  }, [conversations, userId]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const res = await fetch("/api/reminders/pending-replies", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { ids?: string[] };
        if (!cancelled) setIds(new Set(body.ids ?? []));
      } catch {
        if (!cancelled) timer = setTimeout(load, RETRY_MS);
      }
    };
    timer = setTimeout(load, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [userId, activity, resyncToken]);

  return ids;
}
