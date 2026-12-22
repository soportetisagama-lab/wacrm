// ============================================================
// Account role helpers — pure, unit-testable, no I/O.
//
// Mirrors the `account_role_enum` Postgres type from migration
// 017_account_sharing.sql (extended in 037 with gerencia / jefe_linea
// / atc). The hierarchy is intentionally a flat ordinal (owner=7 …
// viewer=1) — it matches the same CASE expression the
// `is_account_member(account_id, min_role)` SQL helper uses, so
// server-side TypeScript guards and database-side RLS speak the same
// language.
//
// Predicates (`canManageMembers`, `canEditSettings`, …) are the
// single source of truth for "what can this role do?" — both
// API route guards and UI gates should call them rather than
// open-coding their own role checks. That keeps role-policy
// changes a one-file diff.
//
// Business role mapping (see migration 037 for the full rationale):
//   Administrador -> owner        Gerencia -> gerencia
//   Jefe de Línea -> jefe_linea   ATC      -> atc
//   Asesor        -> agent        Analista -> analista
//   Community Manager -> community_manager
// `admin` and `viewer` are not part of that 5-role business mapping
// but remain valid, functioning roles (admin = generic technical
// power role, not offered at invite time; viewer = unrestricted
// read-only, unchanged).
// ============================================================

export type AccountRole =
  | 'owner'
  | 'admin'
  | 'gerencia'
  | 'jefe_linea'
  | 'atc'
  | 'agent'
  | 'viewer'
  | 'analista'
  | 'community_manager';

/**
 * Ordered list of every valid role, lowest privilege first.
 *
 * gerencia / jefe_linea / atc sit BETWEEN agent and admin on purpose:
 * that placement is what lets every existing agent-gated policy
 * (contacts/deals/broadcasts/automations/flows) and every existing
 * admin-gated policy (tags/pipelines/whatsapp_config/message_templates/
 * custom_fields) keep working for the new roles with no SQL changes —
 * see the header comment on supabase/migrations/037_extend_account_roles.sql.
 *
 * jefe_linea currently has the exact same effective scope as gerencia
 * (both account-wide) — there is no teams/lines table yet to give
 * Jefe de Línea real per-team scoping. Its rank position here is a
 * placeholder for when that lands; it does not currently do anything
 * on its own (see the jefe_linea branch of can_view_conversation in
 * supabase/migrations/039_conversation_visibility_by_role.sql).
 */
export const ACCOUNT_ROLES: readonly AccountRole[] = [
  'analista',
  'viewer',
  'agent',
  'community_manager',
  'atc',
  'jefe_linea',
  'gerencia',
  'admin',
  'owner',
] as const;

/**
 * Numeric rank of a role. Higher = more privileged. Mirrors the
 * CASE expression in `is_account_member` so JS/SQL stay aligned.
 */
export function roleRank(role: AccountRole): number {
  switch (role) {
    case 'owner':
      return 7;
    case 'admin':
      return 6;
    case 'gerencia':
      return 5;
    case 'jefe_linea':
      return 4;
    case 'atc':
      return 3;
    case 'agent':
    // Community Manager writes like an Asesor (send messages, create/edit
    // contacts) but has no supervisor rank: everything it gets beyond
    // that (assign, resume AI, draft with AI) comes from explicit lists
    // below. Same rank in is_account_member (migration 083).
    case 'community_manager':
      return 2;
    case 'viewer':
    // Analista is read-only like viewer (same rank in is_account_member,
    // migration 075) — it differs only in what the sidebar shows.
    case 'analista':
      return 1;
  }
}

/**
 * True iff `role` is at least as privileged as `min`. Use this
 * for any "user has at least admin" / "at least agent" checks.
 */
export function hasMinRole(role: AccountRole, min: AccountRole): boolean {
  return roleRank(role) >= roleRank(min);
}

/** Type-narrow an unknown string into a valid `AccountRole`. */
export function isAccountRole(value: unknown): value is AccountRole {
  return (
    typeof value === 'string' &&
    (ACCOUNT_ROLES as readonly string[]).includes(value)
  );
}

// ============================================================
// Capability predicates
//
// Every UI gate and API route guard should call one of these
// instead of comparing role strings inline. Adding a capability
// = one new predicate here + one call site change per consumer.
// ============================================================

/** Owner / admin: invite, remove, change roles. */
export function canManageMembers(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: edit account-wide settings (WhatsApp config,
 * message templates, pipelines, tags, custom fields, account
 * name). Excludes per-user settings like avatar or own password.
 *
 * gerencia / jefe_linea / atc are deliberately NOT admin+ (see
 * roleRank) so this stays false for all three — they get operational
 * write access without settings access.
 */
export function canEditSettings(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin / gerencia / jefe_linea / atc / agent: write
 * operational data — send messages, create contacts, move deals, run
 * broadcasts, edit automations. Viewers are read-only.
 */
export function canSendMessages(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/**
 * Add or import contacts by hand. Same as canSendMessages except for
 * Community Manager: contacts created by hand are always WhatsApp (they
 * need a phone), a channel it never sees — its Instagram/Messenger
 * contacts arrive through the webhook. It can still edit them.
 */
export function canCreateContacts(role: AccountRole): boolean {
  return canSendMessages(role) && role !== 'community_manager';
}

/**
 * Viewer: read-only across everything. Provided as a positive
 * predicate so UI gates read naturally (`if (canViewOnly(role))`
 * shows the "Read-only" tooltip without inverting `canSendMessages`).
 */
export function canViewOnly(role: AccountRole): boolean {
  return role === 'viewer' || role === 'analista';
}

/**
 * Owner / admin / analista: the "Mensajes" report (messages sent per
 * Asesor, to estimate Meta's per-message cost). Keep in sync with the
 * role check inside message_usage() (supabase/migrations/075_message_usage_report.sql).
 */
const MESSAGE_USAGE_ROLES: readonly AccountRole[] = ['owner', 'admin', 'analista'];

export function canViewMessageUsage(role: AccountRole): boolean {
  return MESSAGE_USAGE_ROLES.includes(role);
}

/**
 * Owner / admin / analista: the Marketing group (Mensajes + Horarios de
 * contacto). Keep in sync with the marcaciones_estado RLS policy
 * (supabase/migrations/094_marcaciones_estado.sql).
 */
export function canViewMarketing(role: AccountRole): boolean {
  return MESSAGE_USAGE_ROLES.includes(role);
}

/**
 * Routes an Analista may open — everything else redirects to the Panel
 * (see DashboardShell). Settings stays reachable for their own profile.
 */
export const ANALISTA_ROUTES: readonly string[] = ['/dashboard', '/messages', '/marketing', '/settings'];

/**
 * Routes a Community Manager may open — everything else redirects to the
 * Panel (see DashboardShell). Settings stays reachable for their own profile.
 */
export const COMMUNITY_MANAGER_ROUTES: readonly string[] = [
  '/dashboard',
  '/inbox',
  '/contacts',
  // Comment agent alerts, and where notifications are switched on.
  '/notifications',
  // Only the "Comentarios" tab (canModerateComments).
  '/agents',
  // Comments of every line (canModerateComments).
  '/redes',
  '/settings',
];

/**
 * Channels a Community Manager works: Facebook Messenger, Instagram and
 * TikTok — never WhatsApp. The database enforces it through
 * can_view_conversation() / can_view_contact() (migrations 083 and 087); this list
 * is the TypeScript mirror, kept as plain strings so it doesn't depend on
 * the channels module.
 */
export const COMMUNITY_MANAGER_CHANNELS: readonly string[] = ['messenger', 'instagram', 'tiktok'];

/**
 * Place, answer, reject or hang up WhatsApp calls (/api/whatsapp/calls/*).
 * Not the viewer (read-only) nor the Community Manager, which never works
 * WhatsApp.
 */
export function canUseWhatsAppCalls(role: string | null | undefined): boolean {
  return !!role && role !== 'viewer' && role !== 'community_manager';
}

/** True iff `channel` is one a Community Manager works (missing = WhatsApp). */
export function isCommunityManagerChannel(channel: string | null | undefined): boolean {
  return !!channel && COMMUNITY_MANAGER_CHANNELS.includes(channel);
}

/**
 * May a member with `role` be the assignee of a conversation on `channel`?
 * Everyone may, except a Community Manager on anything that isn't
 * Messenger/Instagram/TikTok — an assignee gets pushes with the message text,
 * call rings and pending-reply counts for that chat. The database
 * enforces it in enforce_conversation_assignment_column() (migration 083).
 */
export function canBeAssignedConversation(
  role: string | null | undefined,
  channel: string | null | undefined,
): boolean {
  return role !== 'community_manager' || isCommunityManagerChannel(channel);
}

/**
 * `channel` of a conversation/contact row, or null. Reads it defensively
 * so callers don't depend on the row type declaring the column (only the
 * lines with social channels type it; migration 083 adds it everywhere).
 */
export function channelOfRow(row: unknown): string | null {
  if (!row || typeof row !== 'object' || !('channel' in row)) return null;
  const channel = (row as { channel?: unknown }).channel;
  return typeof channel === 'string' ? channel : null;
}

/** Route allow-list for roles that only see part of the app, or null. */
export function restrictedRoutesFor(role: AccountRole | null | undefined): readonly string[] | null {
  if (role === 'analista') return ANALISTA_ROUTES;
  if (role === 'community_manager') return COMMUNITY_MANAGER_ROUTES;
  return null;
}

/** True iff `pathname` is one of `routes` or nested under one. */
export function isRouteAllowed(routes: readonly string[], pathname: string): boolean {
  return routes.some((r) => pathname === r || pathname.startsWith(`${r}/`));
}

/**
 * Owner / admin / gerencia / jefe_linea / atc: dashboard quick-action
 * shortcuts (new contact / deal / broadcast / automation). A plain
 * agent (asesor) works the inbound conversations they're assigned,
 * not create these from scratch — keeping the tiles off their
 * dashboard avoids exposing actions outside their actual job.
 */
export function canUseQuickActions(role: AccountRole): boolean {
  return hasMinRole(role, 'atc');
}

/**
 * Owner / admin / gerencia / jefe_linea / atc: send WhatsApp template
 * messages — the only way to (re)open a conversation outside the 24h
 * window. A plain agent (asesor) only answers inside the window; once
 * it expires, ATC reopens the conversation with a template.
 */
export function canSendTemplates(role: AccountRole): boolean {
  return hasMinRole(role, 'atc');
}

/**
 * Owner / admin / gerencia / jefe_linea / atc / community_manager: the inbox "draft with
 * AI" button. A plain agent (asesor) writes their own replies — the
 * button is hidden for them and /api/ai/draft refuses the role.
 */
export function canDraftWithAi(role: AccountRole): boolean {
  // Community Manager is below ATC rank but drafts with AI in its own
  // (Instagram/Messenger) conversations.
  return hasMinRole(role, 'atc') || role === 'community_manager';
}

/**
 * Owner / admin / gerencia: delete contacts. Jefe de Línea, ATC and
 * Asesor can still create and edit them (canSendMessages) but not
 * delete. Keep in sync with the `contacts_delete` RLS policy
 * (supabase/migrations/068_contacts_delete_gerencia.sql).
 */
export function canDeleteContacts(role: AccountRole): boolean {
  return hasMinRole(role, 'gerencia');
}

/**
 * Owner / admin / community_manager: see what the comment agent did and
 * hide or show a comment by hand. Switching the agent or editing its
 * words stays with canEditSettings.
 */
export function canModerateComments(role: AccountRole): boolean {
  return canEditSettings(role) || role === 'community_manager';
}

/**
 * Owner / admin: tags they create are shared with the whole account.
 * Everyone else's tags are personal — visible only to their author
 * (and admins). Keep in sync with the tags RLS policies
 * (supabase/migrations/069_tags_personal.sql).
 */
export function canCreateSharedTags(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: put an xlr8 status tag (ASIGNADO, CERRADO, …) on a
 * contact or take it off. Everyone else can neither add nor remove
 * them. Keep in sync with the contact_tags RLS policies
 * (supabase/migrations/077 and 078).
 */
export function canManageEstadoTags(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/**
 * Owner / admin: "Cambiar cuenta" — sign in as another member of the
 * same account and come back with "Volver a administrador" (same as
 * XLR8's cambiar_cuenta). Always enforced server-side in
 * /api/account/switch, checked against the REAL admin's role.
 */
export function canSwitchAccount(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/** Owner only: irreversible destructive operations. */
export function canDeleteAccount(role: AccountRole): boolean {
  return role === 'owner';
}

/** Owner only: hand the account to another member. */
export function canTransferOwnership(role: AccountRole): boolean {
  return role === 'owner';
}

/**
 * Owner / admin / gerencia / jefe_linea: may see the Team members
 * settings section (read-only visibility into the roster) without the
 * full admin-only settings access `canEditSettings` gates. atc / agent
 * / viewer see none of Settings' Workspace group, including this one.
 */
export function canViewTeamMembers(role: AccountRole): boolean {
  return hasMinRole(role, 'jefe_linea');
}

/**
 * Owner / admin / gerencia / jefe_linea / atc / community_manager: may assign or
 * reassign a conversation's `assigned_agent_id`. Deliberately NOT a
 * `hasMinRole` check — agent (Asesor) must keep every other
 * agent-rank capability (canSendMessages) while being excluded from
 * this one, which a single ordinal rank can't express. Keep this
 * allow-list in sync with the DB-side backstop in
 * `enforce_conversation_assignment_column()`
 * (supabase/migrations/038_conversation_assignment_permission.sql, re-created
 * in 083 with community_manager) —
 * that trigger is what actually enforces this, since the UI writes
 * `assigned_agent_id` straight from the browser with no API route in
 * front of it. This predicate only drives what the UI shows/enables.
 */
const ASSIGN_CONVERSATION_ROLES: readonly AccountRole[] = [
  'owner',
  'admin',
  'gerencia',
  'jefe_linea',
  'atc',
  // Assigns/reassigns the Instagram/Messenger conversations it sees.
  'community_manager',
];

export function canAssignConversations(role: AccountRole): boolean {
  return ASSIGN_CONVERSATION_ROLES.includes(role);
}

/**
 * Who may hand a paused thread back to the AI bot ("Reanudar IA").
 * Not the Asesor: once they've answered the customer themselves the
 * bot has no business picking the conversation back up. Same
 * supervisor list as `canAssignConversations`, since resuming also
 * releases the thread's assignment.
 */
export function canResumeAi(role: AccountRole): boolean {
  return ASSIGN_CONVERSATION_ROLES.includes(role);
}
