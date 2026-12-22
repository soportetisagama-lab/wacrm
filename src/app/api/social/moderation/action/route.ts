import { NextResponse } from 'next/server'

import { ForbiddenError, getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { canModerateComments } from '@/lib/auth/roles'
import { isMetaSocialChannel } from '@/lib/channels/types'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { applyHidden } from '@/lib/social/moderation'

/**
 * Body: { channel, comment_id, hidden } — "Volver a mostrar" / "Ocultar".
 * Only comments the agent already recorded for the caller's account.
 */
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    if (!canModerateComments(ctx.role)) throw new ForbiddenError('No tienes acceso a los comentarios.')
    const body = (await request.json().catch(() => null)) as {
      channel?: unknown
      comment_id?: unknown
      hidden?: unknown
    } | null
    if (
      !body ||
      !isMetaSocialChannel(body.channel) ||
      typeof body.comment_id !== 'string' ||
      typeof body.hidden !== 'boolean'
    ) {
      return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 })
    }

    const db = supabaseAdmin()
    const { data: row } = await db
      .from('social_comment_moderation')
      .select('comment_id')
      .eq('account_id', ctx.accountId)
      .eq('channel', body.channel)
      .eq('comment_id', body.comment_id)
      .maybeSingle()
    if (!row) return NextResponse.json({ error: 'Comentario no encontrado.' }, { status: 404 })

    const { data: config } = await db
      .from('social_channel_configs')
      .select('access_token')
      .eq('account_id', ctx.accountId)
      .eq('channel', body.channel)
      .maybeSingle()
    if (!config) return NextResponse.json({ error: 'La cuenta ya no está conectada.' }, { status: 400 })

    const failure = await applyHidden(
      config as { access_token: string },
      body.channel,
      body.comment_id,
      body.hidden,
    )
    if (failure) return NextResponse.json({ error: `Meta no aplicó el cambio: ${failure}` }, { status: 502 })

    const { error } = await db
      .from('social_comment_moderation')
      .update({
        hidden: body.hidden,
        hide_error: null,
        reviewed_by: ctx.userId,
        reviewed_at: new Date().toISOString(),
      })
      .eq('account_id', ctx.accountId)
      .eq('channel', body.channel)
      .eq('comment_id', body.comment_id)
    if (error) console.error('[comment-agent] manual change not stored:', error.message)
    return NextResponse.json({ ok: true, hidden: body.hidden })
  } catch (err) {
    return toErrorResponse(err)
  }
}
