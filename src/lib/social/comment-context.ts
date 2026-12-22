// ============================================================
// What an inbox agent needs to understand a chat that began with a
// comment: the comment itself and the post it was written on.
//
// The comment text and author come in the webhook and are stored in
// social_comment_replies (migration 104). Rows older than that are
// looked up in Meta once and saved. The post is always read from Meta
// (its image links expire) and kept in memory for a while.
// Everything is best-effort: whatever Meta doesn't return stays null.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt } from '@/lib/whatsapp/encryption'
import { CHANNEL_LABEL, type MetaSocialChannel } from '@/lib/channels/types'
import { fetchSocialComment, fetchSocialPost, type SocialPost } from './graph'

export interface CommentContext {
  id: string
  channel: MetaSocialChannel
  text: string | null
  author: string | null
  createdAt: string
  post: { text: string | null; imageUrl: string | null; url: string | null }
}

interface CommentRow {
  channel: MetaSocialChannel
  comment_id: string
  post_id: string | null
  comment_text?: string | null
  commenter_name?: string | null
  created_at: string
}

const MAX_COMMENTS = 5
const CACHE_MS = 30 * 60 * 1000
const CACHE_MAX = 500

const cache = new Map<string, { at: number; value: Promise<unknown> }>()

/** One Meta lookup per key every CACHE_MS, failures included. */
function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  const value = load()
  cache.set(key, { at: Date.now(), value })
  return value
}

/** Test hook. */
export function resetCommentContextCache(): void {
  cache.clear()
}

/**
 * Comments that led to this conversation, newest first. `db` is the
 * service-role client: the caller must have checked that the user can
 * see the conversation. Empty before migration 104.
 */
export async function loadCommentContext(
  db: SupabaseClient,
  args: { accountId: string; conversationId: string; contactId: string | null },
): Promise<CommentContext[]> {
  const { data, error } = await db
    .from('social_comment_replies')
    .select('*')
    .eq('account_id', args.accountId)
    .eq('conversation_id', args.conversationId)
    .order('created_at', { ascending: false })
    .limit(MAX_COMMENTS)
  const rows = (data ?? []) as CommentRow[]
  if (error || rows.length === 0) return []

  const { data: cfg } = await db
    .from('social_channel_configs')
    .select('access_token')
    .eq('account_id', args.accountId)
    .eq('channel', rows[0].channel)
    .maybeSingle()
  let accessToken: string | null = null
  try {
    const stored = (cfg as { access_token?: string } | null)?.access_token
    accessToken = stored ? decrypt(stored) : null
  } catch {
    accessToken = null
  }

  const out = await Promise.all(
    rows.map(async (row): Promise<CommentContext> => {
      let text = row.comment_text ?? null
      let author = row.commenter_name ?? null
      if (accessToken && text === null && author === null) {
        const token = accessToken
        const found = await cached(`comment:${row.channel}:${row.comment_id}`, () =>
          fetchSocialComment({ channel: row.channel, commentId: row.comment_id, accessToken: token }),
        )
        text = found?.text ?? null
        author = found?.author ?? null
        if (text || author) {
          await db
            .from('social_comment_replies')
            .update({ comment_text: text, commenter_name: author })
            .eq('channel', row.channel)
            .eq('comment_id', row.comment_id)
        }
      }
      let post: SocialPost | null = null
      if (accessToken && row.post_id) {
        const token = accessToken
        const postId = row.post_id
        post = await cached(`post:${row.channel}:${postId}`, () =>
          fetchSocialPost({ channel: row.channel, postId, accessToken: token }),
        )
      }
      const fallbackUrl =
        row.channel === 'messenger' && row.post_id
          ? `https://www.facebook.com/${encodeURIComponent(row.post_id)}`
          : null
      return {
        id: row.comment_id,
        channel: row.channel,
        text,
        author,
        createdAt: row.created_at,
        post: { text: post?.text ?? null, imageUrl: post?.imageUrl ?? null, url: post?.url ?? fallbackUrl },
      }
    }),
  )

  // Contacts created before the name was kept: complete them here.
  const name = out.find((c) => c.author)?.author
  if (name && args.contactId) {
    await db
      .from('contacts')
      .update({ name })
      .eq('id', args.contactId)
      .eq('account_id', args.accountId)
      .eq('name', `Usuario de ${CHANNEL_LABEL[rows[0].channel]}`)
  }
  return out
}
