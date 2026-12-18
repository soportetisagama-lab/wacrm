// POST /api/account/switch/clear — drop the switch cookies. Called by
// "Cerrar sesión" while signed in as another member, so a later sign-in
// on this browser never inherits the admin's stored session.

import { NextResponse } from "next/server";

import { clearSwitchCookies } from "@/lib/auth/account-switch-server";

export async function POST() {
  await clearSwitchCookies();
  return NextResponse.json({ ok: true });
}
