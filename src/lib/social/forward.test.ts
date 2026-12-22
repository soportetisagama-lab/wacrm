import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { verifyHubSignature } from '@/lib/whatsapp/webhook-signature'
import { forwardSocialEntries, parseSocialRoutes, splitByRoute } from './forward'

const CASTOR = 'https://castor.example'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.META_SOCIAL_FORWARD_SECRET
})

describe('parseSocialRoutes', () => {
  it('reads id=origin items and skips malformed ones', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const routes = parseSocialRoutes(`1=${CASTOR}/, 2=${CASTOR}\nabc=${CASTOR},3=http://x.example,4`)
    expect([...routes]).toEqual([['1', CASTOR], ['2', CASTOR]])
    expect(parseSocialRoutes(undefined).size).toBe(0)
  })
})

describe('splitByRoute', () => {
  const body = { object: 'page', entry: [{ id: '1', a: 1 }, { id: '9' }, { id: '1', a: 2 }] }

  it('keeps everything local without routes', () => {
    const { local, remote } = splitByRoute(body, new Map())
    expect(local).toEqual(body)
    expect(remote.size).toBe(0)
  })

  it('separates a mixed batch', () => {
    const { local, remote } = splitByRoute(body, new Map([['1', CASTOR]]))
    expect(local).toEqual({ object: 'page', entry: [{ id: '9' }] })
    expect(remote.get(CASTOR)).toEqual({ object: 'page', entry: [{ id: '1', a: 1 }, { id: '1', a: 2 }] })
  })

  it('leaves nothing local when every entry is routed', () => {
    expect(splitByRoute({ object: 'page', entry: [{ id: '1' }] }, new Map([['1', CASTOR]])).local).toBeNull()
  })
})

describe('forwardSocialEntries', () => {
  const remote = new Map([[CASTOR, { object: 'page', entry: [{ id: '1' }] }]])
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  it('signs the body so the other line accepts it', async () => {
    process.env.META_SOCIAL_FORWARD_SECRET = 'shared'
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      void url
      void init
      return new Response('{}', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(await forwardSocialEntries(remote)).toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${CASTOR}/api/social/webhook`)
    const signature = (init.headers as Record<string, string>)['X-Hub-Signature-256']
    expect(verifyHubSignature(init.body as string, signature, 'shared')).toBe(true)
  })

  it('reports failure on a rejected or unreachable line, or without secret', async () => {
    expect(await forwardSocialEntries(remote)).toBe(false)
    process.env.META_SOCIAL_FORWARD_SECRET = 'shared'
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))
    expect(await forwardSocialEntries(remote)).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down') }))
    expect(await forwardSocialEntries(remote)).toBe(false)
  })
})
