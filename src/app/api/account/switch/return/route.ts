// ============================================================
// POST /api/account/switch/return — "Volver a administrador".
//
// Validates the sealed cookie (bound to the member the browser is signed
// in as), restores the admin's session from its refresh token, revokes
// the impersonated session and drops the cookies. If anything is off
// (no/invalid/expired cookie, admin no longer admin) the browser is
// signed out instead.
// ============================================================

import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import {
  clearSwitchCookies,
  isActiveAdmin,
  loadMember,
  readSwitch,
} from "@/lib/auth/account-switch-server";
import { sameOrigin } from "@/lib/auth/account-switch";

export async function POST(request: Request) {
  if (!sameOrigin(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const {
    data: { session: impersonated },
  } = await supabase.auth.getSession();
  const payload = await readSwitch(user?.id ?? null);

  const signOutHere = async (reason: string) => {
    // scope 'local': only this browser's session, never the member's
    // other devices.
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    await clearSwitchCookies();
    console.info(`[account-switch] ${new Date().toISOString()} return refused (${reason}) user=${user?.id ?? "-"}`);
    return NextResponse.json({ ok: false, signedOut: true });
  };

  if (!payload) return signOutHere("invalid cookie");

  const admin = await loadMember(payload.adminUserId);
  if (!isActiveAdmin(admin) || admin.account_id !== payload.accountId) {
    return signOutHere("admin no longer allowed");
  }

  const { data, error } = await supabase.auth.refreshSession({
    refresh_token: payload.refreshToken,
  });
  if (error || data.user?.id !== payload.adminUserId) {
    return signOutHere("admin session expired");
  }

  if (impersonated?.access_token) {
    await supabaseAdmin().auth.admin.signOut(impersonated.access_token, "local").catch(() => undefined);
  }
  await clearSwitchCookies();

  console.info(
    `[account-switch] ${new Date().toISOString()} admin=${payload.adminUserId} (${admin.email ?? "?"}) ` +
      `returned from=${payload.targetUserId} account=${payload.accountId}`,
  );
  return NextResponse.json({ ok: true });
}
