// ============================================================
// What a person can do with the reviewed comments of one line: list
// them, hide / show one, reply in public. Shared by this line's own
// "Comentarios" tab and by the hub that shows every line in one place
// (through /api/v1/social/comments). Callers check who may do it.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { isSocialChannel, SOCIAL_CHANNELS, type SocialChannel } from '@/lib/channels/types'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { replyToTikTokComment, TikTokApiError } from '@/lib/tiktok/api'
import { applyTikTokHidden } from '@/lib/tiktok/comments'
import { tiktokAccessToken } from '@/lib/tiktok/send'
import { decrypt } from '@/lib/whatsapp/encryption'
import { GraphApiError, replyToComment } from './graph'
import { applyHidden, loadModerationSettings, type ModerationMode } from './moderation'
import type { SocialConfigRow } from './send'

export const COMMENT_LIST_LIMIT = 100
export const MANUAL_REPLY_MAX_LENGTH = 900

/**
 * Author of a reply row created by a manual answer: the review doesn't
 * keep the person's id. answerComment (./comments) recognizes it.
 */
export const manualCommenterId = (commentId: string) => `manual:${commentId}`

export interface ReviewedComment {
  channel: SocialChannel
  comment_id: string
  post_id: string | null
  commenter_name: string | null
  comment_text: string | null
  mode: 'observe' | 'on'
  category: string | null
  matched_word: string | null
  wants_hide: boolean
  wants_dm: boolean
  hidden: boolean
  hide_error: string | null
  dm_status: 'sent' | 'already' | 'failed' | null
  alert_reason: string | null
  reviewed_at: string | null
  created_at: string
  /** Somebody (the agent or a person) replied under the comment. */
  answered: boolean
}

export interface CommentInbox {
  mode: ModerationMode
  /** The line has a Facebook page, Instagram or TikTok account connected. */
  connected: boolean
  items: ReviewedComment[]
}

/** Null before migration 105. */
export async function loadCommentInbox(db: SupabaseClient, accountId: string): Promise<CommentInbox | null> {
  const { data, error } = await db
    .from('social_comment_moderation')
    .select(
      'channel, comment_id, post_id, commenter_name, comment_text, mode, category, matched_word, wants_hide, wants_dm, hidden, hide_error, dm_status, alert_reason, reviewed_at, created_at',
    )
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(COMMENT_LIST_LIMIT)
  if (error) return null
  const rows = (data ?? []) as Omit<ReviewedComment, 'answered'>[]

  const [settings, configs, replies] = await Promise.all([
    loadModerationSettings(db, accountId),
    db
      .from('social_channel_configs')
      .select('channel')
      .eq('account_id', accountId)
      .eq('enabled', true)
      .in('channel', [...SOCIAL_CHANNELS]),
    rows.length === 0
      ? { data: [] }
      : db
          .from('social_comment_replies')
          .select('channel, comment_id, public_reply_id')
          .eq('account_id', accountId)
          .in(
            'comment_id',
            rows.map((r) => r.comment_id),
          ),
  ])
  const answered = new Set(
    ((replies.data ?? []) as { channel: string; comment_id: string; public_reply_id: string | null }[])
      .filter((r) => r.public_reply_id)
      .map((r) => `${r.channel}:${r.comment_id}`),
  )
  return {
    mode: settings.mode,
    connected: (configs.data ?? []).length > 0,
    items: rows.map((r) => ({ ...r, answered: answered.has(`${r.channel}:${r.comment_id}`) })),
  }
}

export type CommentAction =
  | { action: 'hide' | 'show'; channel: SocialChannel; commentId: string }
  | { action: 'reply'; channel: SocialChannel; commentId: string; text: string }

/** Validates an untrusted body: { action, channel, comment_id, text? }. */
export function parseCommentAction(body: unknown): CommentAction | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (!isSocialChannel(b.channel) || typeof b.comment_id !== 'string' || !b.comment_id) {
    return { error: 'Solicitud inválida.' }
  }
  const target = { channel: b.channel, commentId: b.comment_id }
  if (b.action === 'hide' || b.action === 'show') return { action: b.action, ...target }
  if (b.action !== 'reply') return { error: 'Solicitud inválida.' }
  const text = typeof b.text === 'string' ? b.text.trim() : ''
  if (!text) return { error: 'Escribe una respuesta.' }
  if (text.length > MANUAL_REPLY_MAX_LENGTH) {
    return { error: `La respuesta puede tener hasta ${MANUAL_REPLY_MAX_LENGTH} caracteres.` }
  }
  return { action: 'reply', ...target, text }
}

export type ActionResult = { ok: true } | { ok: false; status: number; error: string }

/**
 * Runs the action in Meta or TikTok and records it. Only on comments already
 * recorded for `accountId`. `userId` is null when it comes from the hub:
 * that person has no user on this line.
 */
export async function runCommentAction(
  db: SupabaseClient,
  accountId: string,
  userId: string | null,
  input: CommentAction,
): Promise<ActionResult> {
  const { data } = await db
    .from('social_comment_moderation')
    .select('comment_id, post_id')
    .eq('account_id', accountId)
    .eq('channel', input.channel)
    .eq('comment_id', input.commentId)
    .maybeSingle()
  const row = data as { comment_id: string; post_id: string | null } | null
  if (!row) return { ok: false, status: 404, error: 'Comentario no encontrado.' }

  const { data: cfg } = await db
    .from('social_channel_configs')
    .select('*')
    .eq('account_id', accountId)
    .eq('channel', input.channel)
    .maybeSingle()
  const config = cfg as SocialConfigRow | null
  if (!config) return { ok: false, status: 400, error: 'La cuenta ya no está conectada.' }
  const network = input.channel === 'tiktok' ? 'TikTok' : 'Meta'

  if (input.action !== 'reply') {
    const hidden = input.action === 'hide'
    const failure =
      input.channel === 'tiktok'
        ? await applyTikTokHidden(config, row.post_id, input.commentId, hidden)
        : await applyHidden(config, input.channel, input.commentId, hidden)
    if (failure) return { ok: false, status: 502, error: `${network} no aplicó el cambio: ${failure}` }
    const { error } = await db
      .from('social_comment_moderation')
      .update({ hidden, hide_error: null, reviewed_by: userId, reviewed_at: new Date().toISOString() })
      .eq('account_id', accountId)
      .eq('channel', input.channel)
      .eq('comment_id', input.commentId)
    if (error) console.error('[comment-agent] manual change not stored:', error.message)
    return { ok: true }
  }

  let replyId: string
  try {
    replyId =
      input.channel === 'tiktok'
        ? await replyToTikTokComment({
            accessToken: await tiktokAccessToken(config),
            businessId: config.external_id,
            videoId: row.post_id ?? '',
            commentId: input.commentId,
            text: input.text,
          })
        : await replyToComment({
            channel: input.channel,
            commentId: input.commentId,
            message: input.text,
            accessToken: decrypt(config.access_token),
          })
  } catch (err) {
    // No error code (time out, network): it may be published.
    if ((err instanceof GraphApiError || err instanceof TikTokApiError) && err.code === null) {
      return {
        ok: false,
        status: 504,
        error: `${network} no confirmó la respuesta. Revisa el comentario en la publicación antes de volver a enviarla.`,
      }
    }
    return {
      ok: false,
      status: 502,
      error: `${network} no publicó la respuesta: ${err instanceof Error ? err.message : 'error desconocido'}`,
    }
  }
  const sent = { public_reply_id: replyId, public_sent_at: new Date().toISOString(), public_error: null }
  // The automatic reply may never have run for this comment: no row yet.
  const { error: insertError } = await db.from('social_comment_replies').insert({
    channel: input.channel,
    comment_id: input.commentId,
    account_id: accountId,
    post_id: row.post_id,
    commenter_id: manualCommenterId(input.commentId),
    ...sent,
  })
  if (insertError) {
    const failure = isUniqueViolation(insertError)
      ? (
          await db
            .from('social_comment_replies')
            .update(sent)
            .eq('account_id', accountId)
            .eq('channel', input.channel)
            .eq('comment_id', input.commentId)
        ).error
      : insertError
    if (failure) console.error('[comment-agent] manual reply not stored:', failure.message)
  }
  return { ok: true }
}
