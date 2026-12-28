"use client";

import { Suspense, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import {
  CONTACT_TAGS_CHANGED_EVENT,
  CONVERSATION_SELECT,
  normalizeConversation,
} from "@/lib/inbox/conversations";
import { mergeLoadedConversations } from "@/lib/inbox/merge-loaded-conversations";
import type { Conversation, Message, Contact, ConversationStatus, Tag } from "@/types";
import { useRealtime } from "@/hooks/use-realtime";
import { ConversationList } from "@/components/inbox/conversation-list";
import { MessageThread } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { toast } from "sonner";
import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { isEmbeddedApp } from "@/lib/mobile-app";
import { showBrowserNotification } from "@/lib/notifications/browser-push";
import { useAuth } from "@/hooks/use-auth";
import { reportInboxThreadOpen } from "@/hooks/use-mobile-thread-open";
import { triggerXlr8Sync } from "@/lib/xlr8/client";
import { canRoleSeeRow } from "@/lib/channels/types";

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = "wacrm:inbox:contact-panel-open";
/** How many chats keep their last-seen messages for an instant reopen. */
const MESSAGES_CACHE_SIZE = 20;

/**
 * One conversation with its contact joined, or null if missing, not visible
 * or the read failed. `role`: an Asesor (agent) never gets a Facebook /
 * Instagram chat, even by URL (RLS also hides them, migration 102).
 */
async function fetchConversationRow(convId: string, role: string | null): Promise<Conversation | null> {
  const { data, error } = await createClient()
    .from("conversations")
    .select(CONVERSATION_SELECT)
    .eq("id", convId)
    .maybeSingle();
  if (error) {
    // Supabase errors have non-enumerable properties — log fields
    // explicitly so the console message isn't just `{}`.
    console.error("Failed to fetch conversation:", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
    });
    return null;
  }
  if (!data) return null;
  const row = normalizeConversation(data);
  return canRoleSeeRow(role, row.channel ? row : row.contact) ? row : null;
}

// `useSearchParams` (the `?c=<id>` deep link below) requires a Suspense
// boundary or the production build bails to CSR and errors out. Thin
// wrapper supplies it; the inner component holds all the inbox state.
export default function InboxPage() {
  return (
    <Suspense fallback={null}>
      <InboxPageInner />
    </Suspense>
  );
}

function InboxPageInner() {
  const t = useTranslations("Inbox.page");
  const router = useRouter();
  const searchParams = useSearchParams();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get("c");
  const { user, accountRole } = useAuth();
  const accountRoleRef = useRef<string | null>(accountRole);
  useEffect(() => {
    accountRoleRef.current = accountRole;
  }, [accountRole]);

  // Only true inside the Android wrapper — see the root className below.
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    setEmbedded(isEmbeddedApp());
  }, []);

  // Keep xlr8 status tags fresh (background, best-effort). Deferred until
  // the browser is idle so it never competes with loading the chats
  // themselves on slow phones / networks.
  useEffect(() => {
    const run = () => void triggerXlr8Sync();
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(run, { timeout: 8000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = setTimeout(run, 4000);
    return () => clearTimeout(id);
  }, []);

  const [conversations, setConversations] = useState<Conversation[]>([]);

  // Tags edited in the contact panel show up in the list right away.
  useEffect(() => {
    const onTagsChanged = (e: Event) => {
      const { contactId, tags } = (e as CustomEvent<{ contactId: string; tags: Tag[] }>).detail;
      setConversations((prev) =>
        prev.map((c) =>
          c.contact?.id === contactId ? { ...c, contact: { ...c.contact, tags } } : c,
        ),
      );
    };
    window.addEventListener(CONTACT_TAGS_CHANGED_EVENT, onTagsChanged);
    return () => window.removeEventListener(CONTACT_TAGS_CHANGED_EVENT, onTagsChanged);
  }, []);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesCacheRef = useRef(new Map<string, Message[]>());
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);
  /** Bumped by the refresh button only: the list is then read in full. */
  const [fullReadToken, setFullReadToken] = useState(0);
  /** Bumped by clicking the open chat again while it shows no messages. */
  const [threadRetryToken, setThreadRetryToken] = useState(0);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `true` (the historical behaviour) and is restored from
   * localStorage after mount. We deliberately do NOT read localStorage in
   * the initializer: the server renders with `true`, so reading a stored
   * `false` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(true);
  // Phones / Android app: the contact panel as a slide-over (see below).
  const [mobileContactOpen, setMobileContactOpen] = useState(false);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === "true");
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT and the first-message-INSERT events both call into
  // hydrateConversation; the dedupe here keeps it at one refetch per
  // new conversation even when both events arrive within milliseconds.
  const hydratingConvIdsRef = useRef<Set<string>>(new Set());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  // Mirrors knownConvIdsRef but keeps the full row — the new-message
  // notification below needs the contact's name/phone for its body,
  // which isn't on the realtime message payload itself.
  const conversationsByIdRef = useRef<Map<string, Conversation>>(new Map());
  useEffect(() => {
    const next = new Set<string>();
    const nextById = new Map<string, Conversation>();
    for (const c of conversations) {
      next.add(c.id);
      nextById.set(c.id, c);
    }
    knownConvIdsRef.current = next;
    conversationsByIdRef.current = nextById;
  }, [conversations]);

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(async (convId: string) => {
    if (hydratingConvIdsRef.current.has(convId)) return;
    hydratingConvIdsRef.current.add(convId);
    try {
      const fetched = await fetchConversationRow(convId, accountRoleRef.current);
      if (!fetched) return;
      setConversations((prev) => {
        const existing = prev.find((c) => c.id === fetched.id);
        if (existing) {
          // Already in state — keep its fields (a realtime UPDATE may
          // have landed while the fetch was in flight and patched
          // last_message_text / unread_count to fresher values than
          // the row we just read). Only backfill `contact`, which the
          // realtime payloads never carry.
          return prev.map((c) =>
            c.id === fetched.id
              ? { ...c, contact: c.contact ?? fetched.contact }
              : c,
          );
        }
        return [fetched, ...prev];
      });
    } finally {
      hydratingConvIdsRef.current.delete(convId);
    }
  }, []);

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from("profiles")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      const { data } = await supabase
        .from("whatsapp_config")
        .select("status")
        .eq("account_id", accountId)
        .maybeSingle();

      setWhatsappConnected(data?.status === "connected");
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const newMsg = event.new;

      if (event.eventType === "INSERT") {
        const isActiveConv = activeConversation?.id === newMsg.conversation_id;
        // `unread_count` is a single column shared by every viewer, not
        // per-agent inbox state — only clear it live when the person
        // actually looking at it right now is the conversation's own
        // assigned agent (never for an unassigned lead — see MessageThread's
        // unread-reset effect). Otherwise a
        // supervisor (ATC, gerencia, jefe de línea, admin/owner) just
        // glancing at someone else's conversation would silently wipe
        // the badge the actually-assigned advisor still needs to see.
        const viewerOwnsActiveConv =
          isActiveConv &&
          !!activeConversation?.assigned_agent_id &&
          activeConversation.assigned_agent_id === user?.id;

        // Notify on inbound customer messages for any conversation that
        // isn't the one currently open — same "not looking at it right
        // now" condition the unread-count bump below already uses, so
        // the banner and the badge never disagree with each other.
        // Conversations assigned to the viewer are paged by
        // AssignedMessageNotifier (dashboard shell) instead, which also
        // covers other pages and a backgrounded tab — skip them here so
        // the assignee doesn't get the same banner twice.
        const conv = conversationsByIdRef.current.get(newMsg.conversation_id);
        const assignedToViewer =
          !!user?.id && conv?.assigned_agent_id === user?.id;
        if (newMsg.sender_type === "customer" && !isActiveConv && !assignedToViewer) {
          const contactName =
            conv?.contact?.name || conv?.contact?.phone || undefined;
          showBrowserNotification(contactName ?? t("newMessageFallbackTitle"), {
            body: newMsg.content_text || undefined,
            tag: `message-${newMsg.conversation_id}`,
            onClick: () => {
              router.replace(`/inbox?c=${newMsg.conversation_id}`, { scroll: false });
            },
          });
        }

        // Add to messages if it belongs to active conversation
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          setMessages((prev) => {
            // Avoid duplicates
            if (prev.some((m) => m.id === newMsg.id)) return prev;
            // Replace optimistic message if it exists
            const withoutOptimistic = prev.filter(
              (m) => !m.id.startsWith("temp-")
            );
            return [...withoutOptimistic, newMsg];
          });
        }

        // Update conversation list preview. We need to know *synchronously*
        // whether the conv is already in state to decide between patching
        // the preview and triggering a hydrate — see the comment on
        // knownConvIdsRef for why a closure flag inside the updater would
        // always read false here.
        if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === newMsg.conversation_id
                ? {
                    ...c,
                    last_message_text: newMsg.content_text ?? "",
                    last_message_at: newMsg.created_at,
                    unread_count: viewerOwnsActiveConv ? 0 : c.unread_count + 1,
                  }
                : c,
            ),
          );
        } else {
          // First time we're seeing this conv: the conv-INSERT event
          // hasn't landed yet, or was missed. Hydrate from the DB so
          // the row surfaces with its `contact` joined; the conv-UPDATE
          // event the webhook emits right after the message INSERT will
          // converge state when it arrives.
          hydrateConversation(newMsg.conversation_id);
        }

        // Persist the read-state server-side, not just the optimistic
        // local zero above — a genuinely new customer message just
        // landed for the conversation we're actively viewing right
        // now. Deliberately NOT the same effect that watches
        // `conversation.unread_count` in message-thread.tsx: that one
        // only fires once per conversation *open* (see its comment) so
        // it can't be re-triggered by someone else marking this same
        // conversation unread — the flag/reassignment case, not "I
        // just saw a new message," is the one that must stick.
        // Guarded on visibility for the same reason: a backgrounded
        // tab isn't "actively viewing" anything.
        if (
          viewerOwnsActiveConv &&
          newMsg.sender_type === "customer" &&
          document.visibilityState === "visible"
        ) {
          createClient()
            .from("conversations")
            .update({ unread_count: 0 })
            .eq("id", newMsg.conversation_id)
            .then(({ error }) => {
              if (error) console.error("Failed to reset unread_count:", error);
            });
        }
      }

      if (event.eventType === "UPDATE") {
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [activeConversation, hydrateConversation, router, t, user?.id]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;

      if (event.eventType === "INSERT") {
        // Prepend immediately for snappy UX so the new conv shows in the
        // list right away, then hydrate to fill in the `contact` join
        // (realtime payloads never include joins). Skip both if we
        // already have the row — that shouldn't happen normally, but
        // out-of-order delivery would have us prepending a duplicate.
        if (!knownConvIdsRef.current.has(conv.id)) {
          setConversations((prev) => {
            if (prev.some((c) => c.id === conv.id)) return prev;
            return [conv, ...prev];
          });
          hydrateConversation(conv.id);
        }
      }

      if (event.eventType === "UPDATE") {
        if (knownConvIdsRef.current.has(conv.id)) {
          // If this UPDATE is for the conv the user is currently viewing
          // AND they're the one it's assigned to, suppress the incoming
          // unread_count — a write to 0 is genuinely in flight from our
          // own reset effect, and without this it'd flicker the badge
          // back on for the ~100ms round-trip. A viewer who ISN'T the
          // assigned agent (a supervisor just glancing at someone else's
          // conversation) never issues that write, so their view must
          // take the server's real value as-is, same as any other
          // non-active conv — otherwise their local suppression would
          // itself put a stray 0 in front of them for a value that never
          // actually changed server-side.
          const isActive = activeConversation?.id === conv.id;
          const viewerOwnsThisConv =
            !!conv.assigned_agent_id && conv.assigned_agent_id === user?.id;
          setConversations((prev) =>
            prev.map((c) =>
              c.id === conv.id
                ? {
                    ...c,
                    ...conv,
                    unread_count:
                      isActive && viewerOwnsThisConv ? 0 : conv.unread_count,
                  }
                : c,
            ),
          );
        } else {
          // UPDATE arrived before the INSERT (or after a missed INSERT)
          // — fetch the row so it surfaces with its contact joined. The
          // patch contained in `conv` will already be reflected in what
          // the hydrate fetch returns.
          hydrateConversation(conv.id);
        }

        // Update active conversation if it changed
        if (activeConversation && conv.id === activeConversation.id) {
          setActiveConversation((prev) =>
            prev ? { ...prev, ...conv } : prev
          );
        }
      }
    },
    [activeConversation, hydrateConversation, user?.id]
  );

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  const { isConnected } = useRealtime({
    channelName: "inbox-realtime",
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: true,
  });

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Reads fail while an expired session can't be refreshed (PC back from
  // sleep with no network yet): read again as soon as it is. At most once a
  // minute: with the PC clock an hour ahead every new session already looks
  // expired, so each read renews it and would trigger the next read, forever.
  useEffect(() => {
    let lastReadAt = 0;
    const { data } = createClient().auth.onAuthStateChange((event) => {
      if (event !== "TOKEN_REFRESHED" || Date.now() - lastReadAt < 60_000) return;
      lastReadAt = Date.now();
      setResyncToken((n) => n + 1);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  /**
   * Manual refresh trigger for the thread-header refresh button.
   * Bumps the same resyncToken the reconnect / visibility paths use,
   * so it goes through the existing dedupe & refetch plumbing — no
   * separate code path to keep in sync.
   */
  const handleManualRefresh = useCallback(() => {
    setFullReadToken((n) => n + 1);
    setResyncToken((n) => n + 1);
  }, []);

  const activeConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeConversationIdRef.current = activeConversation?.id ?? null;
  }, [activeConversation?.id]);
  const hasMessagesRef = useRef(false);
  useEffect(() => {
    hasMessagesRef.current = messages.length > 0;
  }, [messages]);
  const userIdRef = useRef(user?.id);
  useEffect(() => {
    userIdRef.current = user?.id;
  }, [user?.id]);

  // Deep links are resolved in the `?c=` effect below, independently of the
  // list. The read takes several requests, so it's merged into what's on
  // screen instead of replacing it: realtime kept running meanwhile.
  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[], knownAtStart: ReadonlySet<string>) => {
      const activeConversationId = activeConversationIdRef.current;
      const viewerId = userIdRef.current;
      setConversations((local) =>
        mergeLoadedConversations({ local, loaded, knownAtStart, activeConversationId, viewerId }),
      );
    },
    [],
  );

  // A message picked in the list's search: the thread scrolls to it.
  const [jumpTarget, setJumpTarget] = useState<{ conversationId: string; messageId: string } | null>(null);

  const handleSelectConversation = useCallback(
    (conv: Conversation, messageId?: string) => {
      setJumpTarget(messageId ? { conversationId: conv.id, messageId } : null);
      // Re-clicking the already-active conversation must not clear its
      // messages. If it has none on screen (the read failed or is stuck),
      // the click asks for them again. The open chat is read from a ref so
      // this callback stays stable: a new one re-renders every list row.
      if (activeConversationIdRef.current === conv.id) {
        if (!hasMessagesRef.current) setThreadRetryToken((n) => n + 1);
        return;
      }
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      // Show what we already had for this chat instantly (WhatsApp-style)
      // while MessageThread refetches in the background.
      setMessages(messagesCacheRef.current.get(conv.id) ?? []);
      // Optimistically clear the unread badge for this conv. The
      // server-side reset is fired by the unread-reset effect inside
      // MessageThread (which reads activeConversation.unread_count, not
      // the list copy — so we deliberately leave that intact below to
      // keep the effect firing), and the realtime UPDATE that comes
      // back will sync to 0 again as a no-op. Zeroing the list copy
      // here means the user sees the badge disappear the instant they
      // click instead of waiting for the round-trip — and it persists
      // even if the realtime UPDATE is dropped.
      // Only when this viewer actually owns the conversation, though —
      // same guard as MessageThread's reset effect. Otherwise a
      // supervisor opening someone else's conversation would see (and
      // leave behind, since no write follows to correct it) a stale 0
      // for a badge that's still genuinely unread for the assigned
      // advisor.
      const viewerOwnsConv =
        !!conv.assigned_agent_id && conv.assigned_agent_id === user?.id;
      if (viewerOwnsConv) {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === conv.id && c.unread_count > 0
              ? { ...c, unread_count: 0 }
              : c,
          ),
        );
      }
      // Record the selection on the deep-link ref BEFORE we change the
      // URL. The router.replace below flips `deepLinkConvId`, which can
      // in turn cause ConversationList to refetch and eventually call
      // handleConversationsLoaded again. Without this line, the ref
      // still points at the previous value, the auto-select block
      // sees `ref !== deepLinkConvId`, fires a second time, and
      // clobbers the messages MessageThread just fetched.
      autoSelectedForDeepLinkRef.current = conv.id;
      // Reflect the selection in the URL so a refresh lands the user
      // back in the same thread, and so copy-paste links work. Use
      // replace() to avoid polluting browser history with every click.
      router.replace(`/inbox?c=${conv.id}`, { scroll: false });
    },
    [router, user?.id]
  );

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    router.replace("/inbox", { scroll: false });
  }, [router]);

  // `?c=` set from outside the list (landing from the Panel, a browser /
  // "derivación" notification click): open that thread NOW, from the list
  // if it's there and by id if not, so it never depends on how long the
  // list takes or whether it has that row. This is the only deep-link path:
  // list refetches (focus, reconnect) don't touch the selection, so the
  // inbox can't jump to a chat by itself. A click in the list sets the ref
  // first (handleSelectConversation), so it never lands here. Reacts to
  // `?c=` only (the other dependencies are stable): the open
  // thread is read from a ref, so the render between a click and its
  // router.replace (old `?c=`, new thread) can't reopen the old one.
  const openDeepLinkedConversation = useCallback((conv: Conversation) => {
    setActiveConversation(conv);
    setActiveContact(conv.contact ?? null);
    setMessages(messagesCacheRef.current.get(conv.id) ?? []);
    // Same optimistic unread reset as handleSelectConversation, on the list
    // copy only: activeConversation keeps its count so MessageThread's reset
    // effect still fires the server UPDATE. Only for the assigned agent.
    const viewerOwnsConv =
      !!conv.assigned_agent_id && conv.assigned_agent_id === userIdRef.current;
    const listed = viewerOwnsConv ? { ...conv, unread_count: 0 } : conv;
    setConversations((prev) =>
      prev.some((c) => c.id === conv.id)
        ? prev.map((c) => (c.id === conv.id && viewerOwnsConv ? { ...c, unread_count: 0 } : c))
        : [listed, ...prev],
    );
  }, []);

  useEffect(() => {
    if (!deepLinkConvId || autoSelectedForDeepLinkRef.current === deepLinkConvId) return;
    autoSelectedForDeepLinkRef.current = deepLinkConvId;
    if (activeConversationIdRef.current === deepLinkConvId) return;
    const known = conversationsByIdRef.current.get(deepLinkConvId);
    const match = known && canRoleSeeRow(accountRoleRef.current, known.channel ? known : known.contact) ? known : null;
    if (match) {
      openDeepLinkedConversation(match);
      return;
    }
    void (async () => {
      const row = await fetchConversationRow(deepLinkConvId, accountRoleRef.current);
      // The user clicked another chat or went back while this was loading.
      if (autoSelectedForDeepLinkRef.current !== deepLinkConvId) return;
      // Already opened meanwhile: its messages may be loaded, don't reset them.
      if (activeConversationIdRef.current === deepLinkConvId) return;
      if (row) {
        openDeepLinkedConversation(row);
        return;
      }
      toast.error(t("deepLinkFailed"));
      // Drop the bad id from the URL, so a refresh doesn't fail again. With
      // another thread open the URL goes to that one: dropping `?c=` closes it.
      const openId = activeConversationIdRef.current;
      autoSelectedForDeepLinkRef.current = openId;
      router.replace(openId ? `/inbox?c=${openId}` : "/inbox", { scroll: false });
    })();
  }, [deepLinkConvId, openDeepLinkedConversation, router, t]);

  // Mirrors handleCloseConversation's reset, but reacts to `?c=` being
  // dropped from OUTSIDE this component instead of the in-app back
  // button calling that handler directly — namely the Android wrapper's
  // hardware back button (dashboard-shell.tsx), which only has access
  // to the router, not this page's local state. Keys off an observed
  // non-null → null transition (via the ref) rather than just "is
  // currently null", so it can't fire from the transient render where a
  // just-selected conversation's URL update hasn't landed yet — at that
  // point the *previous* value was already null too, so the condition
  // below stays false until deepLinkConvId genuinely reflects the open
  // thread first.
  // `?c=` changed from outside the list (a browser / "derivación"
  // notification click, a link from another page): open that thread
  // NOW. Before, the URL changed but the selection waited for the next
  // list refetch — which comes on its own when the tab regains focus or
  // realtime reconnects after a while — so the inbox later jumped to that
  // conversation by itself, in the middle of another chat. A click in
  // the list sets the ref first (handleSelectConversation), so it never
  // lands here; a conversation not loaded yet is handled by
  // handleConversationsLoaded when it arrives.
  useEffect(() => {
    if (!deepLinkConvId || autoSelectedForDeepLinkRef.current === deepLinkConvId) return;
    const match = conversationsByIdRef.current.get(deepLinkConvId);
    if (!match) return;
    autoSelectedForDeepLinkRef.current = deepLinkConvId;
    if (activeConversation?.id === deepLinkConvId) return;
    setActiveConversation(match);
    setActiveContact(match.contact ?? null);
    setMessages(messagesCacheRef.current.get(match.id) ?? []);
  }, [deepLinkConvId, activeConversation?.id]);

  const prevDeepLinkConvIdRef = useRef(deepLinkConvId);
  useEffect(() => {
    const prev = prevDeepLinkConvIdRef.current;
    prevDeepLinkConvIdRef.current = deepLinkConvId;
    if (prev && !deepLinkConvId && activeConversation) {
      setActiveConversation(null);
      setActiveContact(null);
      setMessages([]);
      autoSelectedForDeepLinkRef.current = null;
    }
  }, [deepLinkConvId, activeConversation]);

  // `?c=` dropped while a deep link is still loading by id (no thread open
  // yet, so the effect above doesn't apply): cancels it.
  useEffect(() => {
    if (!deepLinkConvId) autoSelectedForDeepLinkRef.current = null;
  }, [deepLinkConvId]);

  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages(loaded);
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, ...updates } : m))
      );
    },
    []
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) => (prev ? { ...prev, status } : prev));
      }
    },
    [activeConversation]
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) =>
          prev
            ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
            : prev
        );
      }
    },
    [activeConversation]
  );

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;
  // Asesores (agent) only see WhatsApp chats: never Facebook / Instagram,
  // even assigned to them (RLS hides them too, migration 102).
  const visibleConversations = useMemo(
    () => conversations.filter((c) => canRoleSeeRow(accountRole, c.channel ? c : c.contact)),
    [conversations, accountRole],
  );

  // Tell the phone shell (brand header + tab bar) right away, before
  // paint, instead of letting it wait for the ?c= URL — see
  // use-mobile-thread-open.ts.
  useLayoutEffect(() => {
    reportInboxThreadOpen(hasActiveConv);
  }, [hasActiveConv]);
  useLayoutEffect(() => () => reportInboxThreadOpen(null), []);

  // Last-seen messages per chat, so reopening one shows it instantly.
  // Bounded so a long session doesn't keep every chat in memory.
  const activeConversationId = activeConversation?.id ?? null;
  useEffect(() => {
    if (!activeConversationId || messages.length === 0) return;
    const cache = messagesCacheRef.current;
    cache.delete(activeConversationId);
    cache.set(activeConversationId, messages);
    while (cache.size > MESSAGES_CACHE_SIZE) {
      cache.delete(cache.keys().next().value as string);
    }
  }, [activeConversationId, messages]);

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden bg-inbox-canvas",
        // -m-4/sm:-m-6 cancel the desktop shell's <main> padding and the
        // percentage height (+ that padding) fills <main> exactly, whatever
        // the header's height. The embedded shell's <main> has no padding
        // to cancel, so h-full just inherits its height.
        embedded ? "h-full" : "-m-4 h-[calc(100%+2rem)] sm:-m-6 sm:h-[calc(100%+3rem)]"
      )}
    >
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappConnected === false && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2">
          <WifiOff className="h-4 w-4 text-amber-400" />
          <p className="text-xs text-amber-400">
            {t("whatsappNotConnected")}
          </p>
        </div>
      )}

      {/* Desktop: the thread and the contact panel float as rounded
          cards on the inbox canvas ("tarjetas suaves"); phones keep the
          edge-to-edge single pane. */}
      <div className={cn("flex flex-1 overflow-hidden", !embedded && "lg:gap-3 lg:py-3 lg:pr-3")}>
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+.

            `min-w-0` is load-bearing, same reasoning as the thread
            panel below (issue #165): as a flex item of the row above,
            this wrapper's automatic min-width otherwise falls back to
            the min-content size of its subtree. ConversationList's own
            root — and the search/chips rows inside it — already carry
            min-w-0 (see the three rounds of fixes in
            conversation-list.tsx: 5b3e577, b039599, ff6b5ab), but that
            doesn't reliably bubble up through an ancestor flex item
            that itself lacks min-w-0 — this wrapper was the one
            remaining link in the chain still defaulting to
            min-width:auto, which is what kept forcing the embedded
            search bar and scrollable filter chips wider than the
            screen instead of letting them shrink/scroll internally. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex",
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={visibleConversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
            fullReadToken={fullReadToken}
            initialUnassignedOpen={searchParams.get("asesor") === "sin-asignar"}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex",
            hasActiveConv ? "flex" : "hidden lg:flex",
            !embedded &&
              "lg:overflow-hidden lg:rounded-3xl lg:shadow-[0_8px_30px_rgb(0_0_0/0.08)]",
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            jumpTarget={jumpTarget}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onBack={handleCloseConversation}
            resyncToken={resyncToken + threadRetryToken}
            onRefresh={handleManualRefresh}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            onOpenContactMobile={() => setMobileContactOpen(true)}
          />
        </div>

        {/* Right panel: Contact sidebar — wide screens (2xl+) only, and only
            when the agent hasn't collapsed it via the thread-header toggle
            (#258). Below 2xl (laptops, phones) it would squeeze the thread,
            so the Sheet below shows it on demand instead. */}
        {contactPanelOpen && (
          <div className="hidden overflow-hidden rounded-3xl shadow-[0_1px_3px_rgb(0_0_0/0.06)] 2xl:block">
            <ContactSidebar contact={activeContact} conversationId={activeConversation?.id ?? null} />
          </div>
        )}

        {/* Below 2xl (laptops, phones, the Android app) the side panel never
            shows inline — the thread header's contact button opens it here
            instead, so advisors can tag contacts and add notes anywhere. */}
        <Sheet open={mobileContactOpen} onOpenChange={setMobileContactOpen}>
          <SheetContent side="right" className="w-auto max-w-[90vw] gap-0 p-0 2xl:hidden">
            <SheetTitle className="sr-only">
              {activeContact?.name || activeContact?.phone || ""}
            </SheetTitle>
            <ContactSidebar contact={activeContact} conversationId={activeConversation?.id ?? null} />
          </SheetContent>
        </Sheet>
      </div>
    </div>
  );
}
