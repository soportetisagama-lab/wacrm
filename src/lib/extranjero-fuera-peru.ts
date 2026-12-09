import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { endPeruNoticeRun, findPeruNoticeRun } from '@/lib/flows/engine'
import { engineSendText } from '@/lib/flows/meta-send'
import { attentionFields } from '@/lib/conversations/attention'
import { asesorReal } from '@/lib/conversations/perfil-sin-numero'
import { verificadorPeruOpenAi, type VerificadorPeru } from '@/lib/derivacion-clasificar'
import {
  NOTA_EXTRANJERO_FUERA_PERU,
  esNumeroExtranjero,
  numeroSeDerivara,
  programarDerivacionExtranjeroFueraDePeru,
} from '@/lib/derivacion-auto'

// ============================================================
// Número extranjero que responde que NO está en Perú al aviso "solo
// atendemos Perú" (botón "Sí, estoy en Perú"). Antes, un "No" escrito no
// era el botón: el flujo lo trataba como respuesta no reconocida y seguía
// con la bienvenida. Ahora, antes del flujo, la IA (solo OpenAI,
// verificadorPeruOpenAi) revisa la respuesta: si dice que no está en Perú,
// el bot se despide una vez, termina el flujo, queda en pausa en ese chat
// y el chat va como lead ATC normal (derivarExtranjeroFueraDePeru).
// ============================================================

const LOG = '[extranjero-fuera-peru]'

/** Despedida única al extranjero que no está en Perú (sin precios). */
export const DESPEDIDA_EXTRANJERO_FUERA_PERU =
  '¡Muchas gracias por escribirnos! 🙌 Por ahora solo atendemos pedidos dentro de Perú. ' +
  'Si algún día necesitas algo en Perú, aquí estaremos para ayudarte.'

type ConvPausa = {
  ai_autoreply_disabled?: boolean | null
  ai_handoff_summary?: string | null
}

/**
 * True si el bot quedó en pausa por la despedida. Si alguien vuelve a
 * encender la IA del chat (ai_autoreply_disabled false), el bot responde.
 */
export function enPausaFueraDePeru(conv: ConvPausa | null | undefined): boolean {
  return (
    !!conv &&
    conv.ai_autoreply_disabled === true &&
    (conv.ai_handoff_summary ?? '').includes(NOTA_EXTRANJERO_FUERA_PERU)
  )
}

export type RutaFueraDePeru = 'despedida' | 'en_pausa' | null

export interface RutaFueraDePeruInput {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  phone: string | null | undefined
  text: string
  /** Toque de botón o lista: no se silencia (p. ej. "Sí, estoy en Perú"). */
  isInteractive: boolean
  /** Para los tests; por defecto OpenAI. */
  verificarPeru?: VerificadorPeru
  db?: SupabaseClient
}

/**
 * Llamado por el webhook antes de los flujos. 'despedida' = se despidió
 * ahora; 'en_pausa' = ya se había despedido y el bot no responde; null =
 * sigue el flujo normal. Nunca lanza (ante un error, null).
 */
export async function routeExtranjeroFueraDePeru(input: RutaFueraDePeruInput): Promise<RutaFueraDePeru> {
  const db = input.db ?? supabaseAdmin()
  try {
    const { data } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_handoff_summary, unread_count')
      .eq('id', input.conversationId)
      .maybeSingle()
    const conv = data as
      | (ConvPausa & { assigned_agent_id?: string | null; unread_count?: number | null })
      | null
    if (!conv) return null
    if (!input.isInteractive && enPausaFueraDePeru(conv)) return 'en_pausa'

    if (input.isInteractive || !input.text.trim() || !esNumeroExtranjero(input.phone)) return null
    if (await asesorReal(db, conv.assigned_agent_id)) return null
    const runId = await findPeruNoticeRun(input.accountId, input.contactId)
    if (!runId) return null
    const verificar = input.verificarPeru ?? verificadorPeruOpenAi(db)
    if ((await verificar({ accountId: input.accountId, conversationId: input.conversationId })) !== 'fuera_de_peru') {
      return null
    }

    await endPeruNoticeRun(runId)
    await despedirFueraDePeru(db, input, conv)
    return 'despedida'
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId: input.conversationId })
    return null
  }
}

export interface DespedidaFueraDePeruInput {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  phone: string | null | undefined
}

/**
 * Despedida única, bot en pausa en el chat y derivación como lead ATC.
 * La usa routeExtranjeroFueraDePeru y el flujo de fin de semana
 * (lib/finde-llamada) cuando el extranjero dice que no está en Perú.
 * `conv` evita releer la conversación si el llamador ya la tiene.
 */
export async function despedirFueraDePeru(
  db: SupabaseClient,
  input: DespedidaFueraDePeruInput,
  conv?: { ai_handoff_summary?: string | null; unread_count?: number | null } | null,
): Promise<void> {
  let actual = conv
  if (!actual) {
    const { data } = await db
      .from('conversations')
      .select('ai_handoff_summary, unread_count')
      .eq('id', input.conversationId)
      .maybeSingle()
    actual = (data as { ai_handoff_summary?: string | null; unread_count?: number | null } | null) ?? {}
  }
  try {
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: DESPEDIDA_EXTRANJERO_FUERA_PERU,
      aiGenerated: false,
    })
  } catch (err) {
    console.error(LOG, 'no se pudo enviar la despedida:', err instanceof Error ? err.message : err, {
      conversationId: input.conversationId,
    })
  }
  const resumen = (actual.ai_handoff_summary ?? '').trim()
  const { error } = await db
    .from('conversations')
    .update({
      ...attentionFields(actual.unread_count),
      status: 'pending',
      ai_autoreply_disabled: true,
      ai_handoff_summary: resumen.includes(NOTA_EXTRANJERO_FUERA_PERU)
        ? resumen
        : resumen
          ? `${resumen}
${NOTA_EXTRANJERO_FUERA_PERU}`
          : NOTA_EXTRANJERO_FUERA_PERU,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.conversationId)
  if (error) console.error(LOG, 'no se pudo pausar el bot:', error.message, { conversationId: input.conversationId })
  console.log(LOG, 'despedida enviada y bot en pausa', { conversationId: input.conversationId })

  if (numeroSeDerivara(input.phone)) programarDerivacionExtranjeroFueraDePeru(db, input.conversationId)
}
