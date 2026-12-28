// ============================================================
// Comments on the videos of the TikTok Business account (migration 108).
//
// Two ways in, both idempotent (social_comment_moderation's key):
//   - the `comment.update` webhook, within five minutes of the comment;
//   - a sweep of the latest videos, for deliveries that never came and
//     for what was already there when the account was connected.
// Each new comment goes through the same agent as Facebook / Instagram
// (lib/social/moderation), with its own decision table: TikTok has no
// private message, so nobody is written to. Nothing is ever deleted and
// nothing is answered automatically.
//
// The switch is the TikTok row's `hide_bad_comments`: off = comments are
// still listed in "Redes", but nothing is hidden and nobody is alerted.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { decideTikTokComment } from '@/lib/social/comment-classify'
import { loadModerationSettings, moderateComment } from '@/lib/social/moderation'
import type { SocialConfigRow } from '@/lib/social/send'
import {
  listTikTokComments,
  listTikTokVideoIds,
  setTikTokCommentHidden,
  tiktokEnv,
  type TikTokComment,
} from './api'
import { tiktokAccessToken } from './send'

const TABLE = 'social_comment_moderation'

/** Older comments are left alone: the sweep isn't an archive import. */
const MAX_AGE_MS = 30 * 24 * 60 * 60_000
/** Nobody is alerted about a comment found later than this. */
const ALERT_MAX_AGE_MS = 24 * 60 * 60_000
export const TIKTOK_SWEEP_EVERY_MS = 10 * 60_000
/** Shown again this soon after being written: TikTok's own review let it through. */
const RELEASED_MAX_AGE_MS = 60 * 60_000
/** A review without category is over by now: the AI didn't answer. */
const RETRY_AFTER_MS = 10 * 60_000
const READ_RETRY_MS = 3_000
/** Reviewed per sweep; the next one takes the rest. */
const SWEEP_MAX_NEW = 40

/** Hide or show one comment. Returns an error message or null. */
export async function applyTikTokHidden(
  config: SocialConfigRow,
  videoId: string | null,
  commentId: string,
  hidden: boolean,
): Promise<string | null> {
  if (!videoId) return 'Falta el video del comentario.'
  try {
    await setTikTokCommentHidden({
      accessToken: await tiktokAccessToken(config),
      businessId: config.external_id,
      videoId,
      commentId,
      hidden,
    })
    return null
  } catch (err) {
    return (err instanceof Error ? err.message : String(err)).slice(0, 500)
  }
}

async function reviewComment(
  db: SupabaseClient,
  config: SocialConfigRow,
  comment: TikTokComment,
  words: string[],
): Promise<void> {
  await moderateComment(
    db,
    config,
    {
      channel: 'tiktok',
      externalId: config.external_id,
      commentId: comment.commentId,
      postId: comment.videoId,
      commenterId: '',
      commenterName: comment.author,
      text: comment.text,
      timestamp: comment.createdAt,
      live: false,
    },
    { mode: config.hide_bad_comments ? 'on' : 'observe', words },
    {
      decide: decideTikTokComment,
      hide: () => applyTikTokHidden(config, comment.videoId, comment.commentId, true),
      quiet: Date.now() - comment.createdAt > ALERT_MAX_AGE_MS,
      // Never called: decideTikTokComment asks for neither.
      reachPrivately: async () => 'failed',
      answerAsToday: async () => {},
    },
  )
}

/** Ours, or already out of sight (by hand or by TikTok): nothing to review. */
const reviewable = (c: TikTokComment) => !c.owner && !c.hidden && Date.now() - c.createdAt <= MAX_AGE_MS

// ---- Webhook ------------------------------------------------------

export interface TikTokCommentUpdate {
  businessId: string
  commentId: string
  videoId: string
  action: string
}

/**
 * `comment.update` delivery, or null for anything else. `content` is JSON
 * inside a string and its ids are bare numbers beyond 2^53, which
 * JSON.parse would silently round: they are quoted first. (A quoted key
 * inside the comment's own text is escaped there, so it never matches.)
 */
export function parseTikTokCommentUpdate(body: unknown): TikTokCommentUpdate | null {
  const envelope = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (envelope.event !== 'comment.update') return null
  if (typeof envelope.user_openid !== 'string' || typeof envelope.content !== 'string') return null
  let content: Record<string, unknown> | null
  try {
    content = JSON.parse(envelope.content.replace(/("(?:comment_id|video_id)"\s*:\s*)(\d+)/g, '$1"$2"'))
  } catch {
    return null
  }
  const { comment_id: commentId, video_id: videoId, comment_action: action } = content ?? {}
  if (typeof commentId !== 'string' || typeof videoId !== 'string' || typeof action !== 'string') return null
  if (!envelope.user_openid || !commentId || !videoId) return null
  return { businessId: envelope.user_openid, commentId, videoId, action }
}

export async function processTikTokCommentUpdate(db: SupabaseClient, update: TikTokCommentUpdate): Promise<void> {
  const { data } = await db
    .from('social_channel_configs')
    .select('*')
    .eq('channel', 'tiktok')
    .eq('external_id', update.businessId)
    .maybeSingle()
  const config = data as SocialConfigRow | null
  // hide_bad_comments is absent before migration 108.
  if (!config?.enabled || typeof config.hide_bad_comments !== 'boolean') return

  if (update.action === 'set_to_hidden' || update.action === 'set_to_public') {
    // Hidden or shown from the TikTok app: keep "Redes" in step.
    const { data: rows, error } = await db
      .from(TABLE)
      .update({ hidden: update.action === 'set_to_hidden' })
      .eq('account_id', config.account_id)
      .eq('channel', 'tiktok')
      .eq('comment_id', update.commentId)
      .select('comment_id')
    if (error) console.error('[tiktok-comments] visibility not stored:', error.message)
    // Never reviewed because TikTok was holding it back: review it now.
    if (error || update.action === 'set_to_hidden' || (rows ?? []).length > 0) return
  } else if (update.action !== 'insert') return

  // The delivery says neither who wrote it nor whether it is our own reply.
  const accessToken = await tiktokAccessToken(config)
  const read = async () =>
    (
      await listTikTokComments({
        accessToken,
        businessId: config.external_id,
        videoId: update.videoId,
        commentIds: [update.commentId],
      })
    )[0]
  let comment = await read().catch(() => undefined)
  if (!comment) {
    // The sweep doesn't see replies under a comment: ask once more.
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS))
    comment = await read()
  }
  if (!comment) {
    console.warn(`[tiktok-comments] ${update.commentId} not returned by TikTok`)
    return
  }
  if (!reviewable(comment)) return
  // An old one somebody chose to show again stays as they left it.
  if (update.action === 'set_to_public' && Date.now() - comment.createdAt > RELEASED_MAX_AGE_MS) return
  const { words } = await loadModerationSettings(db, config.account_id)
  await reviewComment(db, config, comment, words)
}

// ---- Sweep ----------------------------------------------------------

export async function sweepTikTokComments(db: SupabaseClient, config: SocialConfigRow): Promise<number> {
  const accessToken = await tiktokAccessToken(config)
  const businessId = config.external_id
  const { words } = await loadModerationSettings(db, config.account_id)
  let reviewed = 0
  for (const videoId of await listTikTokVideoIds({ accessToken, businessId })) {
    let comments: TikTokComment[]
    try {
      comments = (await listTikTokComments({ accessToken, businessId, videoId })).filter(reviewable)
    } catch (err) {
      console.error(`[tiktok-comments] video ${videoId} not read:`, err instanceof Error ? err.message : err)
      continue
    }
    if (comments.length === 0) continue
    const { data, error } = await db
      .from(TABLE)
      .select('comment_id, category, reviewed_at')
      .eq('channel', 'tiktok')
      .in(
        'comment_id',
        comments.map((c) => c.commentId),
      )
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as { comment_id: string; category: string | null; reviewed_at: string | null }[]
    const seen = new Map(rows.map((r) => [r.comment_id, r]))
    for (const comment of comments) {
      const row = seen.get(comment.commentId)
      const unanswered = row && !row.category && !row.reviewed_at && Date.now() - comment.createdAt > RETRY_AFTER_MS
      if (row && !unanswered) continue
      if (reviewed >= SWEEP_MAX_NEW) return reviewed
      if (unanswered) {
        // Still visible because the AI was down: review it from scratch.
        await db
          .from(TABLE)
          .delete()
          .eq('account_id', config.account_id)
          .eq('channel', 'tiktok')
          .eq('comment_id', comment.commentId)
          .is('category', null)
          .is('reviewed_at', null)
      }
      await reviewComment(db, config, comment, words)
      reviewed += 1
    }
  }
  return reviewed
}

let sweeping = false
let lastSweepAt = 0

/** Rides on the flows cron, fire-and-forget. Never throws. */
export async function runTikTokCommentSweepIfDue(db: SupabaseClient, now: number = Date.now()): Promise<void> {
  if (!tiktokEnv() || sweeping || now - lastSweepAt < TIKTOK_SWEEP_EVERY_MS) return
  sweeping = true
  lastSweepAt = now
  try {
    const { data, error } = await db
      .from('social_channel_configs')
      .select('*')
      .eq('channel', 'tiktok')
      .eq('enabled', true)
    if (error) throw new Error(error.message)
    for (const config of (data ?? []) as SocialConfigRow[]) {
      if (typeof config.hide_bad_comments !== 'boolean') continue
      const reviewed = await sweepTikTokComments(db, config)
      if (reviewed > 0) console.log(`[tiktok-comments] sweep: ${reviewed} new`)
    }
  } catch (err) {
    console.error('[tiktok-comments] sweep failed:', err instanceof Error ? err.message : err)
  } finally {
    sweeping = false
  }
}
