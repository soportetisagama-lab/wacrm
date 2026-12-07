import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { getBaseUrl } from '@/lib/http/base-url'
import { mediaFilename } from '@/lib/media/filename'
import type { ContentType } from '@/types'
import {
  INBOUND_MEDIA_BUCKET,
  parseInboundMediaRef,
  persistInboundMedia,
} from '@/lib/whatsapp/inbound-media'

// A short-lived, session-less link to a chat attachment.
//
// The Android wrapper's WebView has no DownloadListener, so neither a
// blob: download nor a target=_blank link does anything there. The app
// instead opens the file in a Chrome Custom Tab — which does NOT share
// the WebView's cookies, so the auth-gated proxy (/api/whatsapp/media/
// <id>) is useless to it. This route hands back a URL that works
// without a session for ~10 minutes. The message is read through the
// caller's RLS, so only someone who can see the conversation gets one.

const LINK_TTL_SECONDS = 600
const PROXY_PREFIX = '/api/whatsapp/media/'

interface LinkMessageRow {
  id: string
  content_type: ContentType
  content_text: string | null
  media_url: string | null
  media_storage_url: string | null
  filename: string | null
  is_sticker: boolean | null
  created_at: string
}

/** Extension of a storage path ("…/abc.pdf" → "pdf"), or null. */
function pathExtension(path: string): string | null {
  return path.match(/\.([A-Za-z0-9]{1,8})$/)?.[1]?.toLowerCase() ?? null
}

/**
 * Download name for the message. mediaFilename has no MIME type to go
 * on here, so when it falls back to ".bin" (or a name with no
 * extension) the stored object's own extension is used instead.
 */
function downloadName(row: LinkMessageRow, ext: string | null): string {
  const name = mediaFilename({
    content_type: row.content_type,
    content_text: row.content_text ?? undefined,
    filename: row.filename,
    media_url: row.media_url ?? undefined,
    created_at: row.created_at,
  })
  if (!ext) return name
  if (name.toLowerCase().endsWith('.bin')) return `${name.slice(0, -4)}.${ext}`
  if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) return `${name}.${ext}`
  return name
}

/** Public Supabase Storage URLs accept ?download=<name> to force a
 *  download under that name; any other URL is returned untouched. */
function withDownloadParam(url: string, name: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.pathname.includes('/storage/v1/object/public/')) return url
    parsed.searchParams.set('download', name)
    return parsed.toString()
  } catch {
    return url
  }
}

/** Link for a stored copy: a signed URL for a private-bucket ref, the
 *  URL itself for a public one; null when there's nothing usable. */
async function linkForStoredCopy(row: LinkMessageRow, stored: string): Promise<string | null> {
  const path = parseInboundMediaRef(stored)
  if (path) {
    const { data, error } = await supabaseAdmin()
      .storage.from(INBOUND_MEDIA_BUCKET)
      .createSignedUrl(path, LINK_TTL_SECONDS, {
        download: downloadName(row, pathExtension(path)),
      })
    if (error || !data?.signedUrl) {
      console.error('[media link] could not sign stored copy:', error?.message)
      return null
    }
    return data.signedUrl
  }
  if (/^https?:\/\//.test(stored)) {
    const ext = pathExtension(new URL(stored).pathname)
    return withDownloadParam(stored, downloadName(row, ext))
  }
  return null
}

export async function POST(request: Request) {
  try {
    let messageId: unknown
    try {
      ;({ messageId } = (await request.json()) as { messageId?: unknown })
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    if (typeof messageId !== 'string' || !messageId) {
      return NextResponse.json({ error: 'messageId is required' }, { status: 400 })
    }

    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Through the caller's own RLS — no row, no link.
    const { data: row } = await supabase
      .from('messages')
      .select(
        'id, content_type, content_text, media_url, media_storage_url, filename, is_sticker, created_at',
      )
      .eq('id', messageId)
      .maybeSingle<LinkMessageRow>()
    if (!row || !row.media_url) {
      return NextResponse.json({ error: 'Media not found' }, { status: 404 })
    }

    // Outbound (or any direct) URL: already reachable without a session.
    if (!row.media_url.startsWith(PROXY_PREFIX)) {
      const absolute = new URL(row.media_url, getBaseUrl(request)).toString()
      if (!/^https?:\/\//.test(absolute)) {
        return NextResponse.json({ error: 'Media not found' }, { status: 404 })
      }
      const ext = pathExtension(new URL(absolute).pathname)
      return NextResponse.json({ url: withDownloadParam(absolute, downloadName(row, ext)) })
    }

    // Inbound: our stored copy, made now from Meta if there isn't one yet.
    let stored = row.media_storage_url
    if (!stored) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('account_id')
        .eq('user_id', user.id)
        .maybeSingle()
      const accountId = profile?.account_id as string | undefined
      if (!accountId) {
        return NextResponse.json(
          { error: 'Your profile is not linked to an account.' },
          { status: 403 },
        )
      }
      const mediaId = decodeURIComponent(row.media_url.slice(PROXY_PREFIX.length).split(/[?#]/)[0])
      stored = await persistInboundMedia(supabaseAdmin(), {
        accountId,
        messageDbId: row.id,
        mediaId,
        mimeType: '',
        filename: row.filename,
        isPhoto: row.content_type === 'image' && !row.is_sticker,
      })
      if (!stored) {
        return NextResponse.json({ error: 'Media no longer available' }, { status: 404 })
      }
    }

    const url = await linkForStoredCopy(row, stored)
    if (!url) {
      return NextResponse.json({ error: 'Media no longer available' }, { status: 404 })
    }
    return NextResponse.json({ url })
  } catch (error) {
    console.error('Error in WhatsApp media link POST:', error)
    return NextResponse.json({ error: 'Failed to create media link' }, { status: 500 })
  }
}
