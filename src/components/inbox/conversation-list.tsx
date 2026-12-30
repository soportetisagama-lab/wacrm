"use client";

import { ChannelIcon } from "@/components/channels/channel-badge";
import {
  channelOf,
  isRoleAllowedSocialChats,
  matchesChannelFilter,
  type InboxChannelFilter,
} from "@/lib/channels/types";
import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  matchesContactFilters,
  normalizeConversations,
} from "@/lib/inbox/conversations";
import { cn } from "@/lib/utils";
import { avatarTintStyle } from "@/lib/inbox/avatar-tint";
import { fetchAllById } from "@/lib/inbox/fetch-all-by-id";
import { changesSince, latestUpdate, type ListReadState } from "@/lib/inbox/list-resync";
import { TAGS_CHANGED_EVENT } from "@/lib/contact-events";
import type { Conversation, Profile, Tag } from "@/types";
import { Search, ChevronDown, X, Pin, MailOpen, Mail, Tag as TagIcon } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { isEmbeddedApp } from "@/lib/mobile-app";
import { useAuth } from "@/hooks/use-auth";
import { usePendingReplyIds } from "@/hooks/use-pending-reply-ids";
import { ConversationTagsDialog } from "./conversation-tags-dialog";
import { MessageSearchResults } from "./message-search-results";
import { HighlightedText } from "./highlighted-text";
import { useDraft } from "@/lib/inbox/drafts";
import {
  MESSAGE_SEARCH_MIN,
  highlightParts,
  matchesSearch,
  snippetParts,
} from "@/lib/inbox/message-search";
import { withoutBroadcastTags } from "@/lib/tags/broadcast-tags";
import { useLlamadasHoy } from "@/hooks/use-llamadas-hoy";

/** Chats shown first on the initial load, before the full list. */
const RECENT_FIRST = 100;
/** Matches the DB trigger in migration 063 — kept in sync manually
 *  since there's no single source of truth shared between SQL and TS. */
const MAX_PINNED_CONVERSATIONS = 3;

/** Sentinel for the "assigned agent" filter's "no agent assigned yet"
 *  option — distinct from `null`, which means "no filter, show all". */
const UNASSIGNED_AGENT = "__unassigned__";
/** Same, without closed chats: exactly the Panel's "Cola sin asignar". Only
 *  reachable from that card's link (`?asesor=sin-asignar`), so the dropdown's
 *  own "Sin asignar" keeps finding closed conversations too. */
const UNASSIGNED_OPEN_AGENT = "__unassigned_open__";

interface ConversationListProps {
  activeConversationId: string | null;
  /** `messageId`: a message found by the search, to open the chat at it. */
  onSelect: (conversation: Conversation, messageId?: string) => void;
  conversations: Conversation[];
  /** `knownAtStart`: ids on screen when the read started, to tell a chat
   *  that appeared during the read from one that no longer exists. */
  onConversationsLoaded: (conversations: Conversation[], knownAtStart: ReadonlySet<string>) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  /** Changes when the user asks to refresh: that read covers the whole list. */
  fullReadToken?: number;
  /** Start with the agent filter on the open, unassigned conversations. */
  initialUnassignedOpen?: boolean;
  /** Changes when the pending-replies reminder is opened: shows that filter. */
  pendingFilterToken?: number;
}

// The list used to show a green/amber status dot (open/pending) next
// to every row — advisors reported it as confusing ("what does the
// color mean?"). Simplified to a single WhatsApp-style signal: the
// unread-count badge is the only thing that shows, and only when
// there's something unread. `ConversationStatus` (open/pending/closed)
// still exists and still drives the explicit status control inside an
// open thread (message-thread.tsx's STATUS_OPTIONS) — just not this
// passive dot.

// Conversations idle for longer than this are treated as "closed" by
// the Inbox filter below — a time-based read on the WhatsApp 24h
// session window, not the `status` column (an agent can leave a
// conversation marked "open" indefinitely; this filter is about
// staleness, not the manual status).
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

function isStale(conversation: Conversation): boolean {
  if (!conversation.last_message_at) return false;
  return Date.now() - new Date(conversation.last_message_at).getTime() > STALE_AFTER_MS;
}

/** Sort key for the WhatsApp-style "latest activity first" order. */
function activityTime(conversation: Conversation): number {
  return conversation.last_message_at ? new Date(conversation.last_message_at).getTime() : 0;
}

type InboxFilter = "all" | "pending" | "unread" | "stale";

/**
 * Search matching for the phone field is digit-only so "123 456 789"
 * and "123456789" match the same contact regardless of how either side
 * is spaced/punctuated — advisors were typing the spaced format WhatsApp
 * itself displays and getting no results because the stored phone has
 * no spaces.
 */
function toDigits(value: string): string {
  return value.replace(/[^\d]/g, "");
}

/**
 * WhatsApp-style ultra-short relative time ("ahora", "5 min", "2 h",
 * "ayer", "3 d") — embedded only. The full date-fns sentence
 * ("hace alrededor de 6 horas") was long enough to push the row wider
 * than the phone screen, clipping the text at the device edge instead
 * of wrapping or truncating cleanly. Short, fixed-width-ish tokens
 * like this sidestep that regardless of the exact flex behavior.
 */
function formatShortTimeAgo(date: Date): string {
  const diffMin = Math.floor((Date.now() - date.getTime()) / 60000);
  if (diffMin < 1) return "ahora";
  if (diffMin < 60) return `${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "ayer";
  if (diffDays < 7) return `${diffDays} d`;
  return new Intl.DateTimeFormat("es", { day: "2-digit", month: "2-digit" }).format(date);
}

/** Rows drawn at first, and added each time the end of the list is near. */
const ROWS_PER_STEP = 60;

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
  fullReadToken = 0,
  initialUnassignedOpen = false,
  pendingFilterToken = 0,
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  const { user, isAgent, accountRole } = useAuth();
  // Etiqueta "📞 Llamar 10:00" (flujo de fin de semana, lib/finde-llamada):
  // llamadas de hoy aún sin hacer. Sin FINDE_LLAMADA no consulta más.
  const { llamadas: llamadasHoy } = useLlamadasHoy();
  const llamadaPorConversacion = useMemo(() => {
    const m = new Map<string, string>();
    for (const l of llamadasHoy) {
      if (l.estado !== "llamado") m.set(l.conversation_id, l.hora);
    }
    return m;
  }, [llamadasHoy]);
  // Canal filter (Todas / WhatsApp / Meta): every role except the Asesor,
  // who only ever works WhatsApp chats (lib/channels/types).
  const showChannelFilter = isRoleAllowedSocialChats(accountRole);
  const [channelFilter, setChannelFilter] = useState<InboxChannelFilter>("all");
  const activeChannelFilter: InboxChannelFilter = showChannelFilter ? channelFilter : "all";
  const CHANNEL_FILTER_OPTIONS: { label: string; hint?: string; value: InboxChannelFilter }[] = useMemo(() => [
    { label: t("channelAll"), value: "all" },
    { label: t("channelWhatsapp"), value: "whatsapp" },
    { label: t("channelMeta"), hint: t("channelMetaHint"), value: "meta" },
  ], [t]);

  const [filter, setFilter] = useState<InboxFilter>("all");
  const pendingIds = usePendingReplyIds(conversations, user?.id, resyncToken);
  // Someone without assigned chats (a supervisor) has no use for it.
  const showPendingFilter = isAgent || filter === "pending" || !!pendingIds?.size;

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    ...(showPendingFilter ? [{ label: t("filterPending"), value: "pending" as const }] : []),
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterClosed"), value: "stale" },
  ], [t, showPendingFilter]);

  // Counts for the embedded filter chips — always computed from the
  // full, unfiltered list so a chip's number doesn't shift or disappear
  // depending on which OTHER chip happens to be active right now.
  const filterCounts: Record<InboxFilter, number> = useMemo(() => ({
    all: conversations.length,
    pending: conversations.filter((c) => pendingIds?.has(c.id)).length,
    unread: conversations.filter((c) => c.unread_count > 0).length,
    stale: conversations.filter(isStale).length,
  }), [conversations, pendingIds]);

  // Only ever true inside the Android wrapper (see message-composer.tsx
  // for the same pattern) — gives the list a more phone-native, card-y
  // look there without changing anything on the real website.
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    setEmbedded(isEmbeddedApp());
  }, []);

  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Per-agent conversation pins (migration 063) — personal, not shared:
  // keyed by conversation_id -> pinned_at (ISO string) so pinned rows can
  // be sorted most-recently-pinned-first, same as WhatsApp. RLS already
  // scopes `conversation_pins` rows to `user_id = auth.uid()`, so this
  // fetch never needs an explicit .eq('user_id', ...) filter for
  // correctness — it's included anyway, matching the write side below.
  const [pinnedAt, setPinnedAt] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!user?.id) return;
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("conversation_pins")
        .select("conversation_id, pinned_at")
        .eq("user_id", user.id);
      if (!cancelled && data) {
        setPinnedAt(
          new Map(data.map((p) => [p.conversation_id as string, p.pinned_at as string]))
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const handleTogglePin = useCallback(
    async (convId: string) => {
      if (!user?.id) return;
      const supabase = createClient();

      if (pinnedAt.has(convId)) {
        const previous = pinnedAt.get(convId)!;
        setPinnedAt((prev) => {
          const next = new Map(prev);
          next.delete(convId);
          return next;
        });
        const { error } = await supabase
          .from("conversation_pins")
          .delete()
          .eq("user_id", user.id)
          .eq("conversation_id", convId);
        if (error) {
          console.error("Failed to unpin conversation:", error);
          // Roll back the optimistic removal.
          setPinnedAt((prev) => new Map(prev).set(convId, previous));
          toast.error(t("unpinFailed"));
        }
        return;
      }

      if (pinnedAt.size >= MAX_PINNED_CONVERSATIONS) {
        toast.error(t("pinLimitReached", { max: MAX_PINNED_CONVERSATIONS }));
        return;
      }

      const now = new Date().toISOString();
      setPinnedAt((prev) => new Map(prev).set(convId, now));
      const { error } = await supabase
        .from("conversation_pins")
        .insert({ user_id: user.id, conversation_id: convId, pinned_at: now });
      if (error) {
        console.error("Failed to pin conversation:", error);
        setPinnedAt((prev) => {
          const next = new Map(prev);
          next.delete(convId);
          return next;
        });
        // The DB trigger enforces the same 3-pin cap server-side (a second
        // tab/device could have pinned one in the meantime) — surface that
        // race with the same message as the client-side check above.
        toast.error(t("pinLimitReached", { max: MAX_PINNED_CONVERSATIONS }));
      }
    },
    [user, pinnedAt, t]
  );

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  const conversationsRef = useRef(conversations);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
    onConversationsLoadedRef.current = onConversationsLoaded;
    conversationsRef.current = conversations;
  });

  // Whether a list was already handed to the parent: a refetch that fails
  // midway must not replace it with fewer rows.
  const hasLoadedListRef = useRef(false);
  // What the last reads covered, so a resync asks only for what changed.
  const listReadRef = useRef<ListReadState | null>(null);
  // The refresh button drops that, so the read below covers the whole list.
  // Declared before the fetch effect: both run on the same bump, in order.
  useEffect(() => {
    listReadRef.current = null;
  }, [fullReadToken]);
  // Only roles that see every chat can skip the full read, see changesSince.
  const canLoseChatsRef = useRef(true);
  useEffect(() => {
    canLoseChatsRef.current =
      !accountRole || accountRole === "agent" || accountRole === "community_manager";
  }, [accountRole]);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    const knownAtStart = new Set(conversationsRef.current.map((c) => c.id));

    (async () => {
      // First load: the most recent chats first, so the list shows in a
      // second while the full read (below) continues. Merged like any
      // read; the full one replaces it when it lands.
      if (!hasLoadedListRef.current) {
        const { data: recent, error: recentErr } = await supabase
          .from("conversations")
          .select(CONVERSATION_SELECT)
          .order("last_message_at", { ascending: false, nullsFirst: false })
          .limit(RECENT_FIRST);
        if (cancelled) return;
        if (!recentErr && recent && recent.length) {
          onConversationsLoadedRef.current(normalizeConversations(recent), knownAtStart);
          setLoading(false);
        }
      }

      // Coming back to the tab or a reconnect only reads the chats changed
      // since the last read, not the whole list again.
      const since = changesSince(listReadRef.current, {
        canLoseChats: canLoseChatsRef.current,
        now: Date.now(),
      });

      // Paged by id, not by last_message_at: a chat receiving a message
      // while this runs would jump to a page already read and be lost. The
      // on-screen order doesn't come from here, see `sorted` below.
      const { rows, error } = await fetchAllById(
        (afterId, pageSize) => {
          let query = supabase.from("conversations").select(CONVERSATION_SELECT);
          if (since) query = query.gte("updated_at", since);
          if (afterId) query = query.gt("id", afterId);
          return query.order("id").limit(pageSize);
        },
        { isCancelled: () => cancelled },
      );

      if (cancelled) return;

      if (error) {
        // Supabase errors have non-enumerable properties — log fields explicitly
        console.error("Failed to fetch conversations:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        // A first load keeps whatever pages arrived, better than an empty
        // list; a refetch keeps the list already on screen.
        if (rows.length === 0 || hasLoadedListRef.current) {
          // Nothing, or only the first 100 (quick load), on screen: say so.
          if (!hasLoadedListRef.current) toast.error(tRef.current("loadPartialFailed"));
          setLoading(false);
          return;
        }
        toast.error(tRef.current("loadPartialFailed"));
      }

      hasLoadedListRef.current = true;
      if (!error) {
        listReadRef.current = {
          fullReadAt: since && listReadRef.current ? listReadRef.current.fullReadAt : Date.now(),
          latestUpdatedAt: latestUpdate(rows, listReadRef.current?.latestUpdatedAt),
        };
      }
      // A changes-only read says nothing about the chats it doesn't bring:
      // with no known ids, the merge keeps them all.
      onConversationsLoadedRef.current(
        normalizeConversations(rows),
        since ? new Set<string>() : knownAtStart,
      );
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus — catches
    // up on any events sent while the WS was disconnected or throttled.
  }, [resyncToken]);

  // Tag definitions for the filter picker — loaded up front so labels/
  // colours stay stable regardless of which conversations happen to be
  // loaded, and reloaded whenever a tag is created/deleted elsewhere on
  // the page (TAGS_CHANGED_EVENT — e.g. an advisor's new personal tag
  // from the contact panel), so it shows up here without a reload.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    const load = async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (cancelled || !data) return;
      // Difusiones tags (migration 091) never show in the inbox.
      const loaded = withoutBroadcastTags(data as Tag[]);
      setTags(loaded);
      // Drop a deleted tag from an active filter.
      const ids = new Set(loaded.map((t) => t.id));
      setSelectedTagIds((prev) =>
        prev.every((id) => ids.has(id)) ? prev : prev.filter((id) => ids.has(id)),
      );
    };
    void load();
    window.addEventListener(TAGS_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(TAGS_CHANGED_EVENT, load);
    };
  }, []);

  // Team members for the "assigned agent" filter (web only, see the
  // dropdown below) and for showing who's handling each row inline.
  // Same query message-thread.tsx already runs for its own "Asignar"
  // dropdown — RLS bounds this to whatever the current user is allowed
  // to see.
  const [agents, setAgents] = useState<Profile[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    initialUnassignedOpen ? UNASSIGNED_OPEN_AGENT : null
  );

  // The reminder was opened: show exactly the chats it counted, so whatever
  // else was narrowing the list goes too.
  const [appliedPendingToken, setAppliedPendingToken] = useState(0);
  if (appliedPendingToken !== pendingFilterToken) {
    setAppliedPendingToken(pendingFilterToken);
    setFilter("pending");
    setSearch("");
    setChannelFilter("all");
    setSelectedTagIds([]);
    setSelectedCompany(null);
    setSelectedAgentId(null);
  }
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from("profiles")
        .select("*")
        .order("full_name");
      if (!cancelled) {
        if (error) console.error("Failed to fetch agents:", error);
        else setAgents((data as Profile[]) ?? []);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Any change takes the filter that came from `?asesor=` off the URL too, so
  // a refresh doesn't bring it back. History API instead of the router: no
  // navigation, and `?c=` stays as it is.
  const changeAgentFilter = useCallback((next: string | null) => {
    setSelectedAgentId(next);
    const url = new URL(window.location.href);
    if (!url.searchParams.has("asesor")) return;
    url.searchParams.delete("asesor");
    window.history.replaceState(null, "", url.pathname + url.search);
  }, []);

  const agentsById = useMemo(() => {
    const m = new Map<string, Profile>();
    for (const a of agents) m.set(a.user_id, a);
    return m;
  }, [agents]);

  // The "Asesor" filter only lists Asesores (account_role = 'agent') —
  // admins, gerencia, ATC etc. aren't the ones handling chats, so they'd
  // just be noise. agentsById above keeps everyone so row badges still
  // show whoever a conversation is assigned to.
  const [agentSearch, setAgentSearch] = useState("");
  const asesores = useMemo(
    () => agents.filter((a) => a.account_role === "agent"),
    [agents]
  );
  const filteredAsesores = useMemo(() => {
    const q = agentSearch.trim().toLowerCase();
    if (!q) return asesores;
    return asesores.filter((a) => (a.full_name ?? "").toLowerCase().includes(q));
  }, [asesores, agentSearch]);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  // Long enough to also search inside the messages (the "Mensajes" section).
  const messageQuery = search.trim();
  const searchingMessages = messageQuery.length >= MESSAGE_SEARCH_MIN;

  // Every filter but the search box.
  const inFilters = useMemo(() => {
    let result = conversations;

    if (activeChannelFilter !== "all") {
      result = result.filter((c) =>
        matchesChannelFilter(c.channel ? c : c.contact, activeChannelFilter)
      );
    }

    if (filter === "pending") {
      result = result.filter((c) => pendingIds?.has(c.id));
    } else if (filter === "unread") {
      result = result.filter((c) => c.unread_count > 0);
    } else if (filter === "stale") {
      result = result.filter(isStale);
    }

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (selectedAgentId === UNASSIGNED_AGENT) {
      result = result.filter((c) => !c.assigned_agent_id);
    } else if (selectedAgentId === UNASSIGNED_OPEN_AGENT) {
      result = result.filter((c) => !c.assigned_agent_id && c.status !== "closed");
    } else if (selectedAgentId) {
      result = result.filter((c) => c.assigned_agent_id === selectedAgentId);
    }

    return result;
  }, [conversations, activeChannelFilter, filter, pendingIds, selectedTagIds, selectedCompany, selectedAgentId]);

  const filtered = useMemo(() => {
    if (!search.trim()) return inFilters;
    const q = search.trim().toLowerCase();
    const qDigits = toDigits(search);
    return inFilters.filter((c) => {
      const nameMatches = matchesSearch(c.contact?.name ?? "", search);
      const phone = c.contact?.phone ?? "";
      const username = c.contact?.channel_username?.toLowerCase() ?? "";
      const phoneMatches = qDigits.length > 0 && toDigits(phone).includes(qDigits);
      // The last message shows up in "Mensajes" when that section is on.
      const lastMsgMatches =
        !searchingMessages && (c.last_message_text?.toLowerCase() ?? "").includes(q);
      return nameMatches || phoneMatches || lastMsgMatches || (!!username && username.includes(q.replace(/^@/, "")));
    });
  }, [inFilters, search, searchingMessages]);

  const inFiltersById = useMemo(() => new Map(inFilters.map((c) => [c.id, c])), [inFilters]);

  // Pinned conversations float to the top (most-recently-pinned first),
  // same as WhatsApp; everything else is re-sorted by latest activity on
  // every change — realtime events patch rows in place, so without this
  // a chat that just got a message (or was handed off to an advisor,
  // which bumps last_message_at) would stay wherever the initial fetch
  // put it until a reload.
  const sorted = useMemo(() => {
    const pinned: Conversation[] = [];
    const rest: Conversation[] = [];
    for (const c of filtered) {
      (pinnedAt.has(c.id) ? pinned : rest).push(c);
    }
    pinned.sort(
      (a, b) => new Date(pinnedAt.get(b.id)!).getTime() - new Date(pinnedAt.get(a.id)!).getTime()
    );
    rest.sort((a, b) => activityTime(b) - activityTime(a));
    return [...pinned, ...rest];
  }, [filtered, pinnedAt]);

  // Only the first rows are drawn, more as the list is scrolled: drawing the
  // 2000+ chats at once froze the page each time the search was cleared.
  // Back to the first ones whenever the search or a filter changes.
  const [visibleRows, setVisibleRows] = useState(ROWS_PER_STEP);
  const filterKey = JSON.stringify([
    search, filter, activeChannelFilter, selectedTagIds, selectedCompany, selectedAgentId,
  ]);
  const [rowsFilterKey, setRowsFilterKey] = useState(filterKey);
  if (rowsFilterKey !== filterKey) {
    setRowsFilterKey(filterKey);
    setVisibleRows(ROWS_PER_STEP);
  }
  const hasMoreRows = sorted.length > visibleRows;
  const moreRowsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = moreRowsRef.current;
    if (!el) return;
    // Re-created after each step, so it fires again if the end is still near.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisibleRows((n) => n + ROWS_PER_STEP);
      },
      { root: el.closest("[data-slot=scroll-area-viewport]"), rootMargin: "800px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMoreRows, visibleRows, loading]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div
      className={cn(
        "flex h-full w-full min-w-0 flex-col lg:w-[300px] 2xl:w-[340px]",
        // The card rows below are bg-card on an otherwise near-identical
        // bg-background (both ~white in light mode) — with no canvas
        // behind them a "card" has nothing to contrast against and reads
        // as flat/unstyled. A visibly darker muted canvas here is what
        // makes the elevated white cards actually look elevated.
        "bg-inbox-canvas"
      )}
    >
      {/* Search + Filter */}
      <div
        className={cn(
          "min-w-0 space-y-2 p-3",
          embedded && "space-y-3 border-b border-border bg-card pb-3 pt-5"
        )}
      >
        <div className="relative min-w-0">
          <Search
            className={cn(
              "absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground",
              embedded && "left-4 h-[18px] w-[18px]"
            )}
          />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder")}
            className={cn(
              "h-11 rounded-2xl border-transparent bg-card pl-9 text-sm text-foreground shadow-sm placeholder-muted-foreground focus:border-primary/50",
              embedded && "h-12 rounded-full bg-muted/80 pl-11 text-[15px]",
              search && "pr-10"
            )}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label={t("clearSearch")}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* WhatsApp-style scrollable filter chips — embedded only. The
            desktop dropdown below stays untouched for the website. */}
        {embedded && (
          <div className="-mx-3 min-w-0 flex gap-2 overflow-x-auto px-3 pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {FILTER_OPTIONS.map((opt) => {
              const isActiveFilter = filter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors",
                    isActiveFilter
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "bg-muted text-muted-foreground active:bg-muted/70"
                  )}
                >
                  {opt.label}
                  <span
                    className={cn(
                      "ml-1.5 tabular-nums",
                      isActiveFilter ? "text-primary-foreground/80" : "text-muted-foreground/70"
                    )}
                  >
                    {filterCounts[opt.value]}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1">
          {/* Replaced by the chip row above when embedded — the tags/
              company filters just below stay available either way. */}
          <DropdownMenu>
            <DropdownMenuTrigger className={cn("inline-flex items-center justify-center h-8 gap-1 px-3 text-xs font-medium text-muted-foreground hover:text-foreground rounded-full bg-card shadow-sm hover:bg-card/70", embedded && "hidden")}>
                {activeFilter?.label ?? t("filterAll")}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover"
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm",
                    filter === opt.value
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {showChannelFilter && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-8 gap-1 px-3 text-xs font-medium rounded-full",
                  embedded ? "hover:bg-muted" : "bg-card shadow-sm hover:bg-card/70",
                  channelFilter !== "all"
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">
                  {channelFilter === "all"
                    ? t("channel")
                    : CHANNEL_FILTER_OPTIONS.find((o) => o.value === channelFilter)?.label}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="w-56 border-border bg-popover"
              >
                {CHANNEL_FILTER_OPTIONS.map((opt) => (
                  <DropdownMenuItem
                    key={opt.value}
                    onClick={() => setChannelFilter(opt.value)}
                    className={cn(
                      "text-sm",
                      channelFilter === opt.value
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="flex flex-col">
                      <span>{opt.label}</span>
                      {opt.hint && (
                        <span className="text-xs text-muted-foreground">{opt.hint}</span>
                      )}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex items-center justify-center h-8 gap-1 px-3 text-xs font-medium rounded-full",
                  embedded ? "hover:bg-muted" : "bg-card shadow-sm hover:bg-card/70",
                  selectedTagIds.length > 0
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("tags")}
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-popover-foreground"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-8 gap-1 px-3 text-xs font-medium rounded-full",
                  embedded ? "hover:bg-muted" : "bg-card shadow-sm hover:bg-card/70",
                  selectedCompany
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">{selectedCompany ?? t("company")}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm",
                    selectedCompany === null
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("allCompanies")}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm",
                      selectedCompany === co
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* The dropdown below isn't shown here, and this filter comes
              from a link: without this chip it couldn't be removed. */}
          {selectedAgentId === UNASSIGNED_OPEN_AGENT && (embedded || isAgent || asesores.length === 0) && (
            <button
              type="button"
              onClick={() => changeAgentFilter(null)}
              aria-label={t("clearUnassignedOpen")}
              className="inline-flex h-8 items-center justify-center gap-1 rounded-full bg-card px-3 text-xs font-medium text-primary shadow-sm hover:bg-card/70"
            >
              <span className="truncate">{t("unassignedOpen")}</span>
              <X className="h-3 w-3 shrink-0" />
            </button>
          )}

          {/* Web only, per product ask — the embedded app's filter row is
              already the WhatsApp-style chip strip above and doesn't have
              room for a fourth control. Hidden for Asesor (agent):
              can_view_conversation (migration 039) already scopes their
              conversation list to only their own, so this filter can
              never do anything for them — it would just expose every
              other teammate's name for no functional reason. */}
          {!embedded && !isAgent && asesores.length > 0 && (
            <DropdownMenu onOpenChange={(open) => { if (!open) setAgentSearch(""); }}>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-8 gap-1 px-3 text-xs font-medium rounded-full",
                  embedded ? "hover:bg-muted" : "bg-card shadow-sm hover:bg-card/70",
                  selectedAgentId
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">
                  {selectedAgentId === UNASSIGNED_AGENT
                    ? t("unassigned")
                    : selectedAgentId === UNASSIGNED_OPEN_AGENT
                    ? t("unassignedOpen")
                    : (agentsById.get(selectedAgentId ?? "")?.full_name ?? t("agent"))}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-72 w-56 border-border bg-popover"
              >
                <div className="relative p-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={agentSearch}
                    onChange={(e) => setAgentSearch(e.target.value)}
                    // Keep the menu's typeahead / arrow-key handling from
                    // stealing keystrokes meant for the search box.
                    onKeyDown={(e) => e.stopPropagation()}
                    placeholder={t("searchAgents")}
                    className="h-8 pl-7 text-sm"
                    autoFocus
                  />
                </div>
                <DropdownMenuItem
                  onClick={() => changeAgentFilter(null)}
                  className={cn(
                    "text-sm",
                    selectedAgentId === null
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("allAgents")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => changeAgentFilter(UNASSIGNED_AGENT)}
                  className={cn(
                    "text-sm",
                    selectedAgentId === UNASSIGNED_AGENT
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("unassigned")}
                </DropdownMenuItem>
                {filteredAsesores.map((a) => (
                  <DropdownMenuItem
                    key={a.user_id}
                    onClick={() => changeAgentFilter(a.user_id)}
                    className={cn(
                      "text-sm",
                      selectedAgentId === a.user_id
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{a.full_name}</span>
                  </DropdownMenuItem>
                ))}
                {filteredAsesores.length === 0 && (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">
                    {t("noAgentsFound")}
                  </p>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t("clearAll")}
            </button>
          </div>
        )}
      </div>

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      <ScrollArea
        className={cn(
          // The real root cause: as a flex item, ScrollArea's Root
          // defaults to min-width:auto, refusing to shrink below its
          // content's natural width — that demand pushed the whole
          // list wider than the screen (search bar and chips included,
          // since they share this same flex-col parent). min-w-0 lets
          // it actually shrink to the space it's given, which is what
          // keeps both side margins intact like Notificaciones already
          // has.
          "min-h-0 min-w-0 flex-1",
          // @base-ui/react's ScrollArea Viewport hardcodes
          // `style={{ overflow: 'scroll' }}` on BOTH axes as a library
          // default (it's not something our own className controls) —
          // if a row ever computes even a hair wider than the screen,
          // instead of clipping it just becomes reachable by swiping
          // right, which nobody does on a chat list, so it looks like
          // missing/cut-off text. `!` (important) is required to beat
          // that inline style's specificity; targeted at the Viewport
          // via its own data-slot so this can't affect anything else.
          embedded && "[&_[data-slot=scroll-area-viewport]]:overflow-x-hidden!"
        )}
      >
        {loading || (filter === "pending" && !pendingIds) ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : sorted.length === 0 && !searchingMessages ? (
          <div className="px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">{t("noConversations")}</p>
          </div>
        ) : (
          <div className={cn("flex flex-col gap-2", embedded ? "p-3" : "px-3 pb-3")}>
            {searchingMessages && sorted.length > 0 && (
              <h3 className="px-1 pt-1 text-xs font-semibold text-primary">{t("chatsSection")}</h3>
            )}
            {sorted.slice(0, visibleRows).map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                t={t}
                embedded={embedded}
                isPinned={pinnedAt.has(conv.id)}
                highlight={messageQuery}
                userId={user?.id}
                onTogglePin={handleTogglePin}
                assignedAgentName={
                  // An Asesor already knows their own chats are theirs —
                  // their rows show the contact's tags instead.
                  conv.assigned_agent_id && !(isAgent && conv.assigned_agent_id === user?.id)
                    ? (agentsById.get(conv.assigned_agent_id)?.full_name ?? null)
                    : null
                }
                badgeTags={
                  isAgent && conv.assigned_agent_id === user?.id
                    ? (conv.contact?.tags ?? NO_TAGS)
                    : NO_TAGS
                }
                llamadaHora={llamadaPorConversacion.get(conv.id) ?? null}
              />
            ))}
            {hasMoreRows && <div ref={moreRowsRef} aria-hidden className="h-px shrink-0" />}
            {searchingMessages && !hasMoreRows && (
              <MessageSearchResults
                query={messageQuery}
                conversationsById={inFiltersById}
                assignedAgentId={
                  selectedAgentId === UNASSIGNED_AGENT || selectedAgentId === UNASSIGNED_OPEN_AGENT
                    ? null
                    : selectedAgentId
                }
                onSelect={onSelect}
              />
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

/** Stable empty list so memoised rows don't see a "new" prop each render. */
const NO_TAGS: Tag[] = [];

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  t: ReturnType<typeof useTranslations>;
  embedded?: boolean;
  isPinned: boolean;
  /** What is typed in the search box, shown in bold in the row. */
  highlight: string;
  /** Whose unsent text to show ("Borrador: …"). */
  userId: string | undefined;
  onTogglePin: (conversationId: string) => void;
  /** Web only (see the render call) — null when unassigned. */
  assignedAgentName: string | null;
  /** Shown where the assignee badge would be — an Asesor's own rows. */
  badgeTags: Tag[];
  /** Llamada pendiente de hoy (flujo de fin de semana): "10:00". */
  llamadaHora: string | null;
}

/** Memoised: on a realtime update only the touched row re-renders, not
 *  the whole list (noticeable with many chats on modest phones). */
const ConversationItem = memo(function ConversationItem({
  conversation,
  isActive,
  onSelect,
  t,
  embedded = false,
  isPinned,
  highlight,
  userId,
  onTogglePin,
  assignedAgentName,
  badgeTags,
  llamadaHora,
}: ConversationItemProps) {
  const contact = conversation.contact;
  // The open chat already shows it in the text box.
  const [draftText] = useDraft(userId, conversation.id);
  const draft = isActive ? "" : draftText.trim();
  const displayName =
    contact?.name || contact?.phone || contact?.whatsapp_user_id || t("unknown");
  const initials = displayName.charAt(0).toUpperCase();

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  // Row switched from <button> to <div role="button"> (below) specifically
  // so this pin toggle can be a real nested <button> — a <button> inside a
  // <button> is invalid HTML and unreliable across browsers for click
  // targeting. Keyboard activation (Enter/Space) for the row itself is
  // handled by handleKeyDown below.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect(conversation);
      }
    },
    [onSelect, conversation]
  );

  const handlePinClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onTogglePin(conversation.id);
    },
    [onTogglePin, conversation.id]
  );

  // date-fns defaults to English with no locale option — fine for the
  // website (untouched here). Inside the app it used the full Spanish
  // sentence, which was long enough to overflow the row — see
  // formatShortTimeAgo above.
  const timeAgo = conversation.last_message_at
    ? embedded
      ? formatShortTimeAgo(new Date(conversation.last_message_at))
      : formatDistanceToNow(new Date(conversation.last_message_at), {
          addSuffix: false,
        })
    : "";

  const avatarSize = embedded ? "h-12 w-12" : "h-10 w-10";
  const hasUnread = conversation.unread_count > 0;

  // WhatsApp-style manual unread toggle — right click on desktop, long
  // press on mobile (ContextMenu below handles both natively). Writes
  // straight to `conversations.unread_count`, same as message-thread.tsx's
  // reset-to-0 on open; the realtime UPDATE this triggers is what actually
  // syncs the badge back into inbox/page.tsx's list state, not a local
  // optimistic update here.
  const [tagsOpen, setTagsOpen] = useState(false);

  const handleToggleUnread = useCallback(async () => {
    const supabase = createClient();
    const { error } = await supabase
      .from("conversations")
      .update({ unread_count: hasUnread ? 0 : 1 })
      .eq("id", conversation.id);
    if (error) {
      console.error("Failed to toggle unread state:", error);
      toast.error(t("markUnreadFailed"));
    }
  }, [conversation.id, hasUnread, t]);

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            role="button"
            tabIndex={0}
            onClick={handleClick}
            onKeyDown={handleKeyDown}
            className={cn(
              "flex w-full min-w-0 cursor-pointer items-start gap-3 text-left transition-colors",
              // The list isn't virtualized and can reach thousands of rows:
              // skip the rendering work of the ones off screen.
              "[content-visibility:auto] [contain-intrinsic-size:auto_76px]",
              embedded
                ? cn(
                    "min-h-[68px] rounded-2xl border p-3.5 shadow-md active:shadow-sm",
                    isActive
                      ? "border-primary/40 bg-primary/5"
                      : hasUnread
                        // Same accent as the unread badge/dot below, just at a
                        // much lower opacity — makes an unread row readable at
                        // a glance instead of only via the small dot.
                        ? "border-primary/20 bg-primary/[0.06] active:bg-muted/40"
                        : "border-border/40 bg-card active:bg-muted/40"
                  )
                : cn(
                    "rounded-2xl px-3 py-3 transition-shadow",
                    isActive
                      ? "bg-card shadow-md ring-2 ring-primary"
                      : "bg-inbox-row hover:bg-card hover:shadow-sm"
                  )
            )}
          />
        }
      >
      {/* Avatar — with the network's mark in the corner. */}
      <div className="relative shrink-0">
      <div
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full text-sm font-medium",
          avatarSize,
          "font-semibold"
        )}
        style={contact?.avatar_url ? undefined : avatarTintStyle(contact?.id ?? displayName)}
      >
        {contact?.avatar_url ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            loading="lazy"
            decoding="async"
            className={cn("rounded-full object-cover", avatarSize)}
          />
        ) : (
          initials
        )}
      </div>
        <ChannelIcon
          channel={channelOf(conversation.channel ? conversation : contact)}
          size={embedded ? 18 : 16}
          className="absolute -right-0.5 -bottom-0.5 ring-2 ring-card"
        />
      </div>

      {/* Content — overflow-hidden on this and both inner rows is a
          hard backstop: min-w-0/truncate on the individual name and
          message spans should already be enough, but this guarantees
          neither row can ever force its own box wider than what the
          flex layout allocated it, whatever the exact cause was. */}
      <div className="min-w-0 flex-1 overflow-hidden">
        <div className="flex items-center justify-between gap-2 overflow-hidden">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <span
              className={cn(
                "min-w-0 truncate text-foreground",
                embedded ? "text-[15px] font-semibold" : "text-sm font-medium"
              )}
            >
              {highlight ? (
                <HighlightedText parts={highlightParts(displayName, highlight)} />
              ) : (
                displayName
              )}
            </span>
          </div>
          <span className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={handlePinClick}
              aria-label={isPinned ? t("unpin") : t("pin")}
              title={isPinned ? t("unpin") : t("pin")}
              className={cn(
                "rounded-full p-0.5 transition-colors",
                isPinned
                  ? "text-primary"
                  : "text-muted-foreground/40 hover:text-muted-foreground"
              )}
            >
              <Pin
                className={cn("h-3 w-3", isPinned && "fill-current")}
              />
            </button>
            <span
              className={cn(
                "whitespace-nowrap leading-none text-muted-foreground",
                embedded ? "text-[11px] text-muted-foreground/70" : "text-[10px]"
              )}
            >
              {timeAgo}
            </span>
          </span>
        </div>
        <div className={cn("flex items-center justify-between gap-2 overflow-hidden", embedded ? "mt-1" : "mt-0.5")}>
          <p
            className={cn(
              "min-w-0 truncate text-muted-foreground",
              embedded ? "text-[13px] text-muted-foreground/80" : "text-xs"
            )}
          >
            {draft && !highlight ? (
              <>
                <span className="font-semibold text-destructive">{t("draft")}</span> {draft}
              </>
            ) : highlight && conversation.last_message_text ? (
              <HighlightedText
                parts={snippetParts(
                  { content_text: conversation.last_message_text, transcript: null },
                  highlight,
                )}
              />
            ) : (
              conversation.last_message_text || t("noMessagesYet")
            )}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasUnread && (
              <span
                className={cn(
                  "flex items-center justify-center rounded-full bg-primary font-bold text-primary-foreground",
                  // A touch bigger and a light ring (matching the card
                  // background) so it reads as a distinct badge instead
                  // of blending into the timestamp/status-dot cluster —
                  // it was barely legible at the old 18px/no-border size.
                  embedded
                    ? "h-5 min-w-5 px-1.5 text-xs shadow-sm ring-2 ring-card"
                    : "h-5 min-w-5 px-1.5 text-[11px]"
                )}
              >
                {conversation.unread_count}
              </span>
            )}
          </div>
        </div>
        {/* Own row, below the name/message lines — sharing a line with
            the customer name (its original spot) squeezed it out on
            longer names. status === 'pending' is exactly the state a
            bot handoff (or a human) leaves a conversation in when it
            needs a reply — shown regardless of unread_count/
            assigned_agent_id so it reads correctly even when the
            assignee hasn't changed (see engine.ts's
            markConversationPendingHandoff). */}
        {/* Assignee, tags and "pending reply" get their own wrapping row
            below the message: next to the name they squeezed it out and
            got cut to "Derivado de Sa…". Here each shows in full. The
            assignee badge is tinted with the line's own --primary. */}
        {(assignedAgentName || badgeTags.length > 0 || conversation.status === "pending" || llamadaHora) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {llamadaHora && (
              <span
                className="inline-flex items-center rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground"
                title="Llamada programada por el cliente el fin de semana"
              >
                📞 Llamar {llamadaHora}
              </span>
            )}
            {assignedAgentName && (
              <span className="inline-flex items-center rounded-full bg-primary/20 px-2 py-0.5 text-[10px] font-semibold text-foreground">
                {assignedAgentName}
              </span>
            )}
            {badgeTags.map((tag) => (
              <span
                key={tag.id}
                className="inline-flex max-w-full items-center break-words rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: `${tag.color}20`, color: tag.color }}
              >
                {tag.name}
              </span>
            ))}
            {conversation.status === "pending" && (
              <span
                className="inline-flex items-center rounded-full bg-destructive/15 px-2 py-0.5 text-[10px] font-medium text-destructive"
                title={t("pendingReply")}
              >
                {t("pendingReply")}
              </span>
            )}
          </div>
        )}
      </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={handleToggleUnread}>
          {hasUnread ? (
            <>
              <MailOpen /> {t("markAsRead")}
            </>
          ) : (
            <>
              <Mail /> {t("markAsUnread")}
            </>
          )}
        </ContextMenuItem>
        {contact && (
          <ContextMenuItem onClick={() => setTagsOpen(true)}>
            <TagIcon /> {t("manageTags")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
      {contact && (
        <ConversationTagsDialog
          contactId={contact.id}
          open={tagsOpen}
          onOpenChange={setTagsOpen}
        />
      )}
    </ContextMenu>
  );
});
