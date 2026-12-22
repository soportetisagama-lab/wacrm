import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchSocialComment = vi.fn()
const fetchSocialPost = vi.fn()
vi.mock('./graph', () => ({
  fetchSocialComment: (a: unknown) => fetchSocialComment(a),
  fetchSocialPost: (a: unknown) => fetchSocialPost(a),
}))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { encrypt } from '@/lib/whatsapp/encryption'
import { loadCommentContext, resetCommentContextCache } from './comment-context'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1' }
const POST = { text: 'Barras de melamina', imageUrl: 'https://cdn/x.jpg', url: 'https://fb/p' }

function seed(row: Record<string, unknown> = {}) {
  return fakeDb({
    social_channel_configs: [{ account_id: 'acct-1', channel: 'messenger', access_token: encrypt('tok') }],
    contacts: [{ id: 'contact-1', account_id: 'acct-1', name: 'Usuario de Facebook' }],
    social_comment_replies: [
      {
        account_id: 'acct-1',
        conversation_id: 'conv-1',
        channel: 'messenger',
        comment_id: 'c-1',
        post_id: 'P_1',
        comment_text: null,
        commenter_name: null,
        created_at: '2026-12-21T23:19:00Z',
        ...row,
      },
    ],
  })
}

beforeEach(() => {
  resetCommentContextCache()
  fetchSocialComment.mockReset().mockResolvedValue({ text: 'Precio?', author: 'Ana' })
  fetchSocialPost.mockReset().mockResolvedValue(POST)
})

describe('loadCommentContext', () => {
  it('returns the stored comment with its post, asking Meta for the post once', async () => {
    const { db } = seed({ comment_text: 'Info', commenter_name: 'Luis' })
    const [c] = await loadCommentContext(db, ARGS)
    await loadCommentContext(db, ARGS)
    expect(c).toMatchObject({ text: 'Info', author: 'Luis', post: POST })
    expect(fetchSocialComment).not.toHaveBeenCalled()
    expect(fetchSocialPost).toHaveBeenCalledTimes(1)
  })

  it('completes an older row and the placeholder contact name from Meta', async () => {
    const { db, tables } = seed()
    const [c] = await loadCommentContext(db, ARGS)
    expect(c.text).toBe('Precio?')
    expect(tables.social_comment_replies[0]).toMatchObject({ comment_text: 'Precio?', commenter_name: 'Ana' })
    expect(tables.contacts[0].name).toBe('Ana')
  })

  it('keeps a name the team already set', async () => {
    const { db, tables } = seed()
    tables.contacts[0].name = 'Cliente VIP'
    await loadCommentContext(db, ARGS)
    expect(tables.contacts[0].name).toBe('Cliente VIP')
  })

  it('still links the Facebook post when Meta returns nothing', async () => {
    fetchSocialComment.mockResolvedValue(null)
    fetchSocialPost.mockResolvedValue(null)
    const { db } = seed()
    const [c] = await loadCommentContext(db, ARGS)
    expect(c).toMatchObject({ text: null, post: { text: null, url: 'https://www.facebook.com/P_1' } })
  })

  it('returns nothing for a chat without comments', async () => {
    const { db } = seed()
    expect(await loadCommentContext(db, { ...ARGS, conversationId: 'other' })).toEqual([])
  })
})
