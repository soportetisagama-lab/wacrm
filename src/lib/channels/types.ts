// ============================================================
// Messaging channels (migration 080).
//
// Every contact and conversation belongs to exactly one channel.
// WhatsApp is the default for every row that predates the migration (and
// for any row read before the migration runs: the column is then simply
// absent, so `channelOf` falls back to 'whatsapp').
//
// 'tiktok' (DMs of the TikTok Business account, lib/tiktok) is served by
// the same social pipeline as Instagram/Messenger. It stays inert until an
// admin connects it in Settings (TIKTOK_APP_ID / TIKTOK_APP_SECRET set and
// migration 087 run): nothing creates TikTok rows before that.
// ============================================================

export const CHANNELS = ['whatsapp', 'instagram', 'messenger', 'tiktok'] as const
export type Channel = (typeof CHANNELS)[number]

/**
 * Every non-WhatsApp messaging channel: no phone, contact keyed by
 * channel_user_id, served by lib/social (inbound pipeline, send, bot).
 */
export const SOCIAL_CHANNELS = ['instagram', 'messenger', 'tiktok'] as const
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number]

/** The social channels reached through Meta's Messenger Platform (Graph Send API). */
export const META_SOCIAL_CHANNELS = ['instagram', 'messenger'] as const
export type MetaSocialChannel = (typeof META_SOCIAL_CHANNELS)[number]

export function isChannel(value: unknown): value is Channel {
  return typeof value === 'string' && (CHANNELS as readonly string[]).includes(value)
}

export function isSocialChannel(value: unknown): value is SocialChannel {
  return typeof value === 'string' && (SOCIAL_CHANNELS as readonly string[]).includes(value)
}

export function isMetaSocialChannel(value: unknown): value is MetaSocialChannel {
  return typeof value === 'string' && (META_SOCIAL_CHANNELS as readonly string[]).includes(value)
}

/** Channel of a contact/conversation row; anything unknown or missing → whatsapp. */
export function channelOf(row: { channel?: string | null } | null | undefined): Channel {
  const value = row?.channel
  return isChannel(value) ? value : 'whatsapp'
}

/** Human label shown in the UI (brand names: not translated). */
export const CHANNEL_LABEL: Record<Channel, string> = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  messenger: 'Facebook',
  tiktok: 'TikTok',
}

/**
 * Meta's standard messaging window for Instagram and Messenger: a business
 * may reply freely for 24 h after the person's last message. (Outside it
 * only message tags such as HUMAN_AGENT apply, which this CRM doesn't use.)
 * TikTok uses the same 24 h here (see lib/tiktok/api.ts).
 */
export const SOCIAL_MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000

export function isWithinMessagingWindow(
  lastCustomerMessageAt: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!lastCustomerMessageAt) return false
  const at =
    lastCustomerMessageAt instanceof Date
      ? lastCustomerMessageAt.getTime()
      : Date.parse(lastCustomerMessageAt)
  if (Number.isNaN(at)) return false
  return now.getTime() - at < SOCIAL_MESSAGING_WINDOW_MS
}

/**
 * Who can see Instagram/Messenger/TikTok chats. Mirrors the SQL helper
 * can_view_social_channel() (migration 103, which is what actually
 * enforces it through RLS): WhatsApp is never restricted here. Asesores
 * (agent) NEVER see social chats, even when one is assigned to them (the
 * lead was derived to them and they serve it by WhatsApp in XLR8) and
 * whatever "Mostrar estos chats también a los asesores" says. Every other
 * role (owner, admin, gerencia, jefe_linea, atc, viewer, analista) sees
 * them; Community Manager always sees Instagram/Messenger/TikTok.
 * `showToAgents` is kept for the settings toggle but no longer opens
 * social chats to Asesores.
 */
export function canViewChannel(args: {
  channel: Channel
  role: string
  showToAgents?: boolean
}): boolean {
  if (args.channel === 'whatsapp') return true
  if (args.role === 'community_manager') return isSocialChannel(args.channel)
  return isRoleAllowedSocialChats(args.role)
}

/**
 * True for the roles that see Facebook/Instagram/TikTok chats (and the
 * inbox "Canal" filter): everyone except the Asesor (agent). Unknown or
 * missing role = no.
 */
export function isRoleAllowedSocialChats(role: string | null | undefined): boolean {
  return !!role && role !== 'agent'
}

/**
 * Client-side mirror for the inbox: true when a conversation/contact row
 * may be shown to `role` (see canViewChannel). A role not loaded yet
 * (null/'') hides nothing — RLS already decided what came back.
 */
export function canRoleSeeRow(role: string | null | undefined, row: { channel?: string | null } | null | undefined): boolean {
  const channel = channelOf(row)
  if (channel === 'whatsapp' || !role) return true
  return canViewChannel({ channel, role })
}

/** Inbox channel filter: all, WhatsApp only, or Meta (Messenger + Instagram). */
export type InboxChannelFilter = 'all' | 'whatsapp' | 'meta'

export function matchesChannelFilter(
  row: { channel?: string | null } | null | undefined,
  filter: InboxChannelFilter,
): boolean {
  if (filter === 'all') return true
  const channel = channelOf(row)
  return filter === 'whatsapp' ? channel === 'whatsapp' : isMetaSocialChannel(channel)
}

/**
 * Features that only exist on WhatsApp (templates, broadcasts, calls,
 * line transfers, reactions, XLR8 sync…) need a phone number; contacts
 * from other channels never have one, so these features must skip them.
 */
export function supportsWhatsAppFeatures(row: {
  channel?: string | null
  phone?: string | null
}): boolean {
  return channelOf(row) === 'whatsapp' && !!row.phone
}
