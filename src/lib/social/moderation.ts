// ============================================================
// Comment agent for Facebook / Instagram (migration 105).
//
// Runs on every new or edited comment the webhook delivers, 24 h:
//   'off'      nothing changes;
//   'observe'  comments are answered as always, and what the agent would
//              have done is only written down;
//   'on'       the agent decides: private message, hide, alert.
// Order matters: the private message goes first and the comment is only
// hidden once the person has been reached, so a customer is never lost.
// Only a listed word hides without that — and then there is an alert.
// Nothing is ever deleted — hiding can be undone from the app.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { CHANNEL_LABEL, type SocialChannel } from '@/lib/channels/types'
import { sendPushToUser } from '@/lib/notifications/push-send'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  DEFAULT_HIDE_WORDS,
  classifyComment,
  decideComment,
  matchHideWord,
  type AlertReason,
  type Classification,
  type CommentDecision,
} from './comment-classify'
import { setCommentHidden } from './graph'
import { sendAlertToHub } from './hub-alert'
import type { SocialCommentEvent } from './parse'

export type ModerationMode = 'off' | 'observe' | 'on'

export interface ModerationSettings {
  mode: ModerationMode
  words: string[]
}

/** 'off' when there is no row, and before migration 105. */
export async function loadModerationSettings(db: SupabaseClient, accountId: string): Promise<ModerationSettings> {
  const { data, error } = await db
    .from('social_moderation_settings')
    .select('mode, words')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) console.warn('[comment-agent] settings not read:', error.message)
  const row = data as { mode?: string; words?: string[] | null } | null
  return {
    mode: row?.mode === 'on' || row?.mode === 'observe' ? row.mode : 'off',
    words: row?.words ?? [...DEFAULT_HIDE_WORDS],
  }
}

/** What answering a comment ended in, from the agent's point of view. */
export type ReachResult = 'sent' | 'already' | 'failed'

/** A comment of any network (TikTok's come from lib/tiktok/comments). */
export type ModeratedComment = Omit<SocialCommentEvent, 'channel'> & { channel: SocialChannel }

export interface ModerationDeps {
  /** TikTok: its own decision table and way of hiding. Default: Meta's. */
  decide?: (classification: Classification, word: string | null) => CommentDecision
  hide?: () => Promise<string | null>
  /** Record and act, but alert nobody (an old comment found late). */
  quiet?: boolean
  /** Private message, with the public reply under the comment if asked. */
  reachPrivately: (opts: { publicReply: boolean }) => Promise<ReachResult>
  /** The normal automatic reply (public + private), if it's switched on. */
  answerAsToday: () => Promise<void>
}

interface ConfigForModeration {
  account_id: string
  access_token: string
}

const TABLE = 'social_comment_moderation'

/** Hide or show one comment in Meta. Returns an error message or null. */
export async function applyHidden(
  config: Pick<ConfigForModeration, 'access_token'>,
  channel: SocialCommentEvent['channel'],
  commentId: string,
  hidden: boolean,
): Promise<string | null> {
  try {
    await setCommentHidden({ channel, commentId, hidden, accessToken: decrypt(config.access_token) })
    return null
  } catch (err) {
    return (err instanceof Error ? err.message : String(err)).slice(0, 500)
  }
}

/** Claims the comment. False = already reviewed with this same text. */
async function claim(
  db: SupabaseClient,
  accountId: string,
  comment: ModeratedComment,
  mode: 'observe' | 'on',
): Promise<{ ok: boolean; alreadyHidden: boolean }> {
  const { error } = await db.from(TABLE).insert({
    channel: comment.channel,
    comment_id: comment.commentId,
    account_id: accountId,
    post_id: comment.postId,
    commenter_name: comment.commenterName,
    comment_text: comment.text,
    mode,
    // TikTok's sweep brings comments that are days old: "Redes" sorts and
    // cuts its list by this date.
    ...(comment.channel === 'tiktok' ? { created_at: new Date(comment.timestamp).toISOString() } : {}),
  })
  if (!error) return { ok: true, alreadyHidden: false }
  if (!isUniqueViolation(error)) {
    console.error(`[comment-agent] claim failed — ${comment.commentId} skipped:`, error.message)
    return { ok: false, alreadyHidden: false }
  }
  if (!comment.edited) return { ok: false, alreadyHidden: false }

  // Edited after it was reviewed: look again only if the text changed.
  const { data } = await db
    .from(TABLE)
    .select('comment_text, hidden')
    .eq('channel', comment.channel)
    .eq('comment_id', comment.commentId)
    .maybeSingle()
  const row = data as { comment_text: string | null; hidden: boolean } | null
  if (!row || row.comment_text === comment.text) return { ok: false, alreadyHidden: false }
  await db
    .from(TABLE)
    .update({ comment_text: comment.text, mode, alert_reason: null, hide_error: null })
    .eq('channel', comment.channel)
    .eq('comment_id', comment.commentId)
  return { ok: true, alreadyHidden: row.hidden }
}

export async function moderateComment(
  db: SupabaseClient,
  config: ConfigForModeration,
  comment: SocialCommentEvent | (ModeratedComment & { channel: 'tiktok' }),
  settings: ModerationSettings,
  deps: ModerationDeps,
): Promise<void> {
  if (settings.mode === 'off') return
  const acting = settings.mode === 'on'
  const claimed = await claim(db, config.account_id, comment, settings.mode)
  if (!claimed.ok) return

  const text = comment.text?.trim() ?? ''
  const word = text ? matchHideWord(text, settings.words) : null
  // A photo or sticker alone has nothing to read: answered as always.
  const classification: Classification = text
    ? await classifyComment(db, config.account_id, text)
    : { category: 'otro', sure: true }
  const decision = (deps.decide ?? decideComment)(classification, word)

  const record: Record<string, unknown> = {
    category: classification?.category ?? null,
    matched_word: word,
    wants_hide: decision.hide,
    wants_dm: decision.dm,
  }
  let alert: AlertReason | null = decision.alert

  if (acting) {
    let hide = decision.hide
    if (decision.asToday) await deps.answerAsToday()
    if (decision.dm) {
      const reached = await deps.reachPrivately({ publicReply: decision.publicReply })
      record.dm_status = reached
      if (reached === 'failed') {
        // Not reached: stays visible so somebody can answer it, unless a
        // listed word always hides it. Either way the alert says so.
        hide = decision.hide && word !== null
        alert = 'mensaje'
      }
    }
    if (hide && !claimed.alreadyHidden) {
      const hideError =
        comment.channel === 'tiktok'
          ? await (deps.hide?.() ?? 'Sin acceso a TikTok.')
          : await applyHidden(config, comment.channel, comment.commentId, true)
      record.hidden = hideError === null
      record.hide_error = hideError
      if (hideError) {
        console.error(`[comment-agent] ${comment.channel} comment ${comment.commentId} not hidden: ${hideError}`)
        alert ??= 'ocultar'
      }
    }
  }
  record.alert_reason = alert

  const { error } = await db
    .from(TABLE)
    .update(record)
    .eq('channel', comment.channel)
    .eq('comment_id', comment.commentId)
  if (error) console.error('[comment-agent] review not stored:', error.message)

  if (acting && alert && !deps.quiet) {
    const visible = !(record.hidden === true || claimed.alreadyHidden)
    // Safe to group only when nobody is left waiting because of it.
    const outageOnly =
      alert === 'ocultar' ||
      (alert === 'sin_ia' && (comment.channel === 'tiktok' || record.dm_status === 'sent' || record.dm_status === 'already'))
    await alertCommunityManagers(db, config.account_id, comment, alert, { visible, outageOnly })
  }
  console.log(
    `[comment-agent] ${comment.channel} comment ${comment.commentId}: mode=${settings.mode} category=${record.category ?? '-'} hide=${decision.hide} hidden=${record.hidden ?? false} dm=${record.dm_status ?? '-'} alert=${alert ?? '-'}`,
  )
}

// ---- Alerts -------------------------------------------------------

/** Outages repeat with every comment: one alert per account and hour,
 *  as long as each person was written to. */
const OUTAGE_ALERT_EVERY_MS = 60 * 60_000
const lastOutageAlert = new Map<string, number>()

/** Test hook. */
export function resetModerationAlerts(): void {
  lastOutageAlert.clear()
}

function alertTitle(reason: AlertReason, channelLabel: string): string {
  switch (reason) {
    case 'reclamo':
      return `⚠️ Reclamo en ${channelLabel}`
    case 'dudoso':
      return `Revisa un comentario de ${channelLabel}`
    case 'sin_ia':
      return `Comentario de ${channelLabel} sin revisar: la IA no respondió`
    case 'mensaje':
      return `No se pudo escribir por interno a un cliente de ${channelLabel}`
    case 'ocultar':
      return `No se pudo ocultar un comentario de ${channelLabel}`
  }
}

export async function communityManagerIds(db: SupabaseClient, accountId: string): Promise<string[]> {
  const { data, error } = await db
    .from('profiles')
    .select('user_id')
    .eq('account_id', accountId)
    .eq('account_role', 'community_manager')
  if (error) console.error('[comment-agent] community managers not read:', error.message)
  return ((data ?? []) as { user_id: string }[]).map((p) => p.user_id)
}

/** In-app notification (PC banner through realtime) + push to the phone. */
export async function notifyCommentAlert(
  db: SupabaseClient,
  accountId: string,
  userIds: string[],
  { title, body }: { title: string; body: string },
): Promise<void> {
  const { error } = await db
    .from('notifications')
    .insert(userIds.map((user_id) => ({ account_id: accountId, user_id, type: 'comment_alert', title, body })))
  if (error) console.error('[comment-agent] notification not stored:', error.message)
  await Promise.all(
    userIds.map((id) => sendPushToUser(id, { title, body, data: { route: '/agents?tab=comments' } })),
  )
}

async function alertCommunityManagers(
  db: SupabaseClient,
  accountId: string,
  comment: ModeratedComment,
  reason: AlertReason,
  { visible, outageOnly }: { visible: boolean; outageOnly: boolean },
): Promise<void> {
  if (outageOnly) {
    const key = `${accountId}|${reason}`
    const last = lastOutageAlert.get(key)
    if (last !== undefined && Date.now() - last < OUTAGE_ALERT_EVERY_MS) return
    lastOutageAlert.set(key, Date.now())
  }
  try {
    const userIds = await communityManagerIds(db, accountId)
    const title = alertTitle(reason, CHANNEL_LABEL[comment.channel])
    const text = (comment.text ?? '').replace(/\s+/g, ' ').trim()
    const quote = text.length > 140 ? `${text.slice(0, 139)}…` : text
    const body = `${comment.commenterName ?? 'Alguien'}: “${quote}”. ${visible ? 'Sigue visible.' : 'Ya se ocultó.'}`
    if (userIds.length > 0) {
      await notifyCommentAlert(db, accountId, userIds, { title, body })
    } else if (!(await sendAlertToHub({ title, body }))) {
      console.warn('[comment-agent] alert without recipient: no Community Manager here nor on the hub')
    }
  } catch (err) {
    console.error('[comment-agent] alert failed:', err)
  }
}
