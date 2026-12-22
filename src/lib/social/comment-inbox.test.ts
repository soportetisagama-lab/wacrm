import { beforeEach, describe, expect, it, vi } from 'vitest'

const graph = vi.hoisted(() => ({ replyToComment: vi.fn(), setCommentHidden: vi.fn() }))
vi.mock('./graph', () => ({ GraphApiError: class extends Error { code = null }, ...graph }))
vi.mock('@/lib/notifications/push-send', () => ({ sendPushToUser: vi.fn() }))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { encrypt } from '@/lib/whatsapp/encryption'
import { loadCommentInbox, parseCommentAction, runCommentAction } from './comment-inbox'

const comment = (over: object = {}) => ({
  account_id: 'acct-1',
  channel: 'messenger',
  comment_id: 'c1',
  post_id: 'p1',
  comment_text: 'Precio?',
  mode: 'on',
  hidden: false,
  created_at: '2026-12-22T15:00:00Z',
  ...over,
})
const setup = (replies: object[] = []) =>
  fakeDb({
    social_comment_moderation: [comment(), comment({ account_id: 'other', comment_id: 'c9' })],
    social_channel_configs: [
      { account_id: 'acct-1', channel: 'messenger', enabled: true, access_token: encrypt('tok') },
    ],
    social_moderation_settings: [{ account_id: 'acct-1', mode: 'on', words: null }],
    social_comment_replies: replies,
  } as never)

beforeEach(() => {
  graph.replyToComment.mockReset().mockResolvedValue('r1')
  graph.setCommentHidden.mockReset().mockResolvedValue(undefined)
})

describe('loadCommentInbox', () => {
  it("lists only the account's comments and marks the answered ones", async () => {
    const h = setup([
      { account_id: 'acct-1', channel: 'messenger', comment_id: 'c1', public_reply_id: 'r0' },
    ])
    const inbox = await loadCommentInbox(h.db, 'acct-1')
    expect(inbox).toMatchObject({ mode: 'on', connected: true })
    expect(inbox?.items.map((i) => [i.comment_id, i.answered])).toEqual([['c1', true]])
  })
})

describe('parseCommentAction', () => {
  it('rejects anything that is not a known action on a comment', () => {
    for (const body of [
      null,
      { action: 'delete', channel: 'messenger', comment_id: 'c1' },
      { action: 'hide', channel: 'whatsapp', comment_id: 'c1' },
      { action: 'hide', channel: 'messenger' },
      { action: 'reply', channel: 'messenger', comment_id: 'c1', text: '  ' },
      { action: 'reply', channel: 'messenger', comment_id: 'c1', text: 'a'.repeat(901) },
    ]) {
      expect(parseCommentAction(body)).toHaveProperty('error')
    }
  })
})

describe('runCommentAction', () => {
  it('hides and records it', async () => {
    const h = setup()
    const r = await runCommentAction(h.db, 'acct-1', null, { action: 'hide', channel: 'messenger', commentId: 'c1' })
    expect(r).toEqual({ ok: true })
    expect(graph.setCommentHidden).toHaveBeenCalledOnce()
    expect(h.tables.social_comment_moderation[0]).toMatchObject({ hidden: true, reviewed_by: null })
  })

  it("never touches another account's comment", async () => {
    const h = setup()
    const r = await runCommentAction(h.db, 'acct-1', null, { action: 'hide', channel: 'messenger', commentId: 'c9' })
    expect(r).toMatchObject({ ok: false, status: 404 })
    expect(graph.setCommentHidden).not.toHaveBeenCalled()
  })

  it('replies in public and records it', async () => {
    const h = setup()
    const r = await runCommentAction(h.db, 'acct-1', null, {
      action: 'reply',
      channel: 'messenger',
      commentId: 'c1',
      text: 'Hola',
    })
    expect(r).toEqual({ ok: true })
    expect(graph.replyToComment).toHaveBeenCalledWith({
      channel: 'messenger',
      commentId: 'c1',
      message: 'Hola',
      accessToken: 'tok',
    })
    expect(h.tables.social_comment_replies).toEqual([expect.objectContaining({ comment_id: 'c1', public_reply_id: 'r1' })])
  })

  it('tells why when Meta refuses, and records nothing', async () => {
    graph.replyToComment.mockRejectedValue(new Error('no permission'))
    const h = setup()
    const r = await runCommentAction(h.db, 'acct-1', null, {
      action: 'reply',
      channel: 'messenger',
      commentId: 'c1',
      text: 'Hola',
    })
    expect(r).toMatchObject({ ok: false, status: 502, error: expect.stringContaining('no permission') })
    expect(h.tables.social_comment_replies).toHaveLength(0)
  })
})
