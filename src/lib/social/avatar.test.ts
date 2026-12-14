import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  PROFILE_RETRY_MS,
  isStoredSocialAvatar,
  resetProfileRetries,
  shouldRetryProfile,
  storeSocialAvatar,
} from './avatar'

afterEach(() => {
  resetProfileRetries()
  vi.unstubAllGlobals()
})

describe('isStoredSocialAvatar', () => {
  it('recognizes only our own bucket copies', () => {
    expect(isStoredSocialAvatar('https://x.supabase.co/storage/v1/object/public/avatars/social/c1.jpg?v=1')).toBe(true)
    expect(isStoredSocialAvatar('https://platform-lookaside.fbsbx.com/platform/profilepic/?psid=1')).toBe(false)
    expect(isStoredSocialAvatar(null)).toBe(false)
  })
})

describe('shouldRetryProfile', () => {
  it('allows one attempt per sender per day', () => {
    const t0 = 1_000_000
    expect(shouldRetryProfile('facebook:1', t0)).toBe(true)
    expect(shouldRetryProfile('facebook:1', t0 + 1000)).toBe(false)
    expect(shouldRetryProfile('facebook:2', t0 + 1000)).toBe(true)
    expect(shouldRetryProfile('facebook:1', t0 + PROFILE_RETRY_MS)).toBe(true)
  })
})

describe('storeSocialAvatar', () => {
  const makeDb = (uploadError: unknown = null) => {
    const upload = vi.fn(async () => ({ error: uploadError }))
    const db = {
      storage: {
        from: () => ({
          upload,
          getPublicUrl: (p: string) => ({ data: { publicUrl: `https://x/storage/v1/object/public/avatars/${p}` } }),
        }),
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { db: db as any, upload }
  }

  it('copies the image into avatars/social/<id>', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } })))
    const { db, upload } = makeDb()
    const url = await storeSocialAvatar(db, 'c1', 'https://meta/pic')
    expect(url).toMatch(/avatars\/social\/c1\.jpg\?v=\d+$/)
    expect(upload).toHaveBeenCalledWith('social/c1.jpg', expect.any(Buffer), expect.objectContaining({ upsert: true }))
  })

  it('returns null for non-images and failed downloads', async () => {
    const { db } = makeDb()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { headers: { 'content-type': 'text/html' } })))
    expect(await storeSocialAvatar(db, 'c1', 'https://meta/pic')).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))
    expect(await storeSocialAvatar(db, 'c1', 'https://meta/pic')).toBeNull()
  })

  it('returns null when the upload fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })))
    const { db } = makeDb({ message: 'denied' })
    expect(await storeSocialAvatar(db, 'c1', 'https://meta/pic')).toBeNull()
  })
})
