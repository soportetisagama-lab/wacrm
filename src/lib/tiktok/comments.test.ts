import { beforeEach, describe, expect, it, vi } from 'vitest'

const classifyComment = vi.hoisted(() => vi.fn())
vi.mock('@/lib/social/comment-classify', async (original) => ({
  ...(await original<typeof import('@/lib/social/comment-classify')>()),
  classifyComment,
}))
vi.mock('@/lib/notifications/push-send', () => ({ sendPushToUser: vi.fn() }))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { decideTikTokComment, type CommentCategory } from '@/lib/social/comment-classify'
import { loadCommentInbox, runCommentAction } from '@/lib/social/comment-inbox'
import { resetModerationAlerts } from '@/lib/social/moderation'
import type { SocialConfigRow } from '@/lib/social/send'
import { encrypt } from '@/lib/whatsapp/encryption'
import { ownsTikTokWebhook } from './api'
import { parseTikTokCommentUpdate, processTikTokCommentUpdate, sweepTikTokComments } from './comments'

// Beyond 2^53 on purpose: JSON.parse would round both.
const CID = '7247303576418566913'
const VID = '7203946942097902849'

const config = {
  id: 'cfg',
  account_id: 'acct-1',
  user_id: 'admin-1',
  channel: 'tiktok',
  external_id: 'OPEN-1',
  page_id: 'OPEN-1',
  access_token: encrypt('tok'),
  enabled: true,
  hide_bad_comments: true,
} as SocialConfigRow

const setup = (over: object = {}, rows: object[] = []) =>
  fakeDb({
    social_channel_configs: [{ ...config, ...over }],
    social_moderation_settings: [],
    social_comment_moderation: rows,
    social_comment_replies: [],
    profiles: [{ user_id: 'cm-1', account_id: 'acct-1', account_role: 'community_manager' }],
    notifications: [],
  } as never)

const raw = (over: object = {}) => ({
  comment_id: CID,
  video_id: VID,
  create_time: String(Math.floor(Date.now() / 1000) - 60),
  text: 'texto',
  owner: false,
  status: 'PUBLIC',
  username: 'cliente_prueba',
  ...over,
})

let comments: object[]
let hideAnswer: object
const calls: { path: string; query: URLSearchParams; body: Record<string, unknown> | null }[] = []
const sent = (path: string) => calls.filter((c) => c.path.endsWith(path))

beforeEach(() => {
  comments = [raw()]
  hideAnswer = { code: 0, data: {} }
  calls.length = 0
  resetModerationAlerts()
  classifyComment.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ path: url.pathname, query: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) : null })
      const answer = url.pathname.endsWith('/video/list/')
        ? { code: 0, data: { videos: [{ item_id: VID }] } }
        : url.pathname.endsWith('/comment/list/')
          ? { code: 0, data: { comments } }
          : url.pathname.endsWith('/reply/create/')
            ? { code: 0, data: { comment_id: 'r-1' } }
            : hideAnswer
      return new Response(JSON.stringify(answer))
    }),
  )
})

const ai = (category: CommentCategory, sure = true) => classifyComment.mockResolvedValue({ category, sure })
const update = (action = 'insert') => ({ businessId: 'OPEN-1', commentId: CID, videoId: VID, action })

describe('parseTikTokCommentUpdate', () => {
  const body = (content: string) => ({ event: 'comment.update', user_openid: 'OPEN-1', content })

  it('keeps ids exact although they come as numbers', () => {
    expect(
      parseTikTokCommentUpdate(body(`{"comment_id":${CID},"video_id":${VID},"comment_action":"insert","text":"hola"}`)),
    ).toEqual(update())
  })
  it("is not confused by a comment that quotes the payload's own keys", () => {
    const text = JSON.stringify('"comment_id":1,"video_id":2')
    expect(
      parseTikTokCommentUpdate(body(`{"text":${text},"comment_id":${CID},"video_id":${VID},"comment_action":"insert"}`)),
    ).toEqual(update())
  })
  it('ignores other events and broken content', () => {
    expect(parseTikTokCommentUpdate({ event: 'im_receive_msg', user_openid: 'x', content: '{}' })).toBeNull()
    expect(parseTikTokCommentUpdate(body('{'))).toBeNull()
    expect(parseTikTokCommentUpdate(body('null'))).toBeNull()
    expect(parseTikTokCommentUpdate(null)).toBeNull()
  })
})

describe('decideTikTokComment', () => {
  it('hides the bad ones and only alerts when a person is needed', () => {
    const of = (c: CommentCategory, word: string | null = null) => {
      const { hide, alert, dm, asToday, publicReply } = decideTikTokComment({ category: c, sure: true }, word)
      expect([dm, asToday, publicReply]).toEqual([false, false, false])
      return [hide, alert]
    }
    expect(of('insulto')).toEqual([true, null])
    expect(of('spam')).toEqual([true, null])
    expect(of('critica')).toEqual([true, null])
    expect(of('reclamo')).toEqual([true, 'reclamo'])
    expect(of('duda')).toEqual([false, 'dudoso'])
    expect(of('consulta')).toEqual([false, null])
    expect(of('elogio')).toEqual([false, null])
    expect(of('duda', 'estafa')).toEqual([true, 'dudoso'])
  })
  it('never hides on a doubtful or missing answer, unless a listed word is there', () => {
    expect(decideTikTokComment({ category: 'insulto', sure: false }, null)).toMatchObject({ hide: false, alert: 'dudoso' })
    expect(decideTikTokComment({ category: 'reclamo', sure: false }, null)).toMatchObject({ hide: true, dm: false, alert: 'reclamo' })
    expect(decideTikTokComment(null, null)).toMatchObject({ hide: false, alert: 'sin_ia' })
    expect(decideTikTokComment(null, 'estafa')).toMatchObject({ hide: true, alert: 'sin_ia' })
  })
})

describe('webhook', () => {
  it('hides a complaint, records it and alerts the Community Manager', async () => {
    ai('reclamo')
    const h = setup()
    await processTikTokCommentUpdate(h.db, update())
    expect(sent('/comment/hide/')[0].body).toEqual({
      business_id: 'OPEN-1',
      video_id: VID,
      comment_id: CID,
      action: 'HIDE',
    })
    expect(h.tables.social_comment_moderation[0]).toMatchObject({
      channel: 'tiktok',
      post_id: VID,
      commenter_name: '@cliente_prueba',
      hidden: true,
      mode: 'on',
    })
    expect(h.tables.notifications[0]).toMatchObject({ user_id: 'cm-1', title: '⚠️ Reclamo en TikTok' })
  })
  it('reviews a comment once, even if delivered twice', async () => {
    ai('insulto')
    const h = setup()
    await processTikTokCommentUpdate(h.db, update())
    await processTikTokCommentUpdate(h.db, update())
    expect(classifyComment).toHaveBeenCalledTimes(1)
    expect(sent('/comment/hide/')).toHaveLength(1)
  })
  it('leaves a purchase question visible, without any reply', async () => {
    ai('consulta')
    const h = setup()
    await processTikTokCommentUpdate(h.db, update())
    expect(sent('/comment/hide/')).toHaveLength(0)
    expect(sent('/reply/create/')).toHaveLength(0)
    expect(h.tables.social_comment_moderation[0]).toMatchObject({ category: 'consulta' })
    expect(h.tables.notifications).toHaveLength(0)
  })
  it('skips our own replies and what TikTok already hid', async () => {
    const h = setup()
    comments = [raw({ owner: true })]
    await processTikTokCommentUpdate(h.db, update())
    comments = [raw({ status: 'HIDDEN' })]
    await processTikTokCommentUpdate(h.db, update())
    expect(h.tables.social_comment_moderation).toHaveLength(0)
  })
  it('with the switch off, lists the comment but hides nothing and alerts nobody', async () => {
    ai('reclamo')
    const h = setup({ hide_bad_comments: false })
    await processTikTokCommentUpdate(h.db, update())
    expect(sent('/comment/hide/')).toHaveLength(0)
    expect(h.tables.social_comment_moderation[0]).toMatchObject({ mode: 'observe', wants_hide: true })
    expect(h.tables.notifications).toHaveLength(0)
  })
  it('does nothing when paused, unknown or before migration 108', async () => {
    for (const over of [{ enabled: false }, { external_id: 'OTHER' }, { hide_bad_comments: undefined }]) {
      await processTikTokCommentUpdate(setup(over).db, update())
    }
    expect(calls).toHaveLength(0)
  })
  it('follows what is hidden or shown from the TikTok app', async () => {
    const h = setup({}, [{ account_id: 'acct-1', channel: 'tiktok', comment_id: CID, hidden: true }])
    await processTikTokCommentUpdate(h.db, update('set_to_public'))
    expect(h.tables.social_comment_moderation[0].hidden).toBe(false)
  })
  it('reviews a recent comment TikTok held back first, not an old one shown by hand', async () => {
    ai('insulto')
    const h = setup()
    comments = [raw({ create_time: String(Math.floor(Date.now() / 1000) - 5 * 86_400) })]
    await processTikTokCommentUpdate(h.db, update('set_to_public'))
    expect(h.tables.social_comment_moderation).toHaveLength(0)
    comments = [raw()]
    await processTikTokCommentUpdate(h.db, update('set_to_public'))
    expect(h.tables.social_comment_moderation[0]).toMatchObject({ hidden: true })
  })
  it('alerts when TikTok refuses to hide', async () => {
    ai('insulto')
    hideAnswer = { code: 40001, message: 'no permission' }
    const h = setup()
    await processTikTokCommentUpdate(h.db, update())
    expect(h.tables.social_comment_moderation[0]).toMatchObject({ hidden: false, hide_error: 'no permission' })
    expect(h.tables.notifications[0]).toMatchObject({ title: 'No se pudo ocultar un comentario de TikTok' })
  })
})

describe('sweep', () => {
  it("keeps each comment's own date, so Redes sorts them right", async () => {
    ai('elogio')
    const at = Math.floor(Date.now() / 1000) - 5 * 86_400
    comments = [raw({ create_time: String(at) })]
    const h = setup()
    await sweepTikTokComments(h.db, config)
    expect(h.tables.social_comment_moderation[0].created_at).toBe(new Date(at * 1000).toISOString())
  })
  it('reviews again what the AI could not, but not what a person already touched', async () => {
    ai('insulto')
    const create_time = String(Math.floor(Date.now() / 1000) - 3600)
    comments = [raw({ create_time }), raw({ comment_id: '2', create_time })]
    const row = { account_id: 'acct-1', channel: 'tiktok', category: null, hidden: false }
    const h = setup({}, [
      { ...row, comment_id: CID, reviewed_at: null },
      { ...row, comment_id: '2', reviewed_at: '2026-12-28T15:00:00Z' },
    ])
    expect(await sweepTikTokComments(h.db, config)).toBe(1)
    expect(sent('/comment/hide/').map((c) => c.body?.comment_id)).toEqual([CID])
  })
  it('takes only what is new and recent; old ones are hidden without an alert', async () => {
    ai('reclamo')
    const daysAgo = (d: number) => String(Math.floor(Date.now() / 1000) - d * 86_400)
    comments = [
      raw(),
      raw({ comment_id: '2', create_time: daysAgo(3) }),
      raw({ comment_id: '3', create_time: daysAgo(60) }),
    ]
    const h = setup({}, [{ account_id: 'acct-1', channel: 'tiktok', comment_id: CID, hidden: true }])
    expect(await sweepTikTokComments(h.db, config)).toBe(1)
    expect(sent('/comment/hide/').map((c) => c.body?.comment_id)).toEqual(['2'])
    expect(h.tables.notifications).toHaveLength(0)
    expect(await sweepTikTokComments(h.db, config)).toBe(0)
  })
})

describe('Redes', () => {
  const row = { account_id: 'acct-1', channel: 'tiktok', comment_id: CID, post_id: VID, hidden: true, created_at: '2026-12-28T15:00:00Z' }
  it('shows, answers and lists a TikTok comment', async () => {
    const h = setup({}, [row])
    expect(await runCommentAction(h.db, 'acct-1', 'cm-1', { action: 'show', channel: 'tiktok', commentId: CID })).toEqual({ ok: true })
    expect(sent('/comment/hide/')[0].body?.action).toBe('UNHIDE')
    expect(
      await runCommentAction(h.db, 'acct-1', 'cm-1', { action: 'reply', channel: 'tiktok', commentId: CID, text: 'Hola' }),
    ).toEqual({ ok: true })
    expect(sent('/reply/create/')[0].body).toEqual({ business_id: 'OPEN-1', video_id: VID, comment_id: CID, text: 'Hola' })
    const inbox = await loadCommentInbox(h.db, 'acct-1')
    expect(inbox).toMatchObject({ connected: true, items: [{ channel: 'tiktok', hidden: false, answered: true }] })
  })
  it('names TikTok when it refuses', async () => {
    hideAnswer = { code: 40001, message: 'no permission' }
    const r = await runCommentAction(setup({}, [row]).db, 'acct-1', null, { action: 'hide', channel: 'tiktok', commentId: CID })
    expect(r).toEqual({ ok: false, status: 502, error: 'TikTok no aplicó el cambio: no permission' })
  })
})

describe('ownsTikTokWebhook', () => {
  it('solo la cuenta de Inox recibe los avisos de la app compartida', () => {
    expect(ownsTikTokWebhook('4beea043-4589-4017-b9bb-b22a5075bd2d')).toBe(true)
    expect(ownsTikTokWebhook('otra-linea')).toBe(false)
  })
})
