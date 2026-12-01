"use client";

import { useEffect, useRef, useState } from "react";
import { format } from "date-fns";
import { useTranslations } from "next-intl";
import { PhoneIncoming, PhoneMissed, PhoneOutgoing } from "lucide-react";

import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

/** A WhatsApp call as shown in the thread (migration 071). */
export interface ThreadCall {
  id: string;
  status: string;
  duration_seconds: number | null;
  created_at: string;
  direction?: string;
}

/** This conversation's calls, kept live over realtime. */
export function useConversationCalls(
  conversationId: string | null | undefined,
  resyncToken?: unknown,
): ThreadCall[] {
  const [calls, setCalls] = useState<ThreadCall[]>([]);

  // Bumped by the realtime listener below to trigger a reload of the
  // current conversation's calls.
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    if (!conversationId) return;
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("whatsapp_calls")
        .select("id, status, duration_seconds, created_at, direction")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: true });
      if (!cancelled) setCalls((data as ThreadCall[]) ?? []);
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken, reloadToken]);

  // ONE stable channel for the hook's lifetime, filtered by
  // conversation_id in the client — a per-conversation channel was torn
  // down and recreated on every chat switch (and every resync),
  // churning realtime.subscription rows. RLS already scopes the rows.
  const convRef = useRef(conversationId);
  useEffect(() => {
    convRef.current = conversationId;
  }, [conversationId]);

  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel("thread-calls")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "whatsapp_calls" },
        (payload) => {
          const current = convRef.current;
          if (!current) return;
          const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as {
            conversation_id?: string | null;
          };
          // DELETE payloads may lack conversation_id (primary key only):
          // reload to be safe — deletes are rare.
          if (row.conversation_id && row.conversation_id !== current) return;
          setReloadToken((n) => n + 1);
        },
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  return conversationId ? calls : [];
}

/** Anchors each call after the last message sent before it, so the
 *  thread can render it in time order. Calls older than every message
 *  land under the `START` key. */
export const CALLS_START = "__start";
export function anchorCalls(
  messages: { id: string; created_at: string }[],
  calls: ThreadCall[],
): Map<string, ThreadCall[]> {
  const out = new Map<string, ThreadCall[]>();
  let i = 0;
  for (const call of calls) {
    const at = new Date(call.created_at).getTime();
    while (i < messages.length && new Date(messages[i].created_at).getTime() <= at) i++;
    const key = i === 0 ? CALLS_START : messages[i - 1].id;
    out.set(key, [...(out.get(key) ?? []), call]);
  }
  return out;
}

export function CallLogChip({ call }: { call: ThreadCall }) {
  const t = useTranslations("Calls");
  const missed = call.status === "missed" || call.status === "rejected" || call.status === "failed";
  const live = call.status === "ringing" || call.status === "accepted";
  const label = live
    ? call.status === "ringing"
      ? t("logRinging")
      : t("logLive")
    : missed
      ? call.status === "rejected"
        ? t("logRejected")
        : t("logMissed")
      : t(call.direction === "outbound" ? "logOutgoing" : "logAnswered", {
          duration: `${Math.floor((call.duration_seconds ?? 0) / 60)}:${String((call.duration_seconds ?? 0) % 60).padStart(2, "0")}`,
        });
  const Icon = missed ? PhoneMissed : call.direction === "outbound" ? PhoneOutgoing : PhoneIncoming;
  return (
    <div className="flex justify-center py-1">
      <span
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-[11px]",
          missed ? "text-red-500" : "text-muted-foreground",
        )}
      >
        <Icon className="h-3.5 w-3.5" />
        {label}
        <span className="opacity-70">· {format(new Date(call.created_at), "HH:mm")}</span>
      </span>
    </div>
  );
}
