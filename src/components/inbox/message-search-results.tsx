"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import {
  MESSAGE_SEARCH_LIMIT,
  searchMessages,
  snippetParts,
  type MessageHit,
} from "@/lib/inbox/message-search";
import { cn } from "@/lib/utils";
import type { Conversation } from "@/types";

/** Wait for the typing to pause before asking the server. */
const TYPING_PAUSE_MS = 350;

function hitDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit" }).format(d);
  }
  return new Intl.DateTimeFormat("es", {
    day: "2-digit",
    month: "2-digit",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "2-digit" }),
  }).format(d);
}

interface MessageSearchResultsProps {
  query: string;
  /** Chats the other filters leave in the list, by id. */
  conversationsById: ReadonlyMap<string, Conversation>;
  /** Asesor picked in the list's filter, so the newest matches are theirs. */
  assignedAgentId: string | null;
  onSelect: (conversation: Conversation, messageId: string) => void;
}

/** The "Mensajes" section under the chats while searching, like WhatsApp. */
export function MessageSearchResults({
  query,
  conversationsById,
  assignedAgentId,
  onSelect,
}: MessageSearchResultsProps) {
  const t = useTranslations("Inbox.conversationList");
  const [onlyCustomer, setOnlyCustomer] = useState(false);
  const [result, setResult] = useState<{ key: string; hits: MessageHit[]; failed: boolean } | null>(null);
  const key = JSON.stringify([query, onlyCustomer, assignedAgentId]);

  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const hits = await searchMessages(query, {
          onlyCustomer,
          assignedAgentId,
          signal: abort.signal,
        });
        if (!abort.signal.aborted) setResult({ key, hits, failed: false });
      } catch (err) {
        if (abort.signal.aborted) return;
        console.error("Message search failed:", err);
        setResult({ key, hits: [], failed: true });
      }
    }, TYPING_PAUSE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [key, query, onlyCustomer, assignedAgentId]);

  const current = result?.key === key ? result : null;
  const rows = useMemo(
    () =>
      (current?.hits ?? []).flatMap((hit) => {
        const conversation = conversationsById.get(hit.conversation_id);
        return conversation ? [{ hit, conversation, parts: snippetParts(hit, query) }] : [];
      }),
    [current, conversationsById, query],
  );

  return (
    <section aria-label={t("messagesSection")} className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 px-1 pt-1">
        <h3 className="text-xs font-semibold text-primary">{t("messagesSection")}</h3>
        <div className="flex gap-1">
          {[false, true].map((value) => (
            <button
              key={String(value)}
              type="button"
              aria-pressed={onlyCustomer === value}
              onClick={() => setOnlyCustomer(value)}
              className={cn(
                "rounded-full px-2.5 py-1 text-[11px] font-medium",
                onlyCustomer === value
                  ? "bg-primary text-primary-foreground"
                  : "bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              {value ? t("messagesFromCustomer") : t("messagesFromAll")}
            </button>
          ))}
        </div>
      </div>

      {!current ? (
        <div className="flex justify-center py-6" role="status" aria-label={t("searchingMessages")}>
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        </div>
      ) : current.failed ? (
        <p className="px-1 py-4 text-center text-xs text-muted-foreground">{t("messageSearchFailed")}</p>
      ) : (
        // The list's filters apply to the newest matches only, so the limit
        // notice also shows when none of those is left.
        <>
          {rows.length === 0 && (
            <p className="px-1 py-4 text-center text-xs text-muted-foreground">{t("noMessagesFound")}</p>
          )}
          {rows.map(({ hit, conversation, parts }) => (
            <button
              key={hit.id}
              type="button"
              onClick={() => onSelect(conversation, hit.id)}
              className="w-full min-w-0 rounded-2xl bg-inbox-row px-3 py-2.5 text-left transition-shadow [content-visibility:auto] [contain-intrinsic-size:auto_64px] hover:bg-card hover:shadow-sm"
            >
              <span className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">
                  {conversation.contact?.name || conversation.contact?.phone || t("unknown")}
                </span>
                <span className="shrink-0 text-[10px] text-muted-foreground">{hitDate(hit.created_at)}</span>
              </span>
              <span className="mt-0.5 line-clamp-2 text-xs break-words text-muted-foreground">
                {hit.sender_type !== "customer" && <span>{t("sentByUs")} </span>}
                {parts.map((p, i) =>
                  p.match ? (
                    <mark key={i} className="bg-transparent font-semibold text-primary">
                      {p.text}
                    </mark>
                  ) : (
                    <span key={i}>{p.text}</span>
                  ),
                )}
              </span>
            </button>
          ))}
          {current.hits.length === MESSAGE_SEARCH_LIMIT && (
            <p className="px-1 py-2 text-center text-[11px] text-muted-foreground">
              {t("messageSearchLimit", { max: MESSAGE_SEARCH_LIMIT })}
            </p>
          )}
        </>
      )}
    </section>
  );
}
