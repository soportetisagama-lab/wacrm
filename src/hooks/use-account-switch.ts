"use client";

import { useSyncExternalStore } from "react";

import { SWITCH_FLAG_COOKIE, hasSwitchFlag } from "@/lib/auth/account-switch";

/** True while an admin is signed in as another member ("Cambiar cuenta"). */
export function isAccountSwitchActive(): boolean {
  return typeof document !== "undefined" && hasSwitchFlag(document.cookie);
}

/** Drop the readable flag (the httpOnly one is cleared by the server). */
export function clearAccountSwitchFlag(): void {
  if (typeof document === "undefined") return;
  document.cookie = `${SWITCH_FLAG_COOKIE}=; Max-Age=0; path=/; SameSite=Lax; Secure`;
}

// The flag only changes across full page loads (switch / return both
// navigate), so there is nothing to subscribe to.
const subscribe = () => () => {};

/** React view of isAccountSwitchActive() — false during SSR. */
export function useAccountSwitchActive(): boolean {
  return useSyncExternalStore(subscribe, isAccountSwitchActive, () => false);
}
