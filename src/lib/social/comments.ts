// ============================================================
// Automatic replies to comments on the Facebook Page / Instagram account.
//
// For each new comment (lib/social/parse.ts → parseSocialComments):
//   1. resolve the account by (channel, entry.id) and check the admin
//      turned "Responder comentarios automáticamente" on (migration 085);
//   2. claim the comment_id in social_comment_replies (Meta redelivers);
//   3. apply the limits per person and post: one private message ever
//      (Meta allows one per comment, within 7 days) and one public reply
//      every 24 h — someone who comments 5 times gets answered once;
//   4. send the public reply and the private message independently: if
//      one fails the other still goes. Errors are logged and stored.
// When the person answers the private message, it arrives as a normal
// DM and goes through lib/social/inbound.ts (bandeja, bot, derivación).
// Texts never carry prices (checked on save and again here). A comment
// with a word of a running campaign (./comment-campaigns, migration 106)
// gets that campaign's texts instead of the general ones.
//
// With the comment agent on (./moderation, migration 105) it decides
// first which of these replies go out, and hides the comment afterwards.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { hasPrice } from '@/lib/ai/learning/guards'
import { awaitingPhoneSummary, loadContactPhoneState } from '@/lib/ai/awaiting-phone'
import { CHANNEL_LABEL } from '@/lib/channels/types'
import { asignarPerfilSinNumero } from '@/lib/conversations/perfil-sin-numero'
import { derivacionConfigurada } from '@/lib/derivacion-auto'
import { findCampaign } from './comment-campaigns'
import { manualCommenterId } from './comment-inbox'
import { GraphApiError, replyToComment, sendPrivateReply } from './graph'
import { loadModerationSettings, moderateComment, type ReachResult } from './moderation'
import { parseSocialComments, type SocialCommentEvent } from './parse'
import { findOrCreateSocialContact, findOrCreateSocialConversation } from './thread'

// The Community Manager serves these chats first: no text promises an
// advisor. The private message asks for the number right away, the same
// ask the bot makes before any handoff (lib/ai/awaiting-phone).
export const DEFAULT_COMMENT_PUBLIC_REPLY = '¡Hola! Te escribimos por mensaje privado 👋'
export const DEFAULT_COMMENT_PRIVATE_REPLY =
  '¡Hola! Vimos tu comentario 😊 Para ayudarte mejor, ¿nos compartes tu número de celular?'

// Letter-aware end (\b would treat the "í" of "asesoría" as a boundary).
const PROMISES_ADVISOR_RE = /\basesor(?:a|es|as)?(?![\p{L}])/iu

/** Max length accepted for each editable text. */
export const COMMENT_REPLY_MAX_LENGTH = 900

const PUBLIC_COOLDOWN_MS = 24 * 60 * 60 * 1000
const PRIVATE_REPLY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface CommentReplyConfig {
  account_id: string
  user_id: string
  channel: 'instagram' | 'messenger'
  page_id: string
  username?: string | null
  access_token: string
  enabled: boolean
  comment_replies_enabled?: boolean | null
  comment_public_reply?: string | null
  comment_private_reply?: string | null
}

export function commentReplyTexts(config: Pick<CommentReplyConfig, 'comment_public_reply' | 'comment_private_reply'>) {
  return {
    publicText: config.comment_public_reply?.trim() || DEFAULT_COMMENT_PUBLIC_REPLY,
    privateText: config.comment_private_reply?.trim() || DEFAULT_COMMENT_PRIVATE_REPLY,
  }
}

/** Validation for a text the admin saves. Returns an error message or null. */
export function commentReplyTextError(text: string): string | null {
  if (text.length > COMMENT_REPLY_MAX_LENGTH) {
    return `El texto puede tener hasta ${COMMENT_REPLY_MAX_LENGTH} caracteres.`
  }
  if (hasPrice(text)) return 'Los textos automáticos no pueden incluir precios ni montos.'
  if (PROMISES_ADVISOR_RE.test(text)) {
    return 'Los textos automáticos no pueden prometer un asesor: estos chats los atiende primero el Community Manager.'
  }
  return null
}

export type CommentOutcome =
  | 'disabled'
  | 'duplicate'
  | { public: 'sent' | 'skipped' | 'failed'; private: 'sent' | 'skipped' | 'failed' }

function errMessage(err: unknown): string {
  if (err instanceof GraphApiError) {
    return `${err.message} (code=${err.code ?? '-'} subcode=${err.subcode ?? '-'})`
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * The private reply goes into the commenter's conversation (found or
 * created by the PSID / IGSID Meta returned), so the inbox shows it and
 * their answer lands after it. Without their number, the conversation
 * is left waiting for it (the same first-message hold as ./inbound's
 * handOffIfUnanswered): the answer then goes through lib/ai/phone-ask —
 * and a number they type restarts the welcome at its phone gate.
 * Best-effort: the DM already went out.
 */
async function recordPrivateReply(
  db: SupabaseClient,
  config: CommentReplyConfig,
  comment: SocialCommentEvent,
  recipientId: string,
  messageId: string,
  text: string,
  stamp: string,
): Promise<void> {
  try {
    const contactOutcome = await findOrCreateSocialContact(db, config, comment.channel, recipientId, {
      name: comment.commenterName,
    })
    if (!contactOutcome) return
    const contactId = contactOutcome.contact.id as string
    const convResult = await findOrCreateSocialConversation(db, config, contactId, comment.channel)
    if (!convResult) return
    const conversation = convResult.conversation as {
      id: string
      assigned_agent_id?: string | null
      ai_handoff_summary?: string | null
    }

    // Shown in the inbox's right panel (migration 104; harmless before it).
    const { error: linkErr } = await db
      .from('social_comment_replies')
      .update({
        conversation_id: conversation.id,
        comment_text: comment.text,
        commenter_name: comment.commenterName,
      })
      .eq('channel', comment.channel)
      .eq('comment_id', comment.commentId)
    if (linkErr) console.warn('[social-webhook] comment context not stored:', linkErr.message)

    const { error: msgErr } = await db.from('messages').insert({
      conversation_id: conversation.id,
      sender_type: 'bot',
      content_type: 'text',
      content_text: text,
      message_id: messageId,
      status: 'sent',
      created_at: stamp,
    })
    if (msgErr) {
      console.error('[social-webhook] private reply not stored in the conversation:', msgErr.message)
      return
    }

    const update: Record<string, unknown> = {
      last_message_text: text,
      last_message_at: stamp,
      updated_at: stamp,
    }
    const phoneState = await loadContactPhoneState(db, contactId)
    if (phoneState?.needsPhone && !conversation.assigned_agent_id && !conversation.ai_handoff_summary) {
      update.ai_autoreply_disabled = false
      update.ai_handoff_summary = awaitingPhoneSummary(
        1,
        `Llegó por un comentario en ${CHANNEL_LABEL[comment.channel]}.`,
        { welcome: true },
      )
    }
    const { error: convErr } = await db.from('conversations').update(update).eq('id', conversation.id)
    if (convErr) console.error('[social-webhook] private reply conversation update failed:', convErr.message)

    // No number yet: to the "@" profile right away, as ./inbound does when
    // they write — a commenter who never answers must not stay unassigned.
    // The bot keeps the thread, and the number moves it to a real advisor.
    if (phoneState?.needsPhone && !conversation.assigned_agent_id && derivacionConfigurada()) {
      await asignarPerfilSinNumero(db, { accountId: config.account_id, conversationId: conversation.id })
    }
  } catch (err) {
    console.error('[social-webhook] private reply not stored in the conversation:', err)
  }
}

export async function processSocialCommentsBody(body: unknown): Promise<void> {
  const comments = parseSocialComments(body)
  for (const comment of comments) {
    try {
      await processSocialComment(supabaseAdmin(), comment)
    } catch (err) {
      console.error(`[social-webhook] ${comment.channel} comment ${comment.commentId} failed:`, err)
    }
  }
}

export async function processSocialComment(
  db: SupabaseClient,
  comment: SocialCommentEvent,
  now: number = Date.now(),
): Promise<CommentOutcome> {
  const { data: cfgData, error: cfgError } = await db
    .from('social_channel_configs')
    .select('*')
    .eq('channel', comment.channel)
    .eq('external_id', comment.externalId)
    .maybeSingle()
  if (cfgError) {
    console.error('[social-webhook] comment config lookup failed:', cfgError.message)
    return 'disabled'
  }
  const config = cfgData as CommentReplyConfig | null
  if (!config || !config.enabled) return 'disabled'
  // Our own replies under a comment, in case Instagram sends them with an
  // author id other than the account's.
  if (comment.nested && config.username && comment.commenterName === `@${config.username}`) return 'disabled'

  // Edits and replies under another comment are never auto-answered.
  const repliesOn = config.comment_replies_enabled === true && !comment.nested && !comment.edited
  let outcome: CommentOutcome = 'disabled'
  const answerAsToday = async () => {
    if (repliesOn) outcome = await answerComment(db, config, comment, now)
  }

  // Instagram Live comments can't be hidden: they skip the agent.
  const settings = comment.live ? null : await loadModerationSettings(db, config.account_id)
  // Observing never delays or changes the normal reply.
  if (settings?.mode !== 'on') await answerAsToday()
  if (settings && settings.mode !== 'off') {
    await moderateComment(db, config, comment, settings, {
      answerAsToday,
      reachPrivately: async ({ publicReply }) => {
        const privateOnly = !publicReply || !!comment.nested || !!comment.edited
        outcome = await answerComment(db, config, comment, now, { privateOnly })
        return reachResult(db, comment, outcome)
      },
    })
  }
  return outcome
}

const ALREADY_REPLIED_RE = /code=10900|already replied|ya tiene una respuesta/i

/** An earlier message still on its way: longer than Meta's own timeout. */
const IN_FLIGHT_POLL_MS = 2_000
const IN_FLIGHT_POLLS = 12

/**
 * Did the private message reach the person, now or on an earlier comment?
 * `private_sent_at` alone is only a reservation: Meta's message id is the
 * proof. While there is just a reservation, wait for how it ends.
 */
async function reachResult(
  db: SupabaseClient,
  comment: SocialCommentEvent,
  outcome: CommentOutcome,
): Promise<ReachResult> {
  if (typeof outcome === 'object' && outcome.private === 'sent') return 'sent'
  // Skipped (one private message per person and post) or already claimed; or
  // refused because the comment already has its private reply (error 10900).
  for (let poll = 0; ; poll += 1) {
    let query = db
      .from('social_comment_replies')
      .select('comment_id, private_sent_at, private_message_id, private_error')
      .eq('channel', comment.channel)
      .eq('commenter_id', comment.commenterId)
    query = comment.postId ? query.eq('post_id', comment.postId) : query.is('post_id', null)
    const { data } = await query
    const rows = (data ?? []) as {
      comment_id: string
      private_sent_at: string | null
      private_message_id: string | null
      private_error: string | null
    }[]
    if (rows.some((r) => r.private_message_id || ALREADY_REPLIED_RE.test(r.private_error ?? ''))) return 'already'
    if (poll >= IN_FLIGHT_POLLS || !rows.some((r) => r.private_sent_at)) return 'failed'
    await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_POLL_MS))
  }
}

/** Steps 2–4: claim, limits and the replies themselves. */
async function answerComment(
  db: SupabaseClient,
  config: CommentReplyConfig,
  comment: SocialCommentEvent,
  now: number,
  opts: { privateOnly?: boolean } = {},
): Promise<CommentOutcome> {
  // 2. Claim the comment (PRIMARY KEY channel + comment_id).
  const { error: claimError } = await db.from('social_comment_replies').insert({
    channel: comment.channel,
    comment_id: comment.commentId,
    account_id: config.account_id,
    post_id: comment.postId,
    commenter_id: comment.commenterId,
  })
  if (claimError) {
    if (!isUniqueViolation(claimError)) {
      console.error(`[social-webhook] comment claim failed — ${comment.commentId} skipped:`, claimError.message)
      return 'duplicate'
    }
    // Somebody already answered it in public by hand: take that row over,
    // so the person still gets the private message (never a second reply).
    const { data: taken } = await db
      .from('social_comment_replies')
      .update({ commenter_id: comment.commenterId })
      .eq('channel', comment.channel)
      .eq('comment_id', comment.commentId)
      .eq('commenter_id', manualCommenterId(comment.commentId))
      .select('comment_id')
    if (!taken || taken.length === 0) return 'duplicate'
    opts = { ...opts, privateOnly: true }
  }

  // 3. Limits per person and post (other comments of the same person).
  let earlier = db
    .from('social_comment_replies')
    .select('comment_id, public_sent_at, private_sent_at')
    .eq('account_id', config.account_id)
    .eq('channel', comment.channel)
    .eq('commenter_id', comment.commenterId)
    .neq('comment_id', comment.commentId)
  earlier = comment.postId ? earlier.eq('post_id', comment.postId) : earlier.is('post_id', null)
  const { data: prevData } = await earlier
  const prev = (prevData ?? []) as Array<{ public_sent_at: string | null; private_sent_at: string | null }>
  const cutoff = now - PUBLIC_COOLDOWN_MS
  const publicRecently = prev.some((r) => r.public_sent_at && Date.parse(r.public_sent_at) >= cutoff)
  const privateAlready = prev.some((r) => r.private_sent_at)

  const campaign = await findCampaign(db, config.account_id, comment.text, now)
  const { publicText, privateText } = campaign
    ? { publicText: campaign.public_text, privateText: campaign.private_text }
    : commentReplyTexts(config)
  const wantPublic = !opts.privateOnly && !comment.live && !publicRecently && !hasPrice(publicText)
  const wantPrivate =
    !privateAlready && now - comment.timestamp <= PRIVATE_REPLY_MAX_AGE_MS && !hasPrice(privateText)

  if (!wantPublic && !wantPrivate) return { public: 'skipped', private: 'skipped' }

  // Reserve before calling Meta, so a burst of comments from the same
  // person (separate webhook deliveries) doesn't all pass the check.
  const stamp = new Date(now).toISOString()
  await db
    .from('social_comment_replies')
    .update({
      ...(wantPublic ? { public_sent_at: stamp } : {}),
      ...(wantPrivate ? { private_sent_at: stamp } : {}),
    })
    .eq('channel', comment.channel)
    .eq('comment_id', comment.commentId)

  let accessToken: string
  try {
    accessToken = decrypt(config.access_token)
  } catch {
    console.error(`[social-webhook] ${comment.channel}: page token unreadable — comment ${comment.commentId} not answered`)
    await db
      .from('social_comment_replies')
      .update({ public_sent_at: null, private_sent_at: null, public_error: 'token', private_error: 'token' })
      .eq('channel', comment.channel)
      .eq('comment_id', comment.commentId)
    return { public: wantPublic ? 'failed' : 'skipped', private: wantPrivate ? 'failed' : 'skipped' }
  }

  // 4. Both sends, independent of each other.
  const result: { public: 'sent' | 'skipped' | 'failed'; private: 'sent' | 'skipped' | 'failed' } = {
    public: 'skipped',
    private: 'skipped',
  }
  const patch: Record<string, unknown> = {}

  if (wantPublic) {
    try {
      patch.public_reply_id = await replyToComment({
        channel: comment.channel,
        commentId: comment.commentId,
        message: publicText,
        accessToken,
      })
      result.public = 'sent'
    } catch (err) {
      const msg = errMessage(err)
      console.error(`[social-webhook] ${comment.channel}: public reply to comment ${comment.commentId} failed: ${msg}`)
      patch.public_sent_at = null
      patch.public_error = msg.slice(0, 500)
      result.public = 'failed'
    }
  }

  let privateSent: { messageId: string; recipientId: string | null } | null = null
  if (wantPrivate) {
    try {
      privateSent = await sendPrivateReply({
        pageId: config.page_id,
        commentId: comment.commentId,
        text: privateText,
        accessToken,
      })
      patch.private_message_id = privateSent.messageId
      result.private = 'sent'
    } catch (err) {
      const msg = errMessage(err)
      console.error(`[social-webhook] ${comment.channel}: private reply to comment ${comment.commentId} failed: ${msg}`)
      patch.private_sent_at = null
      patch.private_error = msg.slice(0, 500)
      result.private = 'failed'
    }
  }

  const { error: saveError } = await db
    .from('social_comment_replies')
    .update(patch)
    .eq('channel', comment.channel)
    .eq('comment_id', comment.commentId)
  if (saveError) console.error('[social-webhook] comment reply log failed:', saveError.message)

  if (privateSent?.recipientId) {
    await recordPrivateReply(db, config, comment, privateSent.recipientId, privateSent.messageId, privateText, stamp)
  }

  console.log(
    `[social-webhook] ${comment.channel} comment ${comment.commentId}: public=${result.public} private=${result.private} campaign=${campaign?.id ?? '-'}`,
  )
  return result
}
