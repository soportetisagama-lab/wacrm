// ============================================================
// "Te faltan responder N chats" reminder. A chat counts when it's
// open/pending, assigned to an agent who can see it, and the customer
// wrote something after the latest AGENT message that needs an answer
// (not a mere "ok" / "gracias") — bot replies (welcome menu, "un asesor
// te contactará") don't count as answered, the customer is still
// waiting for a person.
//
// Sent every REMINDER_EVERY_MS during business hours: as an FCM push
// to the app (flows cron → remindPendingReplies) and as a browser
// notification on the web (PendingRepliesReminder → /api/reminders/
// pending-replies). The inbox filter "Por responder" lists the same
// chats, from the same endpoint.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";
import { canRoleSeeRow } from "@/lib/channels/types";
import { isWithinBusinessHours } from "@/lib/flows/business-hours";
import { isCourtesyMessage } from "@/lib/inbox/courtesy";
import { fetchAllById } from "@/lib/inbox/fetch-all-by-id";
import { PENDING_REPLIES_URL } from "@/lib/inbox/inbox-url";
import { sendPushToUser } from "./push-send";
import { REMINDER_EVERY_MS, pendingRepliesText } from "./pending-replies-text";

/** Chats whose last activity is older than this are left out — an
 *  abandoned chat from weeks ago isn't what the reminder is about. */
const LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const ID_CHUNK = 100;
/** Supabase returns at most this many rows per request. */
const MESSAGE_PAGE = 1000;

interface ConvRow {
  id: string;
  assigned_agent_id: string;
  channel: string | null;
}
interface MsgRow {
  conversation_id: string;
  sender_type: string;
  content_type: string | null;
  content_text: string | null;
}

/** Ids of the chats each assigned agent still has to answer (agents with
 *  none are absent). Pass `agentId` for a single agent's chats only. */
export async function findPendingReplies(
  db: SupabaseClient,
  opts: { agentId?: string; now?: Date } = {},
): Promise<Map<string, string[]>> {
  const since = new Date((opts.now ?? new Date()).getTime() - LOOKBACK_MS).toISOString();

  const { rows: convs, error } = await fetchAllById<ConvRow, Error>((afterId, pageSize) => {
    let query = db
      .from("conversations")
      .select("id, assigned_agent_id, channel")
      .in("status", ["open", "pending"])
      .not("assigned_agent_id", "is", null)
      .gte("last_message_at", since);
    if (opts.agentId) query = query.eq("assigned_agent_id", opts.agentId);
    if (afterId) query = query.gt("id", afterId);
    return query.order("id").limit(pageSize);
  });
  if (error) throw error;
  const pending = new Map<string, string[]>();
  if (convs.length === 0) return pending;

  // An Asesor never sees Facebook/Instagram/TikTok chats, even assigned to
  // them: reminding about those would point at chats missing from their inbox.
  const { data: profiles, error: profilesErr } = await db
    .from("profiles")
    .select("user_id, account_role")
    .in("user_id", [...new Set(convs.map((c) => c.assigned_agent_id))]);
  if (profilesErr) throw profilesErr;
  const roleByAgent = new Map(
    ((profiles ?? []) as { user_id: string; account_role: string | null }[]).map((p) => [p.user_id, p.account_role]),
  );
  const visible = convs.filter((c) => canRoleSeeRow(roleByAgent.get(c.assigned_agent_id), c));

  for (let i = 0; i < visible.length; i += ID_CHUNK) {
    const chunk = visible.slice(i, i + ID_CHUNK);
    const waiting = new Set<string>();
    // Newest first: an agent message, or a customer one that needs an
    // answer, settles its chat. A "gracias" alone settles nothing: the
    // question before it may still be unanswered.
    const undecided = new Set(chunk.map((c) => c.id));
    for (let from = 0; undecided.size > 0; from += MESSAGE_PAGE) {
      const { data, error: msgErr } = await db
        .from("messages")
        .select("conversation_id, sender_type, content_type, content_text")
        .in("conversation_id", chunk.map((c) => c.id))
        .in("sender_type", ["customer", "agent"])
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, from + MESSAGE_PAGE - 1);
      if (msgErr) throw msgErr;
      const msgs = (data ?? []) as MsgRow[];
      for (const m of msgs) {
        if (!undecided.has(m.conversation_id)) continue;
        if (m.sender_type === "customer") {
          if (m.content_type === "text" && isCourtesyMessage(m.content_text)) continue;
          waiting.add(m.conversation_id);
        }
        undecided.delete(m.conversation_id);
      }
      if (msgs.length < MESSAGE_PAGE) break;
    }
    for (const c of chunk) {
      if (!waiting.has(c.id)) continue;
      const ids = pending.get(c.assigned_agent_id);
      if (ids) ids.push(c.id);
      else pending.set(c.assigned_agent_id, [c.id]);
    }
  }
  return pending;
}

let lastPushRunAt = 0;

/**
 * Push the reminder to every agent with pending chats, at most once
 * per REMINDER_EVERY_MS however often the cron calls this. Business
 * hours only. Best-effort — never throws.
 */
export async function remindPendingReplies(db: SupabaseClient, now: Date = new Date()): Promise<number> {
  if (!isWithinBusinessHours(now)) return 0;
  // A little slack so a cron firing every few minutes doesn't skip a
  // whole extra interval over a few seconds of drift.
  if (now.getTime() - lastPushRunAt < REMINDER_EVERY_MS - 30_000) return 0;
  lastPushRunAt = now.getTime();

  try {
    const pending = await findPendingReplies(db, { now });
    await Promise.all(
      [...pending].map(([agentId, ids]) =>
        sendPushToUser(agentId, {
          ...pendingRepliesText(ids.length),
          // One reminder on the phone, updated, instead of one more each time.
          tag: "pending-replies",
          data: { route: PENDING_REPLIES_URL },
        }),
      ),
    );
    return pending.size;
  } catch (err) {
    console.error("[pending-replies] reminder failed:", err);
    return 0;
  }
}

/** Test-only: forget the push throttle. */
export function resetPendingRepliesReminder(): void {
  lastPushRunAt = 0;
}
