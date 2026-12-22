import { beforeEach, describe, expect, it, vi } from 'vitest'

const graph = vi.hoisted(() => ({
  replyToComment: vi.fn(),
  sendPrivateReply: vi.fn(),
  fetchSocialProfile: vi.fn(),
  setCommentHidden: vi.fn(),
}))
const classifyComment = vi.hoisted(() => vi.fn())
const sendPushToUser = vi.hoisted(() => vi.fn())

vi.mock('./graph', () => {
  class GraphApiError extends Error {
    constructor(
      message: string,
      readonly code: number | null = null,
      readonly subcode: number | null = null,
    ) {
      super(message)
    }
  }
  return { GraphApiError, ...graph }
})
vi.mock('./comment-classify', async (original) => ({
  ...(await original<typeof import('./comment-classify')>()),
  classifyComment,
}))
vi.mock('@/lib/notifications/push-send', () => ({ sendPushToUser }))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { encrypt } from '@/lib/whatsapp/encryption'
import { processSocialComment } from './comments'
import { GraphApiError } from './graph'
import { resetModerationAlerts } from './moderation'
import type { SocialCommentEvent } from './parse'

const NOW = Date.parse('2026-12-22T15:00:00Z')
const order: string[] = []

function setup(mode: 'off' | 'observe' | 'on' | null, repliesOn = true) {
  return fakeDb({
    social_channel_configs: [
      {
        id: 'cfg',
        account_id: 'acct-1',
        user_id: 'admin-1',
        channel: 'messenger',
        external_id: 'PAGE-1',
        page_id: 'PAGE-1',
        access_token: encrypt('page-token'),
        enabled: true,
        comment_replies_enabled: repliesOn,
      },
    ],
    social_moderation_settings: mode ? [{ account_id: 'acct-1', mode, words: null }] : [],
    profiles: [
      { user_id: 'cm-1', account_id: 'acct-1', account_role: 'community_manager' },
      { user_id: 'admin-1', account_id: 'acct-1', account_role: 'owner' },
    ],
  })
}

function comment(text: string | null, overrides: Partial<SocialCommentEvent> = {}): SocialCommentEvent {
  return {
    channel: 'messenger',
    externalId: 'PAGE-1',
    commentId: 'c-1',
    postId: 'POST-1',
    commenterId: 'USER-9',
    commenterName: 'Ana P.',
    text,
    timestamp: NOW - 60_000,
    live: false,
    ...overrides,
  }
}

const says = (category: string, sure = true) => classifyComment.mockResolvedValue({ category, sure })

beforeEach(() => {
  vi.clearAllMocks()
  resetModerationAlerts()
  order.length = 0
  graph.replyToComment.mockImplementation(async () => (order.push('public'), 'reply-1'))
  graph.sendPrivateReply.mockImplementation(
    async () => (order.push('private'), { messageId: 'mid-1', recipientId: 'PSID-9' }),
  )
  graph.setCommentHidden.mockImplementation(async () => void order.push('hide'))
  graph.fetchSocialProfile.mockResolvedValue(null)
  sendPushToUser.mockResolvedValue(undefined)
})

describe('comment agent', () => {
  it('off (or without settings): answered as always, nothing reviewed', async () => {
    for (const mode of ['off', null] as const) {
      order.length = 0
      const { db, tables } = setup(mode)
      expect(await processSocialComment(db, comment('estafa'), NOW)).toEqual({ public: 'sent', private: 'sent' })
      expect(order).toEqual(['public', 'private'])
      expect(tables.social_comment_moderation ?? []).toHaveLength(0)
    }
    expect(classifyComment).not.toHaveBeenCalled()
  })

  it('observe: answered as always, only written down, no alerts', async () => {
    says('reclamo')
    const { db, tables } = setup('observe')
    await processSocialComment(db, comment('Estafa, no me entregaron'), NOW)
    expect(order).toEqual(['public', 'private'])
    expect(tables.social_comment_moderation[0]).toMatchObject({
      mode: 'observe',
      category: 'reclamo',
      wants_hide: true,
      matched_word: 'estafa',
    })
    expect(tables.social_comment_moderation[0].hidden).toBeUndefined()
    expect(tables.notifications ?? []).toHaveLength(0)
  })

  it('on: a criticism gets the private message first and is hidden after', async () => {
    says('critica')
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('Está caro'), NOW)
    expect(order).toEqual(['private', 'hide'])
    expect(graph.setCommentHidden).toHaveBeenCalledWith({
      channel: 'messenger',
      commentId: 'c-1',
      hidden: true,
      accessToken: 'page-token',
    })
    expect(tables.social_comment_moderation[0]).toMatchObject({ hidden: true, dm_status: 'sent', alert_reason: null })
  })

  it('on: an inquiry stays visible with the public reply and the private message', async () => {
    says('consulta')
    for (const repliesOn of [true, false]) {
      order.length = 0
      const { db, tables } = setup('on', repliesOn)
      await processSocialComment(db, comment('¿Tienen planchas?'), NOW)
      expect(order).toEqual(['public', 'private'])
      expect(tables.social_comment_moderation[0]).toMatchObject({ wants_hide: false, dm_status: 'sent', alert_reason: null })
      expect(tables.social_comment_moderation[0].hidden).toBeUndefined()
    }
  })

  it('on: an inquiry under another comment only gets the private message', async () => {
    says('consulta')
    const { db } = setup('on')
    await processSocialComment(db, comment('¿precio?', { nested: true }), NOW)
    expect(order).toEqual(['private'])
  })

  it('on: an inquiry whose message fails stays visible and alerts', async () => {
    says('consulta')
    graph.sendPrivateReply.mockRejectedValue(new GraphApiError('boom', 1, null))
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('¿precio?'), NOW)
    expect(order).toEqual(['public'])
    expect(tables.notifications).toHaveLength(1)
  })

  it('on: the private message goes even with the automatic replies off', async () => {
    says('critica')
    const { db } = setup('on', false)
    await processSocialComment(db, comment('precio'), NOW)
    expect(order).toEqual(['private', 'hide'])
  })

  it('on: if the message cannot be sent the comment stays visible and alerts', async () => {
    says('critica')
    graph.sendPrivateReply.mockRejectedValue(new GraphApiError('boom', 1, null))
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('precio'), NOW)
    expect(graph.setCommentHidden).not.toHaveBeenCalled()
    expect(tables.social_comment_moderation[0]).toMatchObject({ dm_status: 'failed', alert_reason: 'mensaje' })
    expect(tables.notifications).toHaveLength(1)
  })

  it('on: a comment that already has its private reply counts as reached', async () => {
    says('critica')
    graph.sendPrivateReply.mockRejectedValue(new GraphApiError('(#10900) Activity already replied to', 10900, null))
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('precio'), NOW)
    expect(tables.social_comment_moderation[0]).toMatchObject({ dm_status: 'already', hidden: true })
  })

  it('on: a second comment of the same person is hidden without a second message', async () => {
    says('critica')
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('precio'), NOW)
    await processSocialComment(db, comment('¿y medidas?', { commentId: 'c-2' }), NOW + 1000)
    expect(graph.sendPrivateReply).toHaveBeenCalledTimes(1)
    expect(tables.social_comment_moderation[1]).toMatchObject({ dm_status: 'already', hidden: true })
  })

  it('on: insults and spam are hidden without any reply', async () => {
    for (const c of ['insulto', 'spam']) {
      order.length = 0
      says(c)
      const { db, tables } = setup('on')
      await processSocialComment(db, comment('...'), NOW)
      expect(order).toEqual(['hide'])
      expect(tables.notifications ?? []).toHaveLength(0)
    }
  })

  it('on: a complaint is hidden and only the Community Manager is told', async () => {
    says('reclamo')
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('Estafa, no me entregaron'), NOW)
    expect(order).toEqual(['hide'])
    expect(tables.notifications).toHaveLength(1)
    expect(tables.notifications[0]).toMatchObject({
      user_id: 'cm-1',
      type: 'comment_alert',
      title: '⚠️ Reclamo en Facebook',
      body: 'Ana P.: “Estafa, no me entregaron”. Ya se ocultó.',
    })
    expect(sendPushToUser).toHaveBeenCalledTimes(1)
    expect(sendPushToUser.mock.calls[0][0]).toBe('cm-1')
  })

  it('on: a line without Community Manager hands the alert to the hub line', async () => {
    says('reclamo')
    vi.stubEnv(
      'LINE_TRANSFER_CONFIG',
      JSON.stringify({
        from: 'Sagama Castor',
        targets: [
          { id: 'inox', label: 'Sagama Inox', url: 'https://inox.test', apiKey: 'k', template: 't', language: 'es' },
        ],
      }),
    )
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    try {
      const { db, tables } = setup('on')
      tables.profiles = tables.profiles.filter((p) => p.account_role !== 'community_manager')
      await processSocialComment(db, comment('Estafa, no me entregaron'), NOW)
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch.mock.calls[0][0]).toBe('https://inox.test/api/v1/social/alerts')
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ line: 'Sagama Castor' })
      expect(tables.notifications ?? []).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  })

  it('on: a comment already answered by hand still gets the private message, never a second reply', async () => {
    says('consulta')
    const { db, tables } = setup('on')
    tables.social_comment_replies = [
      {
        channel: 'messenger',
        comment_id: 'c-1',
        account_id: 'acct-1',
        post_id: 'POST-1',
        commenter_id: 'manual:c-1',
        public_reply_id: 'by-hand',
      },
    ]
    await processSocialComment(db, comment('¿Precio?', { edited: true }), NOW)
    expect(order).toEqual(['private'])
    expect(tables.social_comment_replies).toEqual([
      expect.objectContaining({ commenter_id: 'USER-9', public_reply_id: 'by-hand', private_message_id: 'mid-1' }),
    ])
    expect(tables.social_comment_moderation[0]).toMatchObject({ dm_status: 'sent', alert_reason: null })
  })

  it('on: praise stays visible and is answered as always', async () => {
    says('elogio')
    const { db } = setup('on')
    await processSocialComment(db, comment('¡Qué buen trabajo!'), NOW)
    expect(order).toEqual(['public', 'private'])
  })

  it('on: without AI nothing is hidden, the person is written to, one alert per hour', async () => {
    classifyComment.mockResolvedValue(null)
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('hola'), NOW)
    await processSocialComment(db, comment('hola', { commentId: 'c-2', commenterId: 'U-2' }), NOW)
    expect(order).toEqual(['private', 'private'])
    expect(tables.notifications).toHaveLength(1)
  })

  it('on: with the AI down, every comment hidden by its word or left without message alerts', async () => {
    classifyComment.mockResolvedValue(null)
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('¿no es estafa? precio'), NOW)
    await processSocialComment(db, comment('¿no es estafa?', { commentId: 'c-2', commenterId: 'U-2' }), NOW)
    expect(order).toEqual(['hide', 'hide'])
    expect(tables.notifications).toHaveLength(2)

    graph.sendPrivateReply.mockRejectedValue(new GraphApiError('boom', 1, null))
    await processSocialComment(db, comment('hola', { commentId: 'c-3', commenterId: 'U-3' }), NOW)
    await processSocialComment(db, comment('hola', { commentId: 'c-4', commenterId: 'U-4' }), NOW)
    expect(order).toEqual(['hide', 'hide'])
    expect(tables.notifications).toHaveLength(4)
  })

  it('on: a listed word is hidden even if the message fails, with an alert', async () => {
    says('duda')
    graph.sendPrivateReply.mockRejectedValue(new GraphApiError('boom', 1, null))
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('¿no es estafa?'), NOW)
    expect(tables.social_comment_moderation[0]).toMatchObject({ hidden: true, alert_reason: 'mensaje' })
    expect(tables.notifications).toHaveLength(1)
  })

  it('on: two comments at once — the second waits for how the first message ends', async () => {
    vi.useFakeTimers()
    try {
      for (const ok of [true, false]) {
        says('critica')
        const { db, tables } = setup('on')
        graph.sendPrivateReply.mockImplementationOnce(async () => {
          await new Promise((r) => setTimeout(r, 5000))
          if (!ok) throw new GraphApiError('boom', 1, null)
          return { messageId: 'mid-1', recipientId: null }
        })
        const first = processSocialComment(db, comment('precio'), NOW)
        await vi.advanceTimersByTimeAsync(100)
        const second = processSocialComment(db, comment('info', { commentId: 'c-2' }), NOW)
        await vi.advanceTimersByTimeAsync(30_000)
        await Promise.all([first, second])
        const row = tables.social_comment_moderation.find((r) => r.comment_id === 'c-2')
        expect(row).toMatchObject(ok ? { dm_status: 'already', hidden: true } : { dm_status: 'failed' })
        if (!ok) expect(row?.hidden).toBeUndefined()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores our own replies under a comment by username', async () => {
    const { db, tables } = setup('on')
    tables.social_channel_configs[0].username = 'sagama'
    await processSocialComment(db, comment('¡Hola!', { nested: true, commenterName: '@sagama' }), NOW)
    expect(classifyComment).not.toHaveBeenCalled()
  })

  it('on: if Meta refuses to hide, it is recorded as visible and alerts', async () => {
    says('insulto')
    graph.setCommentHidden.mockRejectedValue(new Error('no permission'))
    const { db, tables } = setup('on')
    await processSocialComment(db, comment('...'), NOW)
    expect(tables.social_comment_moderation[0]).toMatchObject({
      hidden: false,
      hide_error: 'no permission',
      alert_reason: 'ocultar',
    })
  })

  it('a photo alone is not sent to the AI', async () => {
    const { db } = setup('on')
    await processSocialComment(db, comment(null), NOW)
    expect(classifyComment).not.toHaveBeenCalled()
    expect(order).toEqual(['public', 'private'])
  })

  it('a redelivered comment is reviewed once; an edit with new text again', async () => {
    says('elogio')
    const { db, tables } = setup('on', false)
    await processSocialComment(db, comment('lindo'), NOW)
    await processSocialComment(db, comment('lindo'), NOW)
    await processSocialComment(db, comment('lindo', { edited: true }), NOW)
    expect(classifyComment).toHaveBeenCalledTimes(1)
    says('insulto')
    await processSocialComment(db, comment('feo', { edited: true }), NOW)
    expect(tables.social_comment_moderation).toHaveLength(1)
    expect(tables.social_comment_moderation[0]).toMatchObject({ comment_text: 'feo', category: 'insulto', hidden: true })
  })

  it('edits and replies under a comment are never auto-answered', async () => {
    says('elogio')
    for (const mode of ['off', 'observe', 'on'] as const) {
      const { db } = setup(mode)
      await processSocialComment(db, comment('gracias', { nested: true }), NOW)
      await processSocialComment(db, comment('gracias!', { commentId: 'c-3', edited: true }), NOW)
    }
    expect(order).toEqual([])
  })

  it('Instagram Live comments skip the agent', async () => {
    const { db } = setup('on')
    await processSocialComment(db, comment('hola', { live: true }), NOW)
    expect(classifyComment).not.toHaveBeenCalled()
    expect(order).toEqual(['private'])
  })
})
