import { NextResponse } from 'next/server'

import { ForbiddenError, getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account'
import { canEditSettings, canModerateComments } from '@/lib/auth/roles'
import { META_SOCIAL_CHANNELS } from '@/lib/channels/types'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { cleanHideWords } from '@/lib/social/comment-classify'
import { subscribePageToApp } from '@/lib/social/graph'
import { communityManagerIds, loadModerationSettings } from '@/lib/social/moderation'
import { decrypt } from '@/lib/whatsapp/encryption'

// Comment agent (migration 105): settings + history for the "Comentarios"
// tab of Agentes IA. Admins and the Community Manager read; only admins
// change the settings. The tables have no write policies and only admins
// can select them, so the role is checked here and the service role used.

const LIMIT = 100

export async function GET() {
  try {
    const ctx = await getCurrentAccount()
    if (!canModerateComments(ctx.role)) throw new ForbiddenError('No tienes acceso a los comentarios.')
    const db = supabaseAdmin()
    const { data, error } = await db
      .from('social_comment_moderation')
      .select(
        'channel, comment_id, post_id, commenter_name, comment_text, mode, category, matched_word, wants_hide, wants_dm, hidden, hide_error, dm_status, alert_reason, reviewed_at, created_at',
      )
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false })
      .limit(LIMIT)
    // Before migration 105.
    if (error) return NextResponse.json({ ready: false })

    const [settings, managers] = await Promise.all([
      loadModerationSettings(db, ctx.accountId),
      communityManagerIds(db, ctx.accountId),
    ])
    return NextResponse.json({
      ready: true,
      can_edit: canEditSettings(ctx.role),
      mode: settings.mode,
      words: canEditSettings(ctx.role) ? settings.words : [],
      has_community_manager: managers.length > 0,
      items: data ?? [],
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Body: { mode?: 'off'|'observe'|'on', words?: string[] } — admins only. */
export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await request.json().catch(() => null)) as { mode?: unknown; words?: unknown } | null
    const patch: Record<string, unknown> = {}

    if (body?.words !== undefined) {
      const words = cleanHideWords(body.words)
      if (!words) {
        return NextResponse.json(
          { error: 'Revisa la lista: hasta 200 palabras o frases, de 40 caracteres como máximo.' },
          { status: 400 },
        )
      }
      patch.words = words
    }
    if (body?.mode !== undefined) {
      if (body.mode !== 'off' && body.mode !== 'observe' && body.mode !== 'on') {
        return NextResponse.json({ error: 'Modo inválido.' }, { status: 400 })
      }
      patch.mode = body.mode
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 })
    }

    const db = supabaseAdmin()
    if (patch.mode === 'observe' || patch.mode === 'on') {
      const { data } = await db
        .from('social_channel_configs')
        .select('channel, page_id, access_token')
        .eq('account_id', ctx.accountId)
        .in('channel', [...META_SOCIAL_CHANNELS])
      const rows = (data ?? []) as { channel: string; page_id: string; access_token: string }[]
      if (rows.length === 0) {
        return NextResponse.json({ error: 'Primero conecta la página de Facebook.' }, { status: 400 })
      }
      // Meta only delivers Facebook comments with the page's `feed` field.
      const page = rows.find((r) => r.channel === 'messenger')
      if (page) {
        try {
          await subscribePageToApp({
            pageId: page.page_id,
            accessToken: decrypt(page.access_token),
            comments: true,
            strictFeed: true,
          })
        } catch (err) {
          return NextResponse.json(
            {
              error: `Meta no permitió leer los comentarios de la página: ${err instanceof Error ? err.message : 'error desconocido'}. Revisa que el token tenga los permisos de comentarios.`,
            },
            { status: 400 },
          )
        }
      }
    }

    const { error } = await db
      .from('social_moderation_settings')
      .upsert(
        { account_id: ctx.accountId, ...patch, updated_at: new Date().toISOString() },
        { onConflict: 'account_id' },
      )
    if (error) {
      console.error('[comment-agent] settings not saved:', error.message)
      return NextResponse.json({ error: 'No se pudo guardar el cambio.' }, { status: 500 })
    }
    return NextResponse.json({ ok: true, ...patch })
  } catch (err) {
    return toErrorResponse(err)
  }
}
