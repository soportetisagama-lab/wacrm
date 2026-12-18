// ============================================================
// /api/account/switch — "Cambiar cuenta" (owner/admin only).
//
//   GET  → active members of the admin's account, for the list page.
//   POST → { userId } sign this browser in as that member. The admin's
//          own session is kept in a sealed httpOnly cookie so
//          /api/account/switch/return can restore it.
//
// Access is decided by the REAL admin (see resolveSwitchActor), never by
// the impersonated member's role. Only members of the same account.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/flows/admin-client";
import { SWITCH_MAX_AGE_S, checkSwitchTarget, sameOrigin } from "@/lib/auth/account-switch";
import {
  loadMember,
  resolveSwitchActor,
  signInAs,
  writeSwitchCookies,
  type MemberRow,
} from "@/lib/auth/account-switch-server";
import { isAccountRole } from "@/lib/auth/roles";

export async function GET() {
  const actor = await resolveSwitchActor();
  if (!actor) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { data, error } = await supabaseAdmin()
    .from("profiles")
    .select("user_id, account_id, account_role, status, full_name, email, avatar_url")
    .eq("account_id", actor.admin.account_id)
    .eq("status", "active")
    .order("full_name", { ascending: true });
  if (error) {
    console.error("[GET /api/account/switch] members fetch error:", error.message);
    return NextResponse.json({ error: "Failed to load members" }, { status: 500 });
  }

  const members = ((data ?? []) as MemberRow[])
    .filter((m) => isAccountRole(m.account_role))
    .map((m) => ({
      userId: m.user_id,
      name: m.full_name,
      email: m.email,
      avatarUrl: m.avatar_url,
      role: m.account_role,
    }));

  return NextResponse.json({
    members,
    currentUserId: actor.currentUserId,
    adminUserId: actor.admin.user_id,
    switching: !!actor.payload,
  });
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const actor = await resolveSwitchActor();
  if (!actor) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const targetId = typeof body?.userId === "string" ? body.userId.trim() : "";
  if (!targetId) {
    return NextResponse.json({ error: "userId is required" }, { status: 400 });
  }

  const target = await loadMember(targetId);
  const denial = checkSwitchTarget(actor.admin, target, actor.currentUserId);
  if (denial) {
    return NextResponse.json({ error: denial }, { status: denial === "already_current" ? 409 : 403 });
  }

  // Session we are leaving: the admin's own (keep its refresh token) or
  // the previously impersonated member's (revoke it after the switch).
  const {
    data: { session: leaving },
  } = await actor.supabase.auth.getSession();
  const refreshToken = actor.payload?.refreshToken ?? leaving?.refresh_token;
  if (!refreshToken) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const ok = await signInAs(actor.supabase, targetId);
  if (!ok) {
    return NextResponse.json({ error: "Could not switch account" }, { status: 500 });
  }

  if (actor.payload && leaving?.access_token) {
    // Only this one session of the previous member — their own devices
    // stay signed in.
    await supabaseAdmin().auth.admin.signOut(leaving.access_token, "local").catch(() => undefined);
  }

  await writeSwitchCookies({
    v: 1,
    adminUserId: actor.admin.user_id,
    accountId: actor.admin.account_id as string,
    targetUserId: targetId,
    refreshToken,
    exp: actor.payload?.exp ?? Date.now() + SWITCH_MAX_AGE_S * 1000,
  });

  console.info(
    `[account-switch] ${new Date().toISOString()} admin=${actor.admin.user_id} (${actor.admin.email ?? "?"}) ` +
      `from=${actor.currentUserId} to=${targetId} (${target?.email ?? "?"}) account=${actor.admin.account_id}`,
  );

  return NextResponse.json({ ok: true });
}
