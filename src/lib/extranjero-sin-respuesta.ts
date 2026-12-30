import type { SupabaseClient } from '@supabase/supabase-js'
import { isPeruNoticeNode } from '@/lib/flows/engine'
import { asesorReal } from '@/lib/conversations/perfil-sin-numero'
import {
  esNumeroExtranjero,
  numeroSeDerivara,
  programarDerivacionExtranjeroFueraDePeru,
} from '@/lib/derivacion-auto'

// ============================================================
// Número extranjero que NO responde al aviso "solo atendemos Perú". Antes
// el flujo vencía a las 24 h y el chat quedaba sin asesor ni lead. Ahora,
// tras 2 h sin escribir (una hora después del recordatorio), va a ATC como
// lead normal, con la misma derivación que quien dice que no está en Perú,
// pero sin despedida ni pausa: el aviso sigue activo y, si luego confirma
// Perú, derivarExtranjeroSiParaPeru lo reabre y lo pasa a un asesor.
// Lo llama el cron de flujos (/api/flows/cron) con cada flujo activo.
// ============================================================

const LOG = '[extranjero-sin-respuesta]'

/** Minutos sin respuesta del cliente antes de enviarlo a ATC. */
export const EXTRANJERO_SIN_RESPUESTA_MIN = 120

export interface RunSinRespuesta {
  flow_id: string
  contact_id: string | null
  conversation_id: string | null
  current_node_key: string | null
  last_advanced_at: string
}

/** True si se programó la derivación a ATC. Nunca lanza. */
export async function derivarExtranjeroSinRespuesta(
  db: SupabaseClient,
  run: RunSinRespuesta,
  now: Date,
): Promise<boolean> {
  const limite = now.getTime() - EXTRANJERO_SIN_RESPUESTA_MIN * 60_000
  if (!run.current_node_key || !run.contact_id || !run.conversation_id) return false
  if (new Date(run.last_advanced_at).getTime() > limite) return false
  try {
    const { data: node } = await db
      .from('flow_nodes')
      .select('node_type, config')
      .eq('flow_id', run.flow_id)
      .eq('node_key', run.current_node_key)
      .maybeSingle()
    if (!isPeruNoticeNode(node as Parameters<typeof isPeruNoticeNode>[0])) return false

    const { data: contact } = await db.from('contacts').select('phone').eq('id', run.contact_id).maybeSingle()
    const phone = (contact as { phone?: string | null } | null)?.phone
    if (!esNumeroExtranjero(phone) || !numeroSeDerivara(phone)) return false

    const { data } = await db
      .from('conversations')
      .select('status, assigned_agent_id, derivado_auto_at, derivacion_pendiente_at')
      .eq('id', run.conversation_id)
      .maybeSingle()
    const conv = data as {
      status: string
      assigned_agent_id: string | null
      derivado_auto_at: string | null
      derivacion_pendiente_at: string | null
    } | null
    // Ya derivado, en cola, cerrado o con asesor: nada que hacer.
    if (!conv || conv.status === 'closed' || conv.derivado_auto_at || conv.derivacion_pendiente_at) return false
    if (await asesorReal(db, conv.assigned_agent_id)) return false

    // Escribió algo hace menos de 2 h (sin aclarar dónde está): aún no.
    const { data: ultimo, error } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', run.conversation_id)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !ultimo) return false
    if (new Date((ultimo as { created_at: string }).created_at).getTime() > limite) return false

    console.log(LOG, 'sin respuesta: se envía a ATC', { conversationId: run.conversation_id })
    programarDerivacionExtranjeroFueraDePeru(db, run.conversation_id)
    return true
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId: run.conversation_id })
    return false
  }
}
