// ============================================================
// "Cambiar cuenta" — server-only side (cookies + Supabase Auth).
// Pure rules live in ./account-switch.ts. Used by the routes under
// src/app/api/account/switch.
//
// Who counts as "the admin": when a switch is active, the REAL admin
// stored in the sealed cookie (re-checked against the DB on every call,
// so a demoted admin loses access at once); otherwise the signed-in
// user. The impersonated member's own role never grants access.
// ============================================================

import { cookies } from 'next/headers';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  SWITCH_COOKIE,
  SWITCH_FLAG_COOKIE,
  openSwitchPayload,
  sealSwitchPayload,
  switchCookieOptions,
  switchMatchesCurrentUser,
  type SwitchMember,
  type SwitchPayload,
} from './account-switch';
import { canSwitchAccount, isAccountRole } from './roles';

export interface MemberRow extends SwitchMember {
  full_name: string | null;
  email: string | null;
  avatar_url: string | null;
}

const MEMBER_COLUMNS = 'user_id, account_id, account_role, status, full_name, email, avatar_url';

export async function loadMember(userId: string): Promise<MemberRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('profiles')
    .select(MEMBER_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) {
    console.error('[account-switch] profile lookup failed:', error.message);
    return null;
  }
  return (data as MemberRow | null) ?? null;
}

export function isActiveAdmin(m: MemberRow | null): m is MemberRow {
  return (
    !!m &&
    isAccountRole(m.account_role) &&
    canSwitchAccount(m.account_role) &&
    (!m.status || m.status === 'active')
  );
}

export interface SwitchActor {
  /** SSR client — writes session cookies on this response. */
  supabase: SupabaseClient;
  /** Who the browser is signed in as now. */
  currentUserId: string;
  /** The real admin. */
  admin: MemberRow;
  /** Active switch, or null when the admin is on their own session. */
  payload: SwitchPayload | null;
}

/** Read the sealed cookie bound to `currentUserId` (null if unusable). */
export async function readSwitch(currentUserId: string | null): Promise<SwitchPayload | null> {
  const store = await cookies();
  const payload = openSwitchPayload(store.get(SWITCH_COOKIE)?.value, Date.now(), decrypt);
  return switchMatchesCurrentUser(payload, currentUserId) ? payload : null;
}

/**
 * Resolve the real admin for this request, or null when the caller has
 * no right to the switch page (not signed in / not an active admin).
 */
export async function resolveSwitchActor(): Promise<SwitchActor | null> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const payload = await readSwitch(user.id);
  if (payload) {
    const admin = await loadMember(payload.adminUserId);
    if (!isActiveAdmin(admin) || admin.account_id !== payload.accountId) return null;
    return { supabase, currentUserId: user.id, admin, payload };
  }

  const me = await loadMember(user.id);
  if (!isActiveAdmin(me)) return null;
  return { supabase, currentUserId: user.id, admin: me, payload: null };
}

/** Store the sealed admin session + the readable flag. */
export async function writeSwitchCookies(payload: SwitchPayload): Promise<void> {
  const store = await cookies();
  store.set(SWITCH_COOKIE, sealSwitchPayload(payload, encrypt), switchCookieOptions(true));
  store.set(SWITCH_FLAG_COOKIE, '1', switchCookieOptions(false));
}

export async function clearSwitchCookies(): Promise<void> {
  const store = await cookies();
  store.set(SWITCH_COOKIE, '', { ...switchCookieOptions(true), maxAge: 0 });
  store.set(SWITCH_FLAG_COOKIE, '', { ...switchCookieOptions(false), maxAge: 0 });
}

/** True when the request carries any switch cookie (valid or not). */
export async function hasSwitchCookie(): Promise<boolean> {
  const store = await cookies();
  return !!store.get(SWITCH_COOKIE)?.value || store.get(SWITCH_FLAG_COOKIE)?.value === '1';
}

/**
 * Sign the browser in as `target` (session cookies written through the
 * SSR client). Mints a one-time magic-link token with the service role
 * and redeems it server-side — no email is sent.
 */
export async function signInAs(supabase: SupabaseClient, targetUserId: string): Promise<boolean> {
  const admin = supabaseAdmin();
  const { data: userData, error: userErr } = await admin.auth.admin.getUserById(targetUserId);
  const email = userData?.user?.email;
  if (userErr || !email) {
    console.error('[account-switch] target has no auth email:', userErr?.message);
    return false;
  }
  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  const tokenHash = link?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    console.error('[account-switch] generateLink failed:', linkErr?.message);
    return false;
  }
  const { data: verified, error: verifyErr } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type: 'magiclink',
  });
  if (verifyErr || verified.user?.id !== targetUserId) {
    console.error('[account-switch] verifyOtp failed:', verifyErr?.message);
    return false;
  }
  return true;
}
