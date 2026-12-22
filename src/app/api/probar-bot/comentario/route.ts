import { NextResponse } from 'next/server'

import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { META_SOCIAL_CHANNELS } from '@/lib/channels/types'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findCampaign } from '@/lib/social/comment-campaigns'
import { classifyComment, decideComment, matchHideWord } from '@/lib/social/comment-classify'
import { commentReplyTexts, type CommentReplyConfig } from '@/lib/social/comments'
import { loadModerationSettings } from '@/lib/social/moderation'

/**
 * "Probar bot" → pestaña Comentario FB/IG (solo administradores).
 * Body: { text }. Pasa el texto por la misma lista de palabras, la misma
 * IA y las mismas reglas que el agente de comentarios y devuelve lo que
 * haría. No llama a Meta, no guarda el comentario y no avisa a nadie.
 */
const MAX_TEXTO = 2000

export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const body = (await request.json().catch(() => null)) as { text?: unknown } | null
    const text = typeof body?.text === 'string' ? body.text.trim().slice(0, MAX_TEXTO) : ''
    if (!text) return NextResponse.json({ error: 'Escribe un comentario.' }, { status: 400 })

    const db = supabaseAdmin()
    const [settings, classification, campaign, { data }] = await Promise.all([
      loadModerationSettings(db, accountId),
      classifyComment(db, accountId, text),
      findCampaign(db, accountId, text, Date.now()),
      db
        .from('social_channel_configs')
        .select('*')
        .eq('account_id', accountId)
        .in('channel', [...META_SOCIAL_CHANNELS]),
    ])
    const configs = (data ?? []) as CommentReplyConfig[]
    const config = configs.find((c) => c.channel === 'messenger') ?? configs[0]
    const word = matchHideWord(text, settings.words)
    const decision = decideComment(classification, word)
    const { publicText, privateText } = campaign
      ? { publicText: campaign.public_text, privateText: campaign.private_text }
      : commentReplyTexts(config ?? {})
    // Elogios y otros: solo se contestan con las respuestas automáticas encendidas.
    const comoHoy = decision.asToday && config?.comment_replies_enabled === true

    return NextResponse.json({
      categoria: classification?.category ?? null,
      seguro: classification?.sure ?? false,
      palabra: word,
      oculto: decision.hide,
      respuesta_publica: decision.publicReply || comoHoy ? publicText : null,
      mensaje_interno: decision.dm || comoHoy ? privateText : null,
      aviso: decision.alert,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
