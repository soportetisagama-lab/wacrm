import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { isWithinBusinessHours } from "@/lib/flows/business-hours";
import { findPendingReplies } from "@/lib/notifications/pending-replies";

// The assigned chats the signed-in agent still has to answer. `ids` feeds
// the inbox filter "Por responder"; `count` is for the web's
// PendingRepliesReminder and is always 0 outside business hours, so the
// reminder stays quiet then.
export async function GET() {
  let ctx;
  try {
    ctx = await getCurrentAccount();
  } catch (err) {
    return toErrorResponse(err);
  }

  try {
    const pending = await findPendingReplies(supabaseAdmin(), { agentId: ctx.userId });
    const ids = pending.get(ctx.userId) ?? [];
    return NextResponse.json({ count: isWithinBusinessHours() ? ids.length : 0, ids });
  } catch (err) {
    console.error("[reminders] pending-replies failed:", err);
    return NextResponse.json({ error: "count failed" }, { status: 500 });
  }
}
