// ============================================================
// "Cambiar cuenta" — pure helpers (no I/O) for the admin account
// switch, same idea as XLR8's cambiar_cuenta.php: an owner/admin signs
// in as another member of the SAME account and can go back to their own
// session with the floating "Volver a administrador" button.
//
// The admin's own session (refresh token) is kept in an httpOnly cookie,
// encrypted + authenticated with AES-256-GCM via the existing
// ENCRYPTION_KEY (src/lib/whatsapp/encryption.ts). A second, readable
// flag cookie only tells the browser "a switch is active" (no data in
// it) so headless effects like the presence heartbeat can stay quiet.
//
// Server-side flow: src/lib/auth/account-switch-server.ts and
// src/app/api/account/switch/*.
// ============================================================

import { canSwitchAccount, isAccountRole, roleRank } from './roles';

/** httpOnly cookie with the sealed admin session. */
export const SWITCH_COOKIE = 'wacrm_switch';
/** Readable flag cookie ("1") — no data, just "a switch is active". */
export const SWITCH_FLAG_COOKIE = 'wacrm_switch_on';
/** Page with the member list. */
export const SWITCH_PAGE = '/cambiar-cuenta';
/** A switch lasts at most this long; after it the cookie is invalid. */
export const SWITCH_MAX_AGE_S = 12 * 60 * 60;

export interface SwitchPayload {
  v: 1;
  /** The real admin (who started the switch). */
  adminUserId: string;
  /** Account both users belong to. */
  accountId: string;
  /** Member the admin is currently signed in as. */
  targetUserId: string;
  /** Admin's refresh token, used to restore their session. */
  refreshToken: string;
  /** Expiry, epoch ms. */
  exp: number;
}

type Seal = (plain: string) => string;
type Unseal = (sealed: string) => string;

/** Serialize + encrypt a payload into the cookie value. */
export function sealSwitchPayload(payload: SwitchPayload, seal: Seal): string {
  return seal(JSON.stringify(payload));
}

/**
 * Decrypt + validate a cookie value. Returns null for anything that is
 * missing, tampered (GCM auth fails), malformed or expired.
 */
export function openSwitchPayload(
  value: string | null | undefined,
  now: number,
  unseal: Unseal,
): SwitchPayload | null {
  if (!value) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(unseal(value));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const str = (k: string) => typeof p[k] === 'string' && (p[k] as string).length > 0;
  if (p.v !== 1) return null;
  if (!str('adminUserId') || !str('accountId') || !str('targetUserId') || !str('refreshToken')) {
    return null;
  }
  if (typeof p.exp !== 'number' || !Number.isFinite(p.exp) || p.exp <= now) return null;
  return {
    v: 1,
    adminUserId: p.adminUserId as string,
    accountId: p.accountId as string,
    targetUserId: p.targetUserId as string,
    refreshToken: p.refreshToken as string,
    exp: p.exp,
  };
}

/** Options for both cookies (the flag one is not httpOnly). */
export function switchCookieOptions(httpOnly: boolean) {
  return {
    httpOnly,
    secure: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: SWITCH_MAX_AGE_S,
  };
}

export interface SwitchMember {
  user_id: string;
  account_id: string | null;
  account_role: string | null;
  status?: string | null;
}

export type SwitchDenial =
  | 'not_admin'
  | 'admin_inactive'
  | 'other_account'
  | 'target_inactive'
  | 'target_is_admin_self'
  | 'already_current'
  | 'target_outranks';

/**
 * May `admin` (the real admin, never the impersonated member) switch
 * into `target`? Returns null when allowed, or the denial reason.
 * `currentUserId` is who the browser is signed in as right now.
 */
export function checkSwitchTarget(
  admin: SwitchMember,
  target: SwitchMember | null,
  currentUserId: string,
): SwitchDenial | null {
  if (!isAccountRole(admin.account_role) || !canSwitchAccount(admin.account_role)) {
    return 'not_admin';
  }
  if (admin.status && admin.status !== 'active') return 'admin_inactive';
  if (!target || !admin.account_id || target.account_id !== admin.account_id) {
    return 'other_account';
  }
  if (target.status && target.status !== 'active') return 'target_inactive';
  // Going back to yourself is "Volver a administrador", not a switch.
  if (target.user_id === admin.user_id) return 'target_is_admin_self';
  if (target.user_id === currentUserId) return 'already_current';
  // Nunca hacia un rol más alto (un admin no puede entrar como owner).
  if (!isAccountRole(target.account_role)) return 'target_outranks';
  if (roleRank(target.account_role) > roleRank(admin.account_role)) return 'target_outranks';
  return null;
}

/**
 * Is a stored switch still usable by the browser signed in as
 * `currentUserId`? It must belong to that exact impersonated member —
 * so a cookie left behind after a sign-out can never hand the admin's
 * session to whoever signs in next.
 */
export function switchMatchesCurrentUser(
  payload: SwitchPayload | null,
  currentUserId: string | null | undefined,
): payload is SwitchPayload {
  return !!payload && !!currentUserId && payload.targetUserId === currentUserId;
}

/** Browser-side: is the "switch active" flag cookie set? */
export function hasSwitchFlag(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader
    .split(';')
    .some((c) => c.trim() === `${SWITCH_FLAG_COOKIE}=1`);
}

/**
 * CSRF: el POST solo vale si viene de esta misma app. Sin cabecera Origin
 * (algunos navegadores antiguos) se acepta; la cookie SameSite=Lax cubre ese caso.
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  try {
    return !!host && new URL(origin).host === host.split(',')[0].trim();
  } catch {
    return false;
  }
}
