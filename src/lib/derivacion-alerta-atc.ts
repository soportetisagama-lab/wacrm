import type { SupabaseClient } from '@supabase/supabase-js'

import { asesorReal } from '@/lib/conversations/perfil-sin-numero'
import { canAssignAgentToConversation } from '@/lib/conversations/assignee-guard'
import {
  celularNueveDigitos,
  conservarNotasDerivacion,
  supabaseDerivacionStore,
  type DerivacionStore,
} from '@/lib/derivacion-auto'

// ============================================================
// Alertas de derivación (XLR8, alertas_derivacion.php).
//
// Cuando el asesor de un cliente de 30 días o más está apagado en la
// derivación automática, derivar_auto.php no crea el lead y deja una
// alerta; el chat queda sin asignar aquí. Cuando la ATC decide en XLR8
// (su mismo asesor u otro), el PHP crea el lead y llama a
// POST /api/xlr8/derivacion-atc para que el chat se asigne en XLR9 al
// asesor elegido (por su `profiles.xlr8_user_id`).
//
// Los demás chats abiertos del mismo celular (WhatsApp, Facebook,
// Instagram) que siguen sin asesor, en "@" o en cola pasan al mismo
// asesor y salen de la cola, sin crear leads. Como los asesores no ven
// Facebook ni Instagram, su chat de WhatsApp recibe una nota.
// ============================================================

const LOG = '[derivacion-alerta-atc]'

export interface AlertaAtcInput {
  /** conversation_id guardado en la alerta (puede venir vacío). */
  conversationId: string
  /** Celular del cliente: respaldo si no hay conversation_id. */
  celular: string
  /** ID XLR8 del asesor elegido por la ATC. */
  asesorId: number
  asesorNombre: string
  /** Asesor anterior (el del cliente); vacío si es el mismo. */
  antesDe: string
  /** true si la ATC lo derivó a su mismo asesor. */
  mismoAsesor: boolean
}

export type AlertaAtcResultado =
  | { ok: true; conversationId: string }
  | { ok: false; motivo: 'datos_invalidos' | 'sin_conversacion' | 'sin_usuario' | 'no_asignada' }

export interface AlertaAtcStore
  extends Pick<DerivacionStore, 'loadConversation' | 'findAgentByXlr8' | 'assign' | 'appendNote'> {
  /** Conversación de WhatsApp más reciente del contacto con ese celular (9 dígitos), o null. */
  findConversationByCelular(nueveDigitos: string): Promise<string | null>
  /** Chats abiertos de la cuenta con ese celular, de cualquier canal (sin los de prueba). */
  listChatsDelCelular(accountId: string, nueveDigitos: string): Promise<ChatDelCliente[]>
  /**
   * Pasa el chat al asesor, lo saca de la cola y lo marca como derivado.
   * False si el chat cambió desde que se leyó.
   */
  tomarChat(chat: ChatDelCliente, userId: string): Promise<boolean>
}

/** Chat abierto del mismo cliente. */
export interface ChatDelCliente {
  id: string
  channel: string
  /** Asesor asignado tal cual está guardado (puede ser "@"). */
  asignado: string | null
  /** True si no tiene asesor o lo tiene el perfil "@". */
  sinAsesor: boolean
  /** Asesor que tenía al entrar a la cola; undefined si no está en cola. */
  agenteEnCola: string | null | undefined
  derivado: boolean
  /** Marca de derivacion_clasificacion: reclamo de la ATC o espera cupo de su asesor. */
  reservado: boolean
  resumen: string
}

/** Pura: valida el cuerpo que manda el PHP. */
export function leerAlertaAtc(body: unknown): AlertaAtcInput | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')
  const asesorId = Number(b.asesor_id)
  if (!Number.isInteger(asesorId) || asesorId <= 0) return null
  const conversationId = texto(b.conversation_id)
  const celular = texto(b.celular)
  if (!conversationId && !celularNueveDigitos(celular)) return null
  return {
    conversationId,
    celular,
    asesorId,
    asesorNombre: texto(b.asesor_nombre),
    antesDe: texto(b.antes_de),
    mismoAsesor: b.mismo_asesor === true,
  }
}

/** Pura: nota interna que queda en el chat. */
export function notaDerivadoPorAtc(input: AlertaAtcInput): string {
  const nombre = input.asesorNombre || `asesor ${input.asesorId}`
  if (input.mismoAsesor) return `Derivado por ATC a su mismo asesor ${nombre} (XLR8)`
  return `Derivado por ATC a ${nombre} (XLR8)${input.antesDe ? `, antes cliente de ${input.antesDe}` : ''}`
}

/**
 * Pura: ¿el chat puede pasar al asesor que eligió la ATC? Solo si nadie lo
 * atiende: sin asesor, en "@" o en cola con el mismo asignado que tenía al
 * encolar (si cambió, alguien ya lo tomó). Nunca un reclamo ni un cliente
 * que espera cupo de su asesor.
 */
export function chatDisponible(chat: ChatDelCliente): boolean {
  if (chat.reservado) return false
  if (chat.sinAsesor) return true
  return !chat.derivado && chat.agenteEnCola !== undefined && chat.agenteEnCola === chat.asignado
}

const NOMBRE_RED: Readonly<Record<string, string>> = { messenger: 'Facebook', instagram: 'Instagram' }

/** Pura: lo que pidió el cliente, sin las notas de derivación ni su celular. */
export function pedidoDelResumen(resumen: string): string {
  const notas = new Set(conservarNotasDerivacion(resumen, '').split('\n'))
  const texto = resumen
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !notas.has(l) && !/^(Derivado|En espera|En cola|Se derivar|No se pudo derivar|El cliente confirmó que su pedido es para Perú)/.test(l))
    .map((l) => l.replace(/^📋\s*/u, ''))
    .filter((l) => !/^(📱|Celular|Tel[eé]fono|Pendiente)/iu.test(l))
    .join('; ')
  return texto.length > 200 ? `${texto.slice(0, 199).trimEnd()}…` : texto
}

/** Pura: nota para el chat de WhatsApp del asesor, o null si el canal no es Facebook/Instagram. */
export function notaOtroCanal(chat: Pick<ChatDelCliente, 'channel' | 'resumen'>): string | null {
  const red = NOMBRE_RED[chat.channel]
  if (!red) return null
  const pedido = pedidoDelResumen(chat.resumen)
  return `El cliente también escribió por ${red}${pedido ? ` (${pedido})` : ''}. Respóndele por aquí.`
}

/**
 * Pasa al asesor los otros chats del cliente que nadie atiende y avisa en
 * su WhatsApp. Nunca lanza: el chat de la alerta ya quedó asignado.
 */
async function asignarOtrosChats(
  store: AlertaAtcStore,
  input: AlertaAtcInput,
  principal: string,
  accountId: string,
  userId: string,
): Promise<void> {
  try {
    const nueve = celularNueveDigitos(input.celular)
    if (!nueve) return
    const chats = await store.listChatsDelCelular(accountId, nueve)
    const delAsesor: ChatDelCliente[] = []
    const nuevos: ChatDelCliente[] = []
    for (const chat of chats) {
      if (chat.id === principal) {
        delAsesor.push(chat)
        nuevos.push(chat)
      } else if (chat.asignado === userId) {
        delAsesor.push(chat)
      } else if (chatDisponible(chat) && (await store.tomarChat(chat, userId))) {
        await store.appendNote(chat.id, `${notaDerivadoPorAtc(input)}: mismo celular que su otro chat`)
        delAsesor.push(chat)
        nuevos.push(chat)
      }
    }
    const whatsapp = delAsesor.find((c) => c.channel === 'whatsapp')
    if (!whatsapp) return
    for (const chat of nuevos) {
      const nota = notaOtroCanal(chat)
      if (nota) await store.appendNote(whatsapp.id, nota)
    }
  } catch (err) {
    console.error(LOG, 'otros chats del cliente:', err instanceof Error ? err.message : err, {
      conversationId: principal,
    })
  }
}

/** Asigna en XLR9 el chat de la alerta al asesor que eligió la ATC. */
export async function asignarDesdeAlertaAtc(
  store: AlertaAtcStore,
  input: AlertaAtcInput,
): Promise<AlertaAtcResultado> {
  let conversationId: string | null = null
  if (input.conversationId) {
    const conv = await store.loadConversation(input.conversationId).catch(() => null)
    if (conv) conversationId = input.conversationId
  }
  if (!conversationId) {
    const nueve = celularNueveDigitos(input.celular)
    if (nueve) conversationId = await store.findConversationByCelular(nueve)
  }
  if (!conversationId) return { ok: false, motivo: 'sin_conversacion' }

  const conv = await store.loadConversation(conversationId)
  if (!conv) return { ok: false, motivo: 'sin_conversacion' }

  const userId = await store.findAgentByXlr8(conv.account_id, input.asesorId)
  if (!userId) {
    console.error(LOG, `sin usuario del CRM con ID XLR8 ${input.asesorId}`, { conversationId })
    await store.appendNote(conversationId, `${notaDerivadoPorAtc(input)}. Sin usuario del CRM con ese ID XLR8: queda sin asignar.`)
    return { ok: false, motivo: 'sin_usuario' }
  }
  if (conv.assigned_agent_id !== userId && !(await store.assign(conversationId, userId))) {
    return { ok: false, motivo: 'no_asignada' }
  }
  await store.appendNote(conversationId, notaDerivadoPorAtc(input))
  await asignarOtrosChats(store, input, conversationId, conv.account_id, userId)
  return { ok: true, conversationId }
}

/** Store real sobre Supabase (cliente service role). */
export function supabaseAlertaAtcStore(db: SupabaseClient): AlertaAtcStore {
  const base = supabaseDerivacionStore(db)
  // No todas las líneas tienen el modo prueba.
  const { esPrueba } = base as { esPrueba?: (id: string) => Promise<boolean> }
  return {
    loadConversation: base.loadConversation,
    findAgentByXlr8: base.findAgentByXlr8,
    assign: base.assign,
    appendNote: base.appendNote,
    async findConversationByCelular(nueveDigitos) {
      const { data: contactos, error } = await db
        .from('contacts')
        .select('id, phone')
        .like('phone', `%${nueveDigitos}`)
      if (error || !contactos) return null
      const ids = (contactos as { id: string; phone: string | null }[])
        .filter((c) => celularNueveDigitos(c.phone) === nueveDigitos)
        .map((c) => c.id)
      if (ids.length === 0) return null
      const { data } = await db
        .from('conversations')
        .select('id')
        .in('contact_id', ids)
        .or('channel.eq.whatsapp,channel.is.null')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      return (data as { id?: string } | null)?.id ?? null
    },
    async listChatsDelCelular(accountId, nueveDigitos) {
      const { data: contactos, error } = await db
        .from('contacts')
        .select('id, phone, contact_phone')
        .eq('account_id', accountId)
        .or(`phone.like.*${nueveDigitos},contact_phone.like.*${nueveDigitos}`)
      if (error) throw new Error(`contactos: ${error.message}`)
      const ids = ((contactos ?? []) as { id: string; phone: string | null; contact_phone: string | null }[])
        .filter((c) => [c.phone, c.contact_phone].some((t) => celularNueveDigitos(t) === nueveDigitos))
        .map((c) => c.id)
      if (ids.length === 0) return []
      const { data, error: errorChats } = await db
        .from('conversations')
        .select(
          'id, channel, assigned_agent_id, derivado_auto_at, derivacion_pendiente_at, derivacion_pendiente_agente, derivacion_clasificacion, ai_handoff_summary',
        )
        .eq('account_id', accountId)
        .in('contact_id', ids)
        .in('status', ['pending', 'open'])
        .order('updated_at', { ascending: false })
      if (errorChats) throw new Error(`chats: ${errorChats.message}`)
      const chats: ChatDelCliente[] = []
      for (const f of (data ?? []) as FilaChat[]) {
        if (await esPrueba?.(f.id)) continue
        chats.push({
          id: f.id,
          channel: f.channel ?? 'whatsapp',
          asignado: f.assigned_agent_id,
          sinAsesor: (await asesorReal(db, f.assigned_agent_id)) === null,
          agenteEnCola: f.derivacion_pendiente_at ? f.derivacion_pendiente_agente : undefined,
          derivado: f.derivado_auto_at !== null,
          reservado:
            f.derivacion_clasificacion?.motivo === 'reclamo' || f.derivacion_clasificacion?.espera_asesor === true,
          resumen: f.ai_handoff_summary ?? '',
        })
      }
      return chats
    },
    async tomarChat(chat, userId) {
      if (!(await canAssignAgentToConversation(db, userId, chat.id))) return false
      const ahora = new Date().toISOString()
      let update = db
        .from('conversations')
        .update({
          assigned_agent_id: userId,
          derivacion_pendiente_at: null,
          updated_at: ahora,
          ...(chat.derivado ? {} : { derivado_auto_at: ahora }),
        })
        .eq('id', chat.id)
        .in('status', ['pending', 'open'])
      // Solo si sigue como se leyó: la cola u otra persona pudo tomarlo.
      update = chat.asignado ? update.eq('assigned_agent_id', chat.asignado) : update.is('assigned_agent_id', null)
      if (!chat.derivado) update = update.is('derivado_auto_at', null)
      const { data, error } = await update.select('id')
      if (error) {
        console.error(LOG, 'no se pudo pasar el otro chat:', error.message, { conversationId: chat.id })
        return false
      }
      return (data ?? []).length > 0
    },
  }
}

interface FilaChat {
  id: string
  channel: string | null
  assigned_agent_id: string | null
  derivado_auto_at: string | null
  derivacion_pendiente_at: string | null
  derivacion_pendiente_agente: string | null
  derivacion_clasificacion: { motivo?: unknown; espera_asesor?: unknown } | null
  ai_handoff_summary: string | null
}
