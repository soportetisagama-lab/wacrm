import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import {
  MESSAGE_SEARCH_LIMIT,
  MESSAGE_SEARCH_MIN,
  messageSearchFilters,
  type MessageHit,
} from "@/lib/inbox/message-search";

/**
 * GET /api/inbox/message-search?q=…&customer=1&agent=<user id>
 *
 * Newest messages containing every word of `q`, in the chats the caller
 * can see. Two steps, because scanning the table under RLS evaluates the
 * chat permissions for every message (up to 16 s in Retail):
 *   1. the service role finds the ids, within the caller's account;
 *   2. the caller's own session reads those ids, so RLS has the last word
 *      on what is returned.
 */
export async function GET(request: Request) {
  try {
    const { supabase, userId, accountId, role } = await getCurrentAccount();
    const limit = checkRateLimit(`message-search:${userId}`, { limit: 90, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);

    const params = new URL(request.url).searchParams;
    const query = (params.get("q") ?? "").trim().slice(0, 100);
    if (query.length < MESSAGE_SEARCH_MIN) return NextResponse.json({ hits: [] });
    // An Asesor only sees their own chats: search just those, so the limit
    // isn't used up by messages step 2 would drop.
    const agent = role === "agent" ? userId : params.get("agent");
    if (agent && !/^[0-9a-f-]{36}$/i.test(agent)) {
      return NextResponse.json({ error: "Invalid agent" }, { status: 400 });
    }

    let find = supabaseAdmin()
      .from("messages")
      .select("id, conversations!inner(account_id, assigned_agent_id, channel)")
      .eq("conversations.account_id", accountId);
    for (const filter of messageSearchFilters(query)) find = find.or(filter);
    if (params.get("customer") === "1") find = find.eq("sender_type", "customer");
    if (agent) find = find.eq("conversations.assigned_agent_id", agent);
    if (role === "community_manager") find = find.neq("conversations.channel", "whatsapp");
    const { data: found, error: findError } = await find
      .order("created_at", { ascending: false })
      .limit(MESSAGE_SEARCH_LIMIT)
      .abortSignal(request.signal);
    if (findError) throw new Error(findError.message);
    if (!found?.length) return NextResponse.json({ hits: [] });

    const { data, error } = await supabase
      .from("messages")
      .select("id, conversation_id, sender_type, content_text, transcript, created_at")
      .in("id", found.map((m) => m.id as string))
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return NextResponse.json({ hits: (data ?? []) as MessageHit[] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
