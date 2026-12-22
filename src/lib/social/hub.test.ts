import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const inbox = vi.hoisted(() => ({ loadCommentInbox: vi.fn(), runCommentAction: vi.fn() }))
vi.mock('./comment-inbox', () => inbox)

import { loadHub, runHubAction, shortLineLabel } from './hub'

const db = {} as never
const target = (id: string) => ({
  id,
  label: `Sagama ${id}`,
  url: `https://${id}.test`,
  apiKey: `key-${id}`,
  template: 't',
  language: 'es',
})
const item = (id: string, at: string) => ({ channel: 'messenger', comment_id: id, created_at: at })

beforeEach(() => {
  vi.stubEnv(
    'LINE_TRANSFER_CONFIG',
    JSON.stringify({ from: 'Sagama Inox', targets: [target('castor'), target('maxi')] }),
  )
  vi.spyOn(console, 'error').mockImplementation(() => {})
  inbox.loadCommentInbox.mockResolvedValue({
    mode: 'on',
    connected: true,
    items: [item('a', '2026-12-22T10:00:00Z')],
  })
  inbox.runCommentAction.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('loadHub', () => {
  it('merges the lines, newest first, and one failing never hides the rest', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('castor')
          ? Response.json({ data: { mode: 'off', connected: true, items: [item('b', '2026-12-22T11:00:00Z')] } })
          : new Response('nope', { status: 502 }),
      ),
    )
    const hub = await loadHub(db, 'acct-1')
    expect(hub.items.map((i) => [i.line, i.comment_id])).toEqual([
      ['castor', 'b'],
      ['inox', 'a'],
    ])
    expect(hub.lines.map((l) => [l.id, l.label, l.status])).toEqual([
      ['inox', 'Inox', 'ok'],
      ['castor', 'castor', 'ok'],
      ['maxi', 'maxi', 'error'],
    ])
    // Addresses and keys never reach the browser.
    expect(JSON.stringify(hub)).not.toMatch(/key-|https:/)
  })
})

describe('runHubAction', () => {
  const hide = { action: 'hide', channel: 'messenger', commentId: 'b' } as const

  it('runs its own line here and the others through their API', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { done: true } }))
    vi.stubGlobal('fetch', fetch)
    expect(await runHubAction(db, 'acct-1', 'u1', 'inox', hide)).toEqual({ ok: true })
    expect(inbox.runCommentAction).toHaveBeenCalledWith(db, 'acct-1', 'u1', hide)
    expect(fetch).not.toHaveBeenCalled()

    expect(await runHubAction(db, 'acct-1', 'u1', 'castor', hide)).toEqual({ ok: true })
    expect(fetch.mock.calls[0][0]).toBe('https://castor.test/api/v1/social/comments')
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer key-castor')
    expect(inbox.runCommentAction).toHaveBeenCalledOnce()
  })

  it("refuses an unknown line and passes on the line's own error", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { message: 'Meta no quiso' } }, { status: 502 })))
    expect(await runHubAction(db, 'acct-1', 'u1', 'otra', hide)).toMatchObject({ ok: false, status: 404 })
    expect(await runHubAction(db, 'acct-1', 'u1', 'castor', hide)).toEqual({ ok: false, status: 502, error: 'Meta no quiso' })
  })
})

it('shortLineLabel drops the company name', () => {
  expect(shortLineLabel('Sagama Castor Ideas')).toBe('Castor Ideas')
  expect(shortLineLabel('Sagama')).toBe('Sagama')
})
