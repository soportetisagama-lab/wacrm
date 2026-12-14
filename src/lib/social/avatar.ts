// ============================================================
// Profile photos of Facebook / Instagram contacts.
//
// Meta's profile_pic URLs are signed CDN links that expire after a few
// days, so the photo is copied into our own public `avatars` bucket
// (avatars/social/<contactId>.<ext>) and contacts.avatar_url points there.
//
// A contact without a photo (none on Meta, or the lookup failed) is
// retried at most once every RETRY_MS per process, so a chatty customer
// does not trigger a Graph call on every message.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

const BUCKET = 'avatars'
const MAX_BYTES = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 8_000
export const PROFILE_RETRY_MS = 24 * 60 * 60 * 1000

const lastAttempt = new Map<string, number>()

/** True when the stored avatar is already our own copy (never expires). */
export function isStoredSocialAvatar(url: string | null | undefined): boolean {
  return !!url && url.includes(`/storage/v1/object/public/${BUCKET}/social/`)
}

/** Whether a profile lookup may run now for this sender; records the attempt. */
export function shouldRetryProfile(key: string, now = Date.now()): boolean {
  const prev = lastAttempt.get(key)
  if (prev !== undefined && now - prev < PROFILE_RETRY_MS) return false
  lastAttempt.set(key, now)
  if (lastAttempt.size > 5000) {
    for (const [k, t] of lastAttempt) {
      if (now - t >= PROFILE_RETRY_MS) lastAttempt.delete(k)
    }
  }
  return true
}

/** Test hook. */
export function resetProfileRetries(): void {
  lastAttempt.clear()
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * Downloads a Meta profile picture and stores it in our bucket.
 * Returns the public URL (cache-busted) or null on any failure.
 */
export async function storeSocialAvatar(
  db: SupabaseClient,
  contactId: string,
  sourceUrl: string,
): Promise<string | null> {
  try {
    const res = await fetch(sourceUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) return null
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const ext = EXT_BY_TYPE[type]
    if (!ext) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > MAX_BYTES) return null

    const path = `social/${contactId}.${ext}`
    const { error } = await db.storage.from(BUCKET).upload(path, buf, {
      contentType: type,
      cacheControl: '86400',
      upsert: true,
    })
    if (error) {
      console.error('[social avatar] upload failed:', error.message)
      return null
    }
    const { publicUrl } = db.storage.from(BUCKET).getPublicUrl(path).data
    return `${publicUrl}?v=${Date.now()}`
  } catch {
    return null
  }
}
