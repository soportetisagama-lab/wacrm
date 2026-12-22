import { afterEach, describe, expect, it, vi } from 'vitest'

import { hasSocialHub, sendAlertToHub } from './hub-alert'

const target = (id: string) => ({ id, label: id, url: `https://${id}.test/`, apiKey: 'k', template: 't', language: 'es' })
const configure = (...ids: string[]) =>
  vi.stubEnv('LINE_TRANSFER_CONFIG', JSON.stringify({ from: 'Sagama Castor', targets: ids.map(target) }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('sendAlertToHub', () => {
  it('does nothing without a hub (the hub itself, or no config)', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    configure('castor')
    expect(hasSocialHub()).toBe(false)
    expect(await sendAlertToHub({ title: 'a', body: 'b' })).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends the alert with the line name', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    configure('maxi', 'inox')
    expect(await sendAlertToHub({ title: 'a', body: 'b' })).toBe(true)
    expect(fetch.mock.calls[0][0]).toBe('https://inox.test/api/v1/social/alerts')
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ line: 'Sagama Castor', title: 'a', body: 'b' })
  })

  it('is false, without throwing, when the hub refuses or is down', async () => {
    configure('inox')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 404 })))
    expect(await sendAlertToHub({ title: 'a', body: 'b' })).toBe(false)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
    expect(await sendAlertToHub({ title: 'a', body: 'b' }, 0)).toBe(false)
  })

  it('tries once more while the hub restarts', async () => {
    configure('inox')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    expect(await sendAlertToHub({ title: 'a', body: 'b' }, 0)).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
