'use client';

import { Fragment, memo, useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { createClient } from '@/lib/supabase/client';
import { assignConversation } from '@/lib/conversations/assign';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { usePresence } from '@/hooks/use-presence';
import { PresenceDot } from '@/components/presence/presence-dot';
import { presenceLabel } from '@/lib/presence';
import { cn } from '@/lib/utils';
import { avatarTintStyle } from '@/lib/inbox/avatar-tint';
import type {
  Conversation,
  Message,
  MessageReaction,
  Contact,
  ConversationStatus,
  MessageTemplate,
  Profile,
  InteractiveMessagePayload,
} from '@/types';
import {
  MessageSquare,
  ChevronDown,
  UserPlus,
  Check,
  Clock,
  ArrowLeft,
  RefreshCw,
  PanelRightOpen,
  PanelRightClose,
  Paperclip,
  MoreVertical,
  ArrowRightLeft,
  Phone,
} from 'lucide-react';
import { format, isToday, isYesterday, differenceInHours } from 'date-fns';
import { es } from 'date-fns/locale';
import { useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { isEmbeddedApp } from '@/lib/mobile-app';
import { MessageBubble } from './message-bubble';
import { MessageActions } from './message-actions';
import { MediaLightbox } from './media-lightbox';
import { collectMediaGallery } from '@/lib/media/gallery';
import {
  MessageComposer,
  type MessageComposerHandle,
  CHAT_MEDIA_BUCKET,
  type SendMediaPayload,
} from './message-composer';
import { deleteAccountMedia } from '@/lib/storage/upload-media';
import { TemplatePicker } from './template-picker';
import { AiThreadBanner } from './ai-thread-banner';
import { ChannelIcon, socialIdentity } from '@/components/channels/channel-badge';
import { CHANNEL_LABEL, channelOf } from '@/lib/channels/types';
import { LineTransferButton } from './line-transfer-button';
import { CallContactButton, callContact } from '@/components/calls/call-contact-button';
import { MobileThreadTags } from './mobile-thread-tags';
import { buildReplyPreview } from './reply-quote';
import { toast } from 'sonner';
import { getDraft, setDraft } from '@/lib/inbox/drafts';
import { canBeAssignedConversation, channelOfRow } from '@/lib/auth/roles';
import { readJsonBody } from '@/lib/http/response-body';
import {
  CALLS_START,
  CallLogChip,
  anchorCalls,
  useConversationCalls,
} from '@/components/calls/call-log';

interface ReplyDraft {
  id: string;
  authorLabel: string;
  preview: string;
}

function renderTemplateBody(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw) - 1;
    return params[idx] ?? `{{${raw}}}`;
  });
}

interface MessageThreadProps {
  conversation: Conversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (messages: Message[]) => void;
  /** Message found by the inbox search: scrolled to once its chat loads. */
  jumpTarget?: { conversationId: string; messageId: string } | null;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onStatusChange: (conversationId: string, status: ConversationStatus) => void;
  onAssignChange: (
    conversationId: string,
    assignedAgentId: string | null
  ) => void;
  /**
   * On mobile, the thread is shown full-screen with the conversation list
   * hidden. This callback lets the page deselect the active conversation
   * and reveal the list again. Rendered as a back-arrow in the header on
   * mobile only.
   */
  onBack?: () => void;
  /**
   * Increment to force the messages + reactions fetch effects to refire.
   * Parent bumps this on realtime reconnect / tab visibility → visible
   * so the open thread catches up on any events sent while the WS was
   * disconnected or the tab was throttled. Optional so existing callers
   * keep working.
   */
  resyncToken?: number;
  /**
   * Fired by the manual-refresh button in the thread header. The parent
   * typically bumps the same `resyncToken` it controls — this gives the
   * user a way to force a refetch when they suspect realtime missed an
   * event (or they're impatient). Optional so existing callers keep
   * working; the button is only rendered when this is provided.
   */
  onRefresh?: () => void;
  /**
   * Desktop-only contact-panel toggle. The page owns the open/closed
   * state (it's the one that renders the sidebar), so the thread just
   * reflects it and asks the page to flip it. Both optional so existing
   * callers keep working; the toggle button only renders when
   * `onToggleContactPanel` is wired up.
   */
  contactPanelOpen?: boolean;
  onToggleContactPanel?: () => void;
  /** Below `lg` (phones, and the Android app) there is no side panel —
   *  this opens the contact panel as a slide-over instead, so tags and
   *  notes are reachable there too. */
  onOpenContactMobile?: () => void;
}

function formatDateSeparator(
  dateStr: string,
  t: ReturnType<typeof useTranslations>,
  embedded: boolean
): string {
  const date = new Date(dateStr);
  if (isToday(date)) return t('today');
  if (isYesterday(date)) return t('yesterday');
  // date-fns defaults to English month names with no locale option —
  // fine for the website, but the app is always Spanish-only Inox/
  // Retail, so a fallback separator like "September 12, 2026" stood out.
  return format(date, embedded ? "d 'de' MMMM 'de' yyyy" : 'MMMM d, yyyy', {
    locale: embedded ? es : undefined,
  });
}

function groupMessagesByDate(messages: Message[]) {
  const groups: { date: string; messages: Message[] }[] = [];
  let currentDate = '';

  for (const msg of messages) {
    const day = format(new Date(msg.created_at), 'yyyy-MM-dd');
    if (day !== currentDate) {
      currentDate = day;
      groups.push({ date: msg.created_at, messages: [msg] });
    } else {
      groups[groups.length - 1].messages.push(msg);
    }
  }

  return groups;
}

const STATUS_OPTIONS: {
  label: string;
  value: ConversationStatus;
  color: string;
}[] = [
  // 'open' is fixed to green rather than `text-primary` on purpose —
  // primary is each line's brand color (e.g. Retail's is orange), which
  // collides with Pending's amber and made "answered" indistinguishable
  // from "pending" there. Green stays constant across every brand.
  { label: 'Open', value: 'open', color: 'text-green-500' },
  { label: 'Pending', value: 'pending', color: 'text-amber-400' },
  { label: 'Closed', value: 'closed', color: 'text-muted-foreground' },
];

/**
 * Chat-area surface (both the active thread and the empty state): the
 * soft --inbox-thread token from globals.css, light and dark. Defined
 * once so the two render paths can't drift.
 */
const DOODLE_BG_CLASSES = "bg-inbox-thread";

/** Newest messages loaded when a chat opens; older ones load in pages of
 *  the same size as the agent scrolls up (WhatsApp-style), instead of the
 *  whole history at once — long chats were slow to open on low-end phones. */
const MESSAGES_PAGE_SIZE = 50;

interface MessageRowHandlers {
  react: (messageId: string, emoji: string) => void;
  toggleReaction: (
    messageId: string,
    emoji: string,
    reactions: MessageReaction[] | undefined,
    userId: string | undefined
  ) => void;
  reply: (msg: Message) => void;
  jump: (messageId: string) => void;
}

/**
 * One message (actions toolbar + bubble). Memoised so a thread re-render
 * only touches the rows whose message / reactions / highlight changed.
 */
const MessageRow = memo(function MessageRow({
  message,
  parent,
  customerLabel,
  highlighted,
  searchHit,
  reactions,
  currentUserId,
  handlers,
  onOpenMedia,
}: {
  message: Message;
  parent: Message | null;
  customerLabel: string;
  highlighted: boolean;
  searchHit: boolean;
  reactions: MessageReaction[] | undefined;
  currentUserId: string | undefined;
  handlers: MessageRowHandlers;
  onOpenMedia: (messageId: string | null) => void;
}) {
  const t = useTranslations('Inbox.messageThread');
  const tQuote = useTranslations('Inbox.replyQuote');
  const reply = parent
    ? {
        authorLabel:
          parent.sender_type === 'agent' || parent.sender_type === 'bot'
            ? t('me')
            : customerLabel,
        preview: buildReplyPreview(parent, tQuote),
        thumbnailUrl:
          parent.content_type === 'image' ? parent.media_url : undefined,
        onJump: () => handlers.jump(parent.id),
      }
    : null;
  return (
    <MessageActions
      message={message}
      onReply={() => handlers.reply(message)}
      onReact={(emoji) => handlers.react(message.id, emoji)}
    >
      <MessageBubble
        message={message}
        reply={reply}
        highlighted={highlighted}
        searchHit={searchHit}
        reactions={reactions}
        currentUserId={currentUserId}
        onToggleReaction={(emoji) =>
          handlers.toggleReaction(message.id, emoji, reactions, currentUserId)
        }
        onOpenMedia={onOpenMedia}
      />
    </MessageActions>
  );
});

export function MessageThread({
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  jumpTarget = null,
  onNewMessage,
  onUpdateMessage,
  onStatusChange,
  onAssignChange,
  onBack,
  resyncToken = 0,
  onRefresh,
  contactPanelOpen,
  onToggleContactPanel,
  onOpenContactMobile,
}: MessageThreadProps) {
  const t = useTranslations('Inbox.messageThread');
  const tTimer = useTranslations('Inbox.sessionTimer');
  const tQuote = useTranslations('Inbox.replyQuote');
  const tComposer = useTranslations('Inbox.composer');
  const canTemplates = useCan('send-templates');
  const tTransfer = useTranslations('Inbox.lineTransfer');
  const tCalls = useTranslations('Calls');
  // On phones the contact / refresh / transfer icons collapse into one
  // "⋮" menu; the transfer dialog is opened from there via this state.
  const [transferOpen, setTransferOpen] = useState(false);
  const [canTransfer, setCanTransfer] = useState(false);

  // Drag-and-drop attach: a file dropped anywhere on the thread goes to
  // the composer, which stages it exactly like the attach menu does.
  // dragenter/dragleave fire for every child crossed, hence the counter.
  const composerRef = useRef<MessageComposerHandle>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const isFileDrag = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  const { user, canAssignConversations } = useAuth();
  const { getPresence, getRow, now } = usePresence();
  // Only true inside the Android wrapper — this header sits right at
  // the very top of the screen there (dashboard-shell hides its own
  // logo bar while a thread is open), so it needs its own safe-area
  // clearance and a bit more visual weight than it does on desktop,
  // where the real Header above it already handles both.
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    setEmbedded(isEmbeddedApp());
  }, []);
  const [loading, setLoading] = useState(false);
  // The last read of this chat failed: offer a retry, not "no messages yet".
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  // Purely visual spin state for the manual-refresh button. The actual
  // refetch is fire-and-forget through `onRefresh` (which bumps the
  // parent's resyncToken); the 700ms spin is just feedback so the click
  // doesn't feel like a no-op. Cleared via the timer ref on unmount.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);
  const handleRefreshClick = useCallback(() => {
    if (isRefreshing || !onRefresh) return;
    setIsRefreshing(true);
    onRefresh();
    refreshTimerRef.current = setTimeout(() => {
      setIsRefreshing(false);
      refreshTimerRef.current = null;
    }, 700);
  }, [isRefreshing, onRefresh]);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
  // Which attachment the media viewer is showing. Lives here rather than in
  // the bubble so the viewer can page through every image/video in the
  // thread (issue #373). Paired with the conversation it belongs to and read
  // back through that check below, so switching threads closes the viewer
  // without an effect racing the messages refetch.
  const [openMedia, setOpenMedia] = useState<{
    conversationId: string;
    messageId: string;
  } | null>(null);

  // Profiles are bounded by RLS to rows the current user is allowed to
  // see — today that's just the current user, but the dropdown keeps the
  // shape ready for shared-team workspaces without a refactor.
  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();
    supabase
      .from('profiles')
      .select('*')
      .order('full_name')
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('Failed to fetch profiles:', error);
          return;
        }
        setProfiles((data as Profile[]) ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Paging (see MESSAGES_PAGE_SIZE). `messagesRef` is the latest prop
  // for the async loaders below.
  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  });
  const [hasOlder, setHasOlder] = useState(false);
  /** Chat whose newest page is already on screen. */
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  // Set right before older messages are prepended, so the auto-scroll
  // effect keeps the reader's place instead of jumping to the bottom.
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null);
  // Newest customer message of the conversation, fetched with the first
  // page — the 24h window must not depend on how far back is loaded.
  const [lastCustomer, setLastCustomer] = useState<{ conversationId: string; at: string } | null>(null);

  // 24-hour session timer
  const sessionInfo = useMemo(() => {
    if (!messages.length) return { expired: false, awaitingCustomer: false, remaining: '' };

    // Last customer message: the newest loaded one, or — when the loaded
    // page is all our own messages — the one fetched alongside it.
    const loadedCustomerAt = [...messages]
      .reverse()
      .find((m) => m.sender_type === 'customer')?.created_at;
    const fetchedCustomerAt =
      lastCustomer && lastCustomer.conversationId === conversation?.id ? lastCustomer.at : null;
    const lastCustomerAt =
      loadedCustomerAt && fetchedCustomerAt
        ? Date.parse(loadedCustomerAt) >= Date.parse(fetchedCustomerAt)
          ? loadedCustomerAt
          : fetchedCustomerAt
        : (loadedCustomerAt ?? fetchedCustomerAt);
    const lastCustomerMsg = lastCustomerAt ? { created_at: lastCustomerAt } : null;

    // We wrote first (a template — e.g. a line transfer or a broadcast)
    // and the customer hasn't answered yet. Same send restriction as an
    // expired window, but a different situation for the agent: nothing
    // lapsed, the customer just has to reply to open the 24h window.
    if (!lastCustomerMsg)
      return { expired: true, awaitingCustomer: true, remaining: tTimer('awaitingCustomer') };

    const hoursSince = differenceInHours(
      new Date(),
      new Date(lastCustomerMsg.created_at)
    );
    const expired = hoursSince >= 24;

    if (expired) {
      return { expired: true, awaitingCustomer: false, remaining: tTimer('expired') };
    }

    const hoursLeft = 24 - hoursSince;
    const remaining =
      hoursLeft >= 1
        ? tTimer('xhRemaining', { hours: Math.floor(hoursLeft) })
        : tTimer('xmRemaining', { minutes: Math.floor(hoursLeft * 60) });

    return { expired, awaitingCustomer: false, remaining };
  }, [messages, tTimer, lastCustomer, conversation?.id]);

  // Store latest callback in a ref so fetchMessages doesn't need to
  // depend on `onMessagesLoaded` — otherwise parent re-renders cause
  // fetchMessages to change → useEffect re-fires → refetch → realtime
  // UPDATE on conversations.unread_count → parent re-renders → LOOP.
  // The ref is written inside an effect so the mutation doesn't happen
  // during render (React 19 refs rule); consumers only read `.current`
  // inside the async fetch completion, which runs after the render.
  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  const conversationId = conversation?.id;
  const hasUnread = (conversation?.unread_count ?? 0) > 0;

  const mediaMessageId =
    openMedia && openMedia.conversationId === conversationId
      ? openMedia.messageId
      : null;
  const handleMediaChange = useCallback(
    (messageId: string | null) => {
      setOpenMedia(
        messageId && conversationId ? { conversationId, messageId } : null
      );
    },
    [conversationId]
  );

  // Fetch messages whenever the selected conversation changes. Kept
  // separate from the unread-reset effect so that incoming messages
  // arriving while the thread is open don't trigger a full refetch —
  // they only flip hasUnread, which only the reset effect listens to.
  useEffect(() => {
    if (!conversationId) return;

    const supabase = createClient();
    let cancelled = false;

    (async () => {
      setLoading(true);
      setLoadFailed(false);

      const [{ data, error }, { data: lastCustomerRow }] = await Promise.all([
        supabase
          .from('messages')
          .select('*')
          .eq('conversation_id', conversationId)
          .order('created_at', { ascending: false })
          .limit(MESSAGES_PAGE_SIZE),
        supabase
          .from('messages')
          .select('created_at')
          .eq('conversation_id', conversationId)
          .eq('sender_type', 'customer')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

      if (cancelled) return;

      if (error) {
        console.error('Failed to fetch messages:', error);
        setLoadFailed(true);
      } else {
        const page = ((data ?? []) as Message[]).reverse();
        // Keep older messages already on screen (a resync, or a chat
        // reopened from the inbox cache) instead of dropping back to one
        // page — only the newest page is replaced.
        const firstAt = page[0] ? Date.parse(page[0].created_at) : null;
        const pageIds = new Set(page.map((m) => m.id));
        const olderKept =
          firstAt === null
            ? []
            : messagesRef.current.filter(
                (m) =>
                  m.conversation_id === conversationId &&
                  !pageIds.has(m.id) &&
                  Date.parse(m.created_at) < firstAt
              );
        onMessagesLoadedRef.current([...olderKept, ...page]);
        setHasOlder(page.length === MESSAGES_PAGE_SIZE);
        setLoadedId(conversationId);
        setLastCustomer(
          lastCustomerRow
            ? { conversationId, at: lastCustomerRow.created_at as string }
            : null
        );
      }

      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
      setLoadedId(null);
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus —
    // realtime is best-effort and any message events sent while the WS
    // was disconnected or throttled are otherwise lost.
  }, [conversationId, resyncToken, retryToken]);

  // Next page of older messages, prepended. Resolves true when it added
  // any (jumpToMessage keeps calling it until the quoted one shows up).
  const loadOlder = useCallback(async (): Promise<boolean> => {
    const oldest = messagesRef.current[0];
    if (!conversationId || !oldest || loadingOlderRef.current) return false;
    // Another chat was opened while a jump was still paging this one.
    if (oldest.conversation_id !== conversationId) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const { data, error } = await createClient()
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .lt('created_at', oldest.created_at)
        .order('created_at', { ascending: false })
        .limit(MESSAGES_PAGE_SIZE);
      // Chat switched (or reloaded) while this was in flight.
      if (messagesRef.current[0]?.id !== oldest.id) return false;
      if (error) {
        console.error('Failed to fetch older messages:', error);
        return false;
      }
      const older = ((data ?? []) as Message[]).reverse();
      setHasOlder(older.length === MESSAGES_PAGE_SIZE);
      const known = new Set(messagesRef.current.map((m) => m.id));
      const fresh = older.filter((m) => !known.has(m.id));
      if (fresh.length === 0) return false;
      const el = scrollRef.current;
      prependAnchorRef.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
      onMessagesLoadedRef.current([...fresh, ...messagesRef.current]);
      return true;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [conversationId]);

  const handleMessagesScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      if (hasOlder && e.currentTarget.scrollTop < 150) void loadOlder();
    },
    [hasOlder, loadOlder]
  );

  // Reactions fetch — pulls the current state from the DB. Kept separate
  // from the channel subscription below so a `resyncToken` bump just
  // refetches the rows without also tearing down and rebuilding the
  // realtime channel.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      return;
    }
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from('message_reactions')
        .select('*')
        .eq('conversation_id', conversationId);
      if (cancelled) return;
      if (error) {
        console.error('Failed to fetch reactions:', error);
        return;
      }
      setReactions((data as MessageReaction[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  // Reactions realtime: ONE stable channel for the thread's lifetime,
  // filtered by conversation_id in the client. A per-conversation
  // channel (with a server-side filter) was torn down and recreated on
  // every chat switch, churning realtime.subscription rows in the
  // database. RLS already scopes which reaction rows reach this user.
  const reactionsConvRef = useRef<string | null | undefined>(conversationId);
  useEffect(() => {
    reactionsConvRef.current = conversationId;
  }, [conversationId]);

  useEffect(() => {
    const supabase = createClient();

    const channel = supabase
      .channel('thread-reactions')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'message_reactions' },
        (payload) => {
          const row = payload.new as MessageReaction;
          if (row.conversation_id !== reactionsConvRef.current) return;
          setReactions((prev) => {
            if (prev.some((r) => r.id === row.id)) return prev;
            // Swap any matching optimistic temp row for the real one so
            // the pill doesn't double up after a successful POST.
            const tempIdx = prev.findIndex(
              (r) =>
                r.id.startsWith('temp-') &&
                r.message_id === row.message_id &&
                r.actor_type === row.actor_type &&
                r.actor_id === row.actor_id
            );
            if (tempIdx >= 0) {
              const copy = prev.slice();
              copy[tempIdx] = row;
              return copy;
            }
            return [...prev, row];
          });
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'message_reactions' },
        (payload) => {
          const row = payload.new as MessageReaction;
          if (row.conversation_id !== reactionsConvRef.current) return;
          setReactions((prev) => prev.map((r) => (r.id === row.id ? row : r)));
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'message_reactions' },
        (payload) => {
          // DELETE payloads may carry only the primary key; matching by
          // id against the current list is enough (other chats' ids are
          // never in it).
          const old = payload.old as Partial<MessageReaction>;
          if (!old?.id) return;
          setReactions((prev) => prev.filter((r) => r.id !== old.id));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  // Clear any in-progress reply draft when the active conversation changes —
  // a quote pulled from conversation A shouldn't bleed into conversation B.
  useEffect(() => {
    setReplyTo(null);
  }, [conversationId]);

  // Reset the server-side unread_count to 0 the moment a conversation
  // with pending unread messages is OPENED — case (a) only. Case (b),
  // a new message arriving while the thread is already open, is
  // handled separately by inbox/page.tsx's message-realtime handler
  // (it already knows precisely when a fresh message lands for the
  // active conversation — see handleNewMessage there), not by this
  // effect watching the conversation row's `unread_count` in general.
  //
  // That split matters: `unread_count` also gets bumped back up by
  // things that are NOT "a message this viewer hasn't seen" — the
  // list's right-click/long-press "mark as unread", and the
  // mark_unread_on_reassignment DB trigger flagging a conversation
  // unread for whoever it just got handed to (migration 066). Both of
  // those can legitimately fire while the conversation happens to be
  // sitting open in this exact pane (e.g. the person doing the
  // reassignment had it open to read it first) — reacting to "hasUnread
  // is now true" in general, like this effect used to, instantly
  // reverted that intentional flag back to 0. Firing only once per
  // genuine conversationId transition — tracked via the ref below,
  // never re-armed just because hasUnread flips true again on the same
  // id — means those writes stick instead of bouncing straight back.
  const openedUnreadResetIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!conversationId || openedUnreadResetIdRef.current === conversationId) return;

    // `unread_count` is a single column shared by every viewer, not a
    // per-agent inbox state — so only the conversation's OWN assigned
    // agent opening it should clear it. Anyone else looking (ATC,
    // gerencia, jefe de línea, admin/owner auditing a conversation
    // that isn't theirs) must leave it untouched, or their glance would
    // silently wipe the badge the actually-assigned advisor still needs
    // to see. An UNASSIGNED conversation stays unread too: it's a lead
    // still "por derivar" (the XLR9 widget counts open + unread +
    // unassigned), and an ATC/admin merely opening it to look must not
    // make it vanish from that queue before anyone takes it.
    const assignedAgentId = conversation?.assigned_agent_id ?? null;
    const viewerOwnsThisConversation =
      !!assignedAgentId && assignedAgentId === user?.id;

    const tryReset = () => {
      // Also guarded on document visibility: this pane never unmounts
      // (parent CSS show/hide — see dashboard-shell.tsx), so a
      // backgrounded/stale tab could otherwise "open" a conversation
      // nobody is actually looking at right now. Retry once it's
      // genuinely visible instead of silently giving up.
      if (document.visibilityState !== 'visible') return;
      openedUnreadResetIdRef.current = conversationId;
      document.removeEventListener('visibilitychange', tryReset);
      if (!hasUnread || !viewerOwnsThisConversation) return;
      const supabase = createClient();
      supabase
        .from('conversations')
        .update({ unread_count: 0 })
        .eq('id', conversationId)
        .then(({ error }) => {
          if (error) console.error('Failed to reset unread_count:', error);
        });
    };

    tryReset();
    document.addEventListener('visibilitychange', tryReset);
    return () => document.removeEventListener('visibilitychange', tryReset);
  }, [conversationId, hasUnread, conversation?.assigned_agent_id, user?.id]);

  // Clear the "you were assigned this conversation" notification (the
  // NOTIFICACIONES badge) the moment its conversation is opened —
  // otherwise it sits there forever unless the agent separately visits
  // the Notifications page and marks it read by hand, even though
  // opening the conversation itself is a stronger signal they've
  // already seen it. Independent of the unread-count reset above
  // (fires regardless of `hasUnread`) and of its ref, since this is
  // a different table with its own "already handled this id" guard.
  const markedNotificationsReadIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !conversationId ||
      !user?.id ||
      markedNotificationsReadIdRef.current === conversationId
    ) {
      return;
    }
    markedNotificationsReadIdRef.current = conversationId;
    const supabase = createClient();
    supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('conversation_id', conversationId)
      .eq('user_id', user.id)
      .is('read_at', null)
      .then(({ error }) => {
        if (error) console.error('Failed to mark assignment notifications read:', error);
      });
  }, [conversationId, user?.id]);

  // Auto-scroll to bottom on new messages — except right after older
  // ones were prepended, where the reader's position is kept instead.
  // Layout effect so neither case paints a frame at the wrong spot.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const anchor = prependAnchorRef.current;
    if (anchor) {
      prependAnchorRef.current = null;
      el.scrollTop = el.scrollHeight - anchor.height + anchor.top;
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  const handleSend = useCallback(
    async (text: string, replyToId?: string) => {
      if (!conversation) return;

      const tempId = `temp-${Date.now()}`;

      // Optimistic update — shows the message immediately with "sending" status
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'text',
        content_text: text,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);
      // Not sent: the text goes back to its chat's box, unless something
      // new was typed there meanwhile.
      const keepAsDraft = () => {
        const owner = user?.id ?? '';
        if (!getDraft(owner, conversation.id)) setDraft(owner, conversation.id, text);
      };

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'text',
            content_text: text,
            reply_to_message_id: replyToId,
          }),
        });

        const payload = await readJsonBody(res);

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send message:', reason);
          toast.error(`Failed to send: ${reason}`);
          // Mark the optimistic bubble as failed so the user sees what happened
          onUpdateMessage(tempId, { status: 'failed' });
          keepAsDraft();
          return;
        }

        // Success — the realtime INSERT event will replace the temp bubble
        // with the real DB row. If realtime hasn't arrived yet, at least
        // flip status to 'sent' so the UI stops showing "sending".
        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send message:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
        keepAsDraft();
      }
    },
    [conversation, onNewMessage, onUpdateMessage, user?.id]
  );

  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload) => {
      if (!conversation) return;

      // Documents show their filename in our own bubble (and to the
      // recipient as the Meta caption when no caption was typed); other
      // kinds use the caption as-is. Audio carries no caption.
      const contentText =
        payload.kind === 'document'
          ? payload.caption || payload.filename || 'Document'
          : payload.caption;

      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: payload.kind,
        content_text: contentText,
        media_url: payload.mediaUrl,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: payload.replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: payload.kind,
            media_url: payload.mediaUrl,
            content_text: contentText,
            filename: payload.filename,
            reply_to_message_id: payload.replyToId,
          }),
        });

        const data = await readJsonBody(res);

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error('Failed to send media:', reason);
          toast.error(`Failed to send: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          // The upload never reached the recipient — GC the orphaned
          // object rather than leaving it in the public bucket forever.
          void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
            () => {}
          );
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send media:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
        void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
          () => {}
        );
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleSendInteractive = useCallback(
    async (payload: InteractiveMessagePayload, replyToId?: string) => {
      if (!conversation) return;

      const tempId = `temp-${Date.now()}`;
      // Optimistic bubble — renders the buttons/list immediately via the
      // interactive_payload, same as the persisted row will.
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'interactive',
        content_text: payload.body,
        interactive_payload: payload,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'interactive',
            interactive_payload: payload,
            reply_to_message_id: replyToId,
          }),
        });

        const data = await readJsonBody(res);

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error('Failed to send interactive message:', reason);
          toast.error(`Failed to send: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send interactive message:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleStatusChange = useCallback(
    async (status: ConversationStatus) => {
      if (!conversation) return;

      const supabase = createClient();
      await supabase
        .from('conversations')
        .update({ status })
        .eq('id', conversation.id);

      onStatusChange(conversation.id, status);
    },
    [conversation, onStatusChange]
  );

  const handleOpenTemplates = useCallback(() => {
    setTemplateModalOpen(true);
  }, []);

  const handleSendTemplate = useCallback(
    async (
      template: MessageTemplate,
      values: {
        body: string[];
        headerText?: string;
        buttonParams?: Record<number, string>;
      }
    ) => {
      if (!conversation) return;

      const renderedBody = renderTemplateBody(template.body_text, values.body);
      const tempId = `temp-${Date.now()}`;

      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'template',
        content_text: renderedBody,
        template_name: template.name,
        status: 'sending',
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'template',
            template_name: template.name,
            template_language: template.language,
            // Structured params drive the new send-builder path
            // (header media + URL button substitution). Body values
            // are mirrored under both shapes so the route can fall
            // back if the template row isn't found locally.
            template_message_params: {
              body: values.body,
              headerText: values.headerText,
              buttonParams: values.buttonParams,
            },
            template_params: values.body,
            content_text: renderedBody,
          }),
        });

        const payload = await readJsonBody(res);

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send template:', reason);
          toast.error(`Failed to send template: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send template:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send template: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  // Build a quick id → Message map so reply quotes can be rendered without
  // an extra fetch — the thread already holds the full conversation.
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  // Quoted messages older than the loaded pages — fetched by id so the
  // quote preview still shows (tapping it loads up to them, see
  // jumpToMessage).
  const [quotedParents, setQuotedParents] = useState<Map<string, Message>>(new Map());
  useEffect(() => {
    const missing = [
      ...new Set(
        messages
          .map((m) => m.reply_to_message_id)
          .filter((id): id is string => !!id && !messagesById.has(id) && !quotedParents.has(id))
      ),
    ];
    if (missing.length === 0) return;
    let cancelled = false;
    void createClient()
      .from('messages')
      .select('*')
      .in('id', missing)
      .then(({ data }) => {
        if (cancelled || !data?.length) return;
        setQuotedParents((prev) => {
          const next = new Map(prev);
          for (const m of data as Message[]) next.set(m.id, m);
          return next;
        });
      });
    return () => {
      cancelled = true;
    };
  }, [messages, messagesById, quotedParents]);

  // WhatsApp calls (migration 071), shown in time order between messages.
  const threadCalls = useConversationCalls(conversationId, resyncToken);
  const callsByAnchor = useMemo(
    () =>
      anchorCalls(
        messages,
        // Calls older than the loaded window belong with pages not loaded
        // yet — don't pile them up above the first loaded message.
        hasOlder && messages[0]
          ? threadCalls.filter(
              (c) => Date.parse(c.created_at) >= Date.parse(messages[0].created_at)
            )
          : threadCalls
      ),
    [messages, threadCalls, hasOlder],
  );

  // Images + videos in the thread, in order — the set the media viewer
  // pages through with ← / →.
  const mediaGallery = useMemo(() => collectMediaGallery(messages), [messages]);

  // Bucket reactions by their target message_id for O(1) per-bubble lookup.
  const reactionsByMessageId = useMemo(() => {
    const map = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const bucket = map.get(r.message_id);
      if (bucket) bucket.push(r);
      else map.set(r.message_id, [r]);
    }
    return map;
  }, [reactions]);

  const contactDisplayName =
    contact?.name || contact?.phone || contact?.whatsapp_user_id || 'Customer';
  // Instagram / Messenger chats: no phone, no calls, no templates, no
  // line transfers (all WhatsApp-only).
  const channel = channelOf(conversation?.channel ? conversation : contact);
  const isSocial = channel !== 'whatsapp';
  const contactSubtitle = isSocial
    ? `${CHANNEL_LABEL[channel]}${contact && socialIdentity(contact) ? ` · ${socialIdentity(contact)}` : ''}`
    : null;

  // Author label for a quoted message: "You" when we sent the parent,
  // contact name when the customer sent it.
  const authorLabelFor = useCallback(
    (m: Message): string => {
      const isAgentMsg = m.sender_type === 'agent' || m.sender_type === 'bot';
      return isAgentMsg ? 'You' : contactDisplayName;
    },
    [contactDisplayName]
  );

  // Clicking a reply's quote scrolls to the quoted message and flashes
  // it, like WhatsApp — so the agent sees which photo the customer meant.
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
  }, []);
  const jumpToMessage = useCallback(async (messageId: string) => {
    const find = () =>
      scrollRef.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    let el = find();
    // Quoted message not loaded yet: page back until it is (bounded).
    for (let i = 0; !el && i < 20; i++) {
      if (!(await loadOlder())) break;
      await new Promise((resolve) => setTimeout(resolve, 60));
      el = find();
    }
    if (!el) {
      if (messagesRef.current[0]?.conversation_id === conversationId) toast.info(t('messageTooOld'));
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedId(messageId);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedId(null), 1600);
  }, [loadOlder, conversationId, t]);

  // Search result opened from the list: wait for the chat's own load (it
  // scrolls to the bottom), then go to the message. Once per click.
  const jumpedRef = useRef<typeof jumpTarget>(null);
  useEffect(() => {
    if (!jumpTarget || jumpedRef.current === jumpTarget) return;
    if (jumpTarget.conversationId !== conversationId || loadedId !== conversationId) return;
    const timer = setTimeout(() => {
      jumpedRef.current = jumpTarget;
      void jumpToMessage(jumpTarget.messageId);
    }, 60);
    return () => clearTimeout(timer);
  }, [jumpTarget, conversationId, loadedId, jumpToMessage]);

  const handleStartReply = useCallback(
    (msg: Message) => {
      setReplyTo({
        id: msg.id,
        authorLabel: authorLabelFor(msg),
        preview: buildReplyPreview(msg, tQuote),
      });
    },
    [authorLabelFor]
  );

  // Single reaction-set primitive. emoji === "" removes; otherwise adds/swaps.
  // The "toggle" semantic (pill click) is computed at the call site where the
  // current reactions for the bubble are already in scope — keeps this
  // function dependency-free w.r.t. the reaction list.
  const postReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!user?.id || !conversation) {
        console.warn('[reactions] missing user or conversation');
        return;
      }
      if (messageId.startsWith('temp-')) {
        toast.error(t('waitForSend'));
        return;
      }

      const convId = conversation.id;
      const userId = user.id;
      let snapshot: MessageReaction[] = [];

      // Functional updater — captures the freshest reactions list, never a
      // stale closure. Snapshot stored for rollback on POST failure.
      setReactions((prev) => {
        snapshot = prev;
        const own = prev.find(
          (r) =>
            r.message_id === messageId &&
            r.actor_type === 'agent' &&
            r.actor_id === userId
        );
        if (emoji === '') return own ? prev.filter((r) => r !== own) : prev;
        if (own) return prev.map((r) => (r === own ? { ...own, emoji } : r));
        return [
          ...prev,
          {
            id: `temp-${Date.now()}`,
            message_id: messageId,
            conversation_id: convId,
            actor_type: 'agent',
            actor_id: userId,
            emoji,
            created_at: new Date().toISOString(),
          },
        ];
      });

      try {
        const res = await fetch('/api/whatsapp/react', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message_id: messageId, emoji }),
        });
        if (!res.ok) {
          const payload = await readJsonBody(res);
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : t('networkError');
        toast.error(t('reactionFailed', { reason }));
        setReactions(snapshot);
      }
    },
    [conversation, user?.id]
  );

  // Stable callbacks for the memoised <MessageRow>s: they read the latest
  // handlers through a ref, so a row only re-renders when its own data
  // changes — not every time the thread re-renders (realtime events,
  // typing in other panels, etc.). Matters a lot on modest phones.
  const rowHandlersRef = useRef({ postReaction, jumpToMessage, handleStartReply });
  useEffect(() => {
    rowHandlersRef.current = { postReaction, jumpToMessage, handleStartReply };
  });
  const rowHandlers = useMemo<MessageRowHandlers>(
    () => ({
      react: (messageId, emoji) => {
        if (emoji) void rowHandlersRef.current.postReaction(messageId, emoji);
      },
      toggleReaction: (messageId, emoji, reactions, userId) => {
        const own = reactions?.find(
          (r) => r.actor_type === 'agent' && r.actor_id === userId
        );
        const next = own?.emoji === emoji ? '' : emoji;
        void rowHandlersRef.current.postReaction(messageId, next);
      },
      reply: (msg) => rowHandlersRef.current.handleStartReply(msg),
      jump: (messageId) => void rowHandlersRef.current.jumpToMessage(messageId),
    }),
    []
  );

  const handleAssignChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation) return;

      const result = await assignConversation(createClient(), {
        conversationId: conversation.id,
        agentId,
        currentUserId: user?.id,
        currentUnread: conversation.unread_count,
      });

      if (!result.ok) {
        console.error('Failed to update assignment:', result);
        toast.error(t('assignmentUpdateFailed'));
        return;
      }

      onAssignChange(conversation.id, agentId);
    },
    [conversation, onAssignChange, t, user?.id]
  );

  // Empty state — same WhatsApp-style doodle background as the active
  // thread below, so swapping between empty/selected doesn't change the
  // pattern under the user's eye.
  if (!conversation || !contact) {
    return (
      <div
        className={cn(
          'flex flex-1 flex-col items-center justify-center',
          DOODLE_BG_CLASSES
        )}
      >
        <div className="bg-muted flex h-16 w-16 items-center justify-center rounded-full">
          <MessageSquare className="text-muted-foreground h-8 w-8" />
        </div>
        <h3 className="text-muted-foreground mt-4 text-sm font-medium">
          {t('selectConversation')}
        </h3>
        <p className="text-muted-foreground mt-1 text-xs">
          {t('selectConversationHint')}
        </p>
      </div>
    );
  }

  const displayName =
    contact.name || contact.phone || contact.whatsapp_user_id || 'Unknown';
  const messageGroups = groupMessagesByDate(messages);
  const currentStatus = STATUS_OPTIONS.find(
    (s) => s.value === conversation.status
  );
  const assignedAgentId = conversation.assigned_agent_id ?? null;
  const currentAssignee = profiles.find((p) => p.user_id === assignedAgentId);
  // A Community Manager only takes Messenger/Instagram chats — the DB
  // trigger (migration 083) rejects assigning it anything else.
  const conversationChannel = channelOfRow(conversation);
  const assignableProfiles = profiles.filter((p) =>
    canBeAssignedConversation(p.account_role, conversationChannel)
  );
  const assignLabel = assignedAgentId
    ? (currentAssignee?.full_name ?? t('assigned'))
    : t('assign');

  return (
    // `min-w-0` is load-bearing: the page already puts min-w-0 on the
    // thread's flex *wrapper* (issue #165), but this root keeps the
    // default `min-width: auto`, so a single wide message (long unbroken
    // URL/word) expands the whole thread past its flex share and the chat
    // paints on top of the contact sidebar at lg+ — outgoing bubbles get
    // clipped and the hover toolbar overlaps the Tags panel. Letting the
    // root shrink lets the bubbles' break-words / max-w caps apply.
    // Issue #257.
    <div
      className={cn('relative flex min-w-0 flex-1 flex-col', DOODLE_BG_CLASSES)}
      onDragEnter={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!isFileDrag(e)) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragging(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length > 0) composerRef.current?.attachFiles(files);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary bg-background/85 text-primary">
          <Paperclip className="h-8 w-8" />
          <p className="text-sm font-medium">{tComposer('dropHere')}</p>
        </div>
      )}
      {embedded ? (
        /* Phone app (Android wrapper) header: the line colour, like the
           Bandeja's cover strip. Call instead of Assign (an Asesor can't
           reassign anyway), and the contact's tags instead of the status
           dropdown. Name/phone never wrap or get an ellipsis — the name
           scales with the screen width and fades out at the edge if it
           still doesn't fit; tags scroll sideways. No blur or shadow, so
           it stays cheap to paint on low-end phones. */
        <div className="shrink-0 rounded-b-2xl bg-[linear-gradient(120deg,var(--header-bg)_0%,color-mix(in_oklab,var(--header-bg-2)_70%,white)_100%)] px-1.5 pb-2.5 pt-[max(0.75rem,env(safe-area-inset-top))] text-white">
          <div className="flex items-center gap-1.5">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                aria-label={t('backToConversations')}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full active:bg-white/20"
              >
                <ArrowLeft className="h-6 w-6" />
              </button>
            )}
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-base font-semibold ring-2 ring-white/90"
              style={avatarTintStyle(contact.id)}
            >
              {displayName.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1 pl-1">
              <h2 className="flex items-center gap-1.5 overflow-hidden text-[clamp(14px,4.3vw,17px)] leading-tight font-bold whitespace-nowrap [mask-image:linear-gradient(90deg,#000_85%,transparent)]">
                {isSocial && <ChannelIcon channel={channel} size={16} />}
                {displayName}
              </h2>
              <p className="overflow-hidden text-[clamp(11px,3.4vw,13px)] whitespace-nowrap text-white/85">
                {contactSubtitle ?? (contact.phone || contact.whatsapp_username || t('noPhoneNumber'))}
              </p>
            </div>
            {!isSocial && (
            <button
              type="button"
              onClick={() => callContact(contact.id, contactDisplayName)}
              aria-label={tCalls('callNow')}
              title={tCalls('callNow')}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/20 active:bg-white/30"
            >
              <Phone className="h-5 w-5" />
            </button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={t('moreOptions')}
                title={t('moreOptions')}
                className="flex h-10 w-9 shrink-0 items-center justify-center rounded-full active:bg-white/20"
              >
                <MoreVertical className="h-5 w-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="border-border bg-popover">
                {onOpenContactMobile && (
                  <DropdownMenuItem onClick={onOpenContactMobile}>
                    <PanelRightOpen className="mr-2 h-4 w-4" />
                    {t('showContact')}
                  </DropdownMenuItem>
                )}
                {onRefresh && (
                  <DropdownMenuItem onClick={handleRefreshClick} disabled={isRefreshing}>
                    <RefreshCw className={cn('mr-2 h-4 w-4', isRefreshing && 'animate-spin')} />
                    {t('refresh')}
                  </DropdownMenuItem>
                )}
                {canTransfer && !isSocial && (
                  <DropdownMenuItem onClick={() => setTransferOpen(true)}>
                    <ArrowRightLeft className="mr-2 h-4 w-4" />
                    {tTransfer('button')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="mt-2 flex min-w-0 items-center gap-1.5 pl-2.5">
            {sessionInfo.remaining && (
              <span
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-bold whitespace-nowrap',
                  sessionInfo.expired ? 'bg-black/25 text-white' : 'bg-white/20 text-white'
                )}
              >
                <Clock className="h-3.5 w-3.5" />
                {sessionInfo.remaining}
              </span>
            )}
            <MobileThreadTags contactId={contact.id} />
          </div>
          {/* Owns the transfer dialog (opened from the "⋮" menu). */}
          <LineTransferButton
            conversationId={conversation.id}
            open={transferOpen}
            onOpenChange={setTransferOpen}
            onAvailableChange={setCanTransfer}
            triggerClassName="hidden"
          />
        </div>
      ) : (
      <>
      {/* Header — solid card surface sits on top of the doodle so the
          name/avatar/dropdowns stay legible. */}
      <div
        className={cn(
          'border-border bg-card flex items-center justify-between gap-2 border-b px-3 py-3 sm:px-4',
          // No brand bar above this one while a thread is open (see
          // dashboard-shell.tsx) — this header sits right at the phone's
          // top edge, so it needs its own safe-area clearance and a bit
          // more height/weight to not feel cramped against it.
          embedded && 'py-4 pt-[max(1rem,env(safe-area-inset-top))]'
        )}
      >
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* Back-to-list button — mobile only. Hidden on lg+ where the
              conversation list is always visible next to the thread. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={t('backToConversations')}
              className={cn(
                'text-muted-foreground hover:bg-muted hover:text-foreground flex flex-shrink-0 items-center justify-center rounded-md lg:hidden',
                embedded ? 'h-10 w-10' : 'h-9 w-9'
              )}
            >
              <ArrowLeft className={embedded ? 'h-6 w-6' : 'h-5 w-5'} />
            </button>
          )}
          <div
            className={cn(
              'flex flex-shrink-0 items-center justify-center rounded-full font-semibold',
              embedded ? 'h-11 w-11 text-base' : 'h-10 w-10 text-sm'
            )}
            style={avatarTintStyle(contact.id)}
          >
            {displayName.charAt(0).toUpperCase()}
          </div>
          <div className="min-w-0">
            <h2
              className={cn(
                'text-foreground flex min-w-0 items-center gap-1.5 font-semibold',
                embedded ? 'text-base' : 'text-sm'
              )}
            >
              <ChannelIcon channel={channel} size={16} />
              <span className="truncate">{displayName}</span>
            </h2>
            <p className={cn('text-muted-foreground truncate', embedded ? 'text-sm' : 'text-xs')}>
              {contactSubtitle ?? (contact.phone || contact.whatsapp_username || t('noPhoneNumber'))}
            </p>
          </div>
          {/* Session timer badge — hidden on the narrowest phones so
              the name + back arrow keep their room. */}
          <Badge
            variant="outline"
            className={cn(
              'ml-1 hidden h-7 shrink-0 gap-1 whitespace-nowrap rounded-full border-transparent px-2.5 text-[11px] font-semibold sm:ml-2 sm:inline-flex',
              sessionInfo.awaitingCustomer
                ? 'bg-amber-500/15 text-amber-600'
                : sessionInfo.expired
                  ? 'bg-red-500/15 text-red-500'
                  : 'bg-primary/12 text-primary'
            )}
          >
            <Clock className="h-3 w-3" />
            {sessionInfo.remaining}
          </Badge>
        </div>

        <div className="flex items-center gap-2">
          {/* Contact-panel toggle — desktop only. The contact sidebar
              eats a chunk of horizontal width that crowds the thread on
              smaller laptops; this lets agents reclaim it when they just
              want to read and reply. Hidden on mobile, where the sidebar
              never renders as a permanent panel anyway. Issue #258. */}
          {onOpenContactMobile && (
            <button
              type="button"
              onClick={onOpenContactMobile}
              aria-label={t('showContact')}
              title={t('showContact')}
              className="hover:bg-muted hover:text-foreground text-muted-foreground hidden h-8 w-8 items-center justify-center rounded-xl transition-colors sm:inline-flex 2xl:hidden"
            >
              <PanelRightOpen className="h-4 w-4" />
            </button>
          )}
          {onToggleContactPanel && (
            <button
              type="button"
              onClick={onToggleContactPanel}
              aria-label={
                contactPanelOpen ? t('hideContactPanel') : t('showContactPanel')
              }
              title={contactPanelOpen ? t('hideContact') : t('showContact')}
              aria-pressed={contactPanelOpen}
              className={cn(
                'hover:bg-muted hover:text-foreground hidden h-8 w-8 items-center justify-center rounded-xl transition-colors 2xl:inline-flex',
                contactPanelOpen ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              {contactPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          )}

          {/* Manual refresh — forces a refetch of the messages + the
              conversation list (the parent bumps its resyncToken). Useful
              when realtime missed an event or the agent just wants to be
              sure nothing's stale. Only rendered when the parent wires
              up `onRefresh`. */}
          {/* Outbound WhatsApp call (permission + cost check happen in the
              call manager). Phones get it from the "⋮" menu instead. */}
          {contact && !isSocial && (
            <CallContactButton
              contactId={contact.id}
              name={contactDisplayName}
              className="hidden xl:inline-flex"
            />
          )}

          {onRefresh && (
            <button
              type="button"
              onClick={handleRefreshClick}
              disabled={isRefreshing}
              aria-label={t('refreshConversation')}
              title={t('refresh')}
              className={cn(
                'text-muted-foreground hover:bg-muted hover:text-foreground hidden h-8 w-8 items-center justify-center rounded-xl transition-colors disabled:opacity-60 xl:inline-flex'
              )}
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')}
              />
            </button>
          )}

          {/* Cross-line transfer — hidden unless LINE_TRANSFER_CONFIG is set.
              Its icon hides on phones (it lives in the "⋮" menu there), but
              the component stays mounted since it owns the dialog. */}
          <LineTransferButton
            conversationId={conversation.id}
            open={transferOpen}
            onOpenChange={setTransferOpen}
            onAvailableChange={setCanTransfer}
            triggerClassName={isSocial ? "hidden" : "hidden xl:inline-flex"}
          />

          {/* Phones: contact / refresh / transfer behind one "⋮" button,
              so the name and the status/assign dropdowns keep their room. */}
          {(onOpenContactMobile || onRefresh || (canTransfer && !isSocial) || (contact && !isSocial)) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={t('moreOptions')}
                title={t('moreOptions')}
                className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-8 w-8 items-center justify-center rounded-xl transition-colors xl:hidden"
              >
                <MoreVertical className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="border-border bg-popover">
                {onOpenContactMobile && (
                  <DropdownMenuItem onClick={onOpenContactMobile}>
                    <PanelRightOpen className="mr-2 h-4 w-4" />
                    {t('showContact')}
                  </DropdownMenuItem>
                )}
                {contact && !isSocial && (
                  <DropdownMenuItem onClick={() => callContact(contact.id, contactDisplayName)}>
                    <Phone className="mr-2 h-4 w-4" />
                    {tCalls('callNow')}
                  </DropdownMenuItem>
                )}
                {onRefresh && (
                  <DropdownMenuItem onClick={handleRefreshClick} disabled={isRefreshing}>
                    <RefreshCw className={cn('mr-2 h-4 w-4', isRefreshing && 'animate-spin')} />
                    {t('refresh')}
                  </DropdownMenuItem>
                )}
                {canTransfer && !isSocial && (
                  <DropdownMenuItem onClick={() => setTransferOpen(true)}>
                    <ArrowRightLeft className="mr-2 h-4 w-4" />
                    {tTransfer('button')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* Status dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                'bg-inbox-field hover:bg-muted inline-flex h-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full px-3 text-xs font-semibold',
                currentStatus?.color ?? 'text-muted-foreground'
              )}
            >
              {currentStatus ? t(`status${currentStatus.label}`) : t('status')}
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {STATUS_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => handleStatusChange(opt.value)}
                  className={cn('text-sm', opt.color)}
                >
                  {t(`status${opt.label}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Assign dropdown — read-only for roles that can't reassign
              (Asesor). The DB trigger enforce_conversation_assignment_column
              (migration 038) is what actually blocks the write; this is
              just avoiding showing an interactive control that would
              always fail with a toast for those roles. */}
          {canAssignConversations ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  'bg-inbox-field hover:bg-muted inline-flex h-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full px-3 text-xs font-semibold',
                  assignedAgentId ? 'text-primary' : 'text-muted-foreground'
                )}
              >
                <UserPlus className="h-3 w-3" />
                <span className="hidden xl:inline">{assignLabel}</span>
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="border-border bg-popover"
              >
                {assignableProfiles.length === 0 ? (
                  <DropdownMenuItem
                    disabled
                    className="text-muted-foreground text-sm"
                  >
                    {t('noTeammates')}
                  </DropdownMenuItem>
                ) : (
                  assignableProfiles.map((p) => {
                    const isSelected = p.user_id === assignedAgentId;
                    const presence = getPresence(p.user_id);
                    return (
                      <DropdownMenuItem
                        key={p.id}
                        onClick={() => handleAssignChange(p.user_id)}
                        className={cn(
                          'text-sm',
                          isSelected
                            ? 'text-primary'
                            : 'text-popover-foreground'
                        )}
                      >
                        <PresenceDot
                          status={presence}
                          label={presenceLabel(
                            presence,
                            getRow(p.user_id)?.last_seen_at ?? null,
                            now
                          )}
                          className="mr-2"
                        />
                        <span className="flex-1">
                          {p.full_name}
                          {p.user_id === user?.id ? t('me') : ''}
                        </span>
                        {isSelected && <Check className="ml-2 h-3 w-3" />}
                      </DropdownMenuItem>
                    );
                  })
                )}
                {assignedAgentId && (
                  <>
                    <DropdownMenuSeparator className="bg-border" />
                    <DropdownMenuItem
                      onClick={() => handleAssignChange(null)}
                      className="text-muted-foreground text-sm"
                    >
                      {t('unassign')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span
              className={cn(
                'bg-inbox-field inline-flex h-8 items-center justify-center gap-1 rounded-full px-3 text-xs font-semibold',
                assignedAgentId ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <UserPlus className="h-3 w-3" />
              <span className="hidden xl:inline">{assignLabel}</span>
            </span>
          )}
        </div>
      </div>
      </>
      )}

      {/* Messages Area */}
      <div
        ref={scrollRef}
        onScroll={handleMessagesScroll}
        className="flex-1 overflow-y-auto px-4 py-4 lg:px-6"
      >
        {/* Older page loading — zero-height sticky overlay, so it never
            shifts the messages the reader is looking at. */}
        {loadingOlder && (
          <div className="sticky top-0 z-10 flex h-0 justify-center">
            <div className="bg-card mt-1 rounded-full p-1.5 shadow-sm">
              <div className="border-primary h-4 w-4 animate-spin rounded-full border-2 border-t-transparent" />
            </div>
          </div>
        )}
        {/* Spinner only for a chat with nothing to show yet — a reopened
            one shows its cached messages while the refetch runs. */}
        {loading && messages.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <div className="border-primary h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
          </div>
        ) : loadFailed && messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-12">
            <p className="text-muted-foreground text-sm">{t('messagesLoadFailed')}</p>
            <button
              type="button"
              onClick={() => setRetryToken((n) => n + 1)}
              className="bg-primary text-primary-foreground rounded-full px-4 py-1.5 text-sm font-medium"
            >
              {t('messagesLoadRetry')}
            </button>
          </div>
        ) : messages.length === 0 && threadCalls.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12">
            <p className="text-muted-foreground text-sm">
              {t('noMessagesYet')}
            </p>
            <p className="text-muted-foreground text-xs">
              {canTemplates
                ? t('sendTemplateHint')
                : t('sendTemplateHintNoTemplates')}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* A chat that so far is only calls (a customer who called and
                never wrote) gets its own date separator. */}
            {messages.length === 0 && threadCalls[0] && (
              <div className="flex items-center justify-center">
                <span className="bg-muted text-muted-foreground rounded-full px-3 py-1 text-[10px] font-medium">
                  {formatDateSeparator(threadCalls[0].created_at, t, embedded)}
                </span>
              </div>
            )}
            {callsByAnchor.get(CALLS_START)?.map((c) => (
              <CallLogChip key={c.id} call={c} />
            ))}
            {messageGroups.map((group) => (
              <div key={group.date}>
                {/* Date separator */}
                <div className="mb-4 flex items-center justify-center">
                  <span className="bg-muted text-muted-foreground rounded-full px-3 py-1 text-[10px] font-medium">
                    {formatDateSeparator(group.date, t, embedded)}
                  </span>
                </div>
                {/* Messages */}
                <div className="space-y-2">
                  {group.messages.map((msg) => (
                    <Fragment key={msg.id}>
                      <MessageRow
                        message={msg}
                        parent={
                          msg.reply_to_message_id
                            ? (messagesById.get(msg.reply_to_message_id) ??
                              quotedParents.get(msg.reply_to_message_id) ??
                              null)
                            : null
                        }
                        customerLabel={
                          contact?.name ||
                          contact?.phone ||
                          contact?.whatsapp_user_id ||
                          'Unknown'
                        }
                        highlighted={highlightedId === msg.id}
                        searchHit={jumpTarget?.messageId === msg.id}
                        reactions={reactionsByMessageId.get(msg.id)}
                        currentUserId={user?.id}
                        handlers={rowHandlers}
                        onOpenMedia={handleMediaChange}
                      />
                      {callsByAnchor.get(msg.id)?.map((c) => (
                        <CallLogChip key={c.id} call={c} />
                      ))}
                    </Fragment>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* AI auto-reply banner — take over an active bot, or resume it
          after a handoff. Renders nothing unless the account has
          auto-reply configured. */}
      <AiThreadBanner
        conversationId={conversation.id}
        disabled={conversation.ai_autoreply_disabled ?? false}
        handoffSummary={conversation.ai_handoff_summary}
        assignedAgentId={assignedAgentId}
        currentUserId={user?.id}
        onChange={(patch) => {
          if ('assigned_agent_id' in patch) {
            onAssignChange(conversation.id, patch.assigned_agent_id ?? null);
          }
        }}
      />

      {/* Composer */}
      {/* One composer per chat: a staged photo, a recording or the "/" menu
          must never carry over to the next customer. */}
      <MessageComposer
        key={conversation.id}
        ref={composerRef}
        conversationId={conversation.id}
        sessionExpired={sessionInfo.expired}
        awaitingCustomer={sessionInfo.awaitingCustomer}
        channel={channel}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        onSendInteractive={handleSendInteractive}
        onOpenTemplates={handleOpenTemplates}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
      />

      <TemplatePicker
        open={templateModalOpen}
        onOpenChange={setTemplateModalOpen}
        onSelect={handleSendTemplate}
      />

      {/* Full-size viewer for the thread's images/videos. Renders nothing
          until a bubble opens it. */}
      <MediaLightbox
        items={mediaGallery}
        activeId={mediaMessageId}
        onActiveIdChange={handleMediaChange}
        contactLabel={contactDisplayName}
      />
    </div>
  );
}
