// GET /api/account/switch/status — is this browser in a valid switch?
// Called by the floating "Volver a administrador" button only when the
// readable flag cookie is set. A stale/invalid switch clears its cookies.

import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { clearSwitchCookies, hasSwitchCookie, readSwitch } from "@/lib/auth/account-switch-server";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const payload = await readSwitch(user?.id ?? null);
  if (!payload) {
    if (await hasSwitchCookie()) await clearSwitchCookies();
    return NextResponse.json({ active: false });
  }
  return NextResponse.json({ active: true });
}
