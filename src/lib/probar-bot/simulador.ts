import type { SupabaseClient } from '@supabase/supabase-js'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { turnoDeReclamo } from '@/lib/ai/reclamo'
import { routeAcknowledgement } from '@/lib/conversations/acknowledgement'
import { routeExtranjeroFueraDePeru } from '@/lib/extranjero-fuera-peru'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import {
  esNumeroExtranjero,
  numeroSeDerivara,
  programarDerivacionAuto,
  programarDerivacionExtranjero,
} from '@/lib/derivacion-auto'
import { registrarNotaPrueba, runEnModoPrueba } from '@/lib/modo-prueba/servidor'
import { ahoraFindeSimulado } from '@/lib/finde-llamada/horario'
import { motivoAtcFinde } from '@/lib/finde-llamada/bot'
import { MOTIVO_ATC_TEXTO, type MotivoAtc } from '@/lib/derivacion-clasificar'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'

// ============================================================
// Simulador "Probar bot" (/probar-bot, solo administradores).
//
// El administrador escribe como si fuera un cliente. Cada mensaje se
// guarda igual que lo guarda el webhook de WhatsApp y luego se procesa
// con el motor real (flujos + IA) DENTRO del modo prueba
// (lib/modo-prueba): las respuestas se guardan en `messages` sin salir
// a Meta, y la derivación, alertas, push, webhooks y Meta CAPI no corren
// (el simulador muestra una nota "[Prueba] Aquí se derivaría…").
//
// Cada administrador tiene su propio contacto de prueba
// (`contacts.es_prueba`, `user_id` = el administrador) con un celular
// peruano reservado (51 900 000 0NN), para que la bienvenida siga la rama
// de Perú igual que con un cliente real.
// ============================================================

/** Celulares reservados para el simulador: 51 900 000 000 … 51 900 000 099. */
export const TELEFONO_PRUEBA_PREFIJO = '519000000'
export const TELEFONOS_PRUEBA = 100

export const NOMBRE_CONTACTO_PRUEBA = 'Prueba del bot'

/** Celular reservado número `n` (0–99). */
export function telefonoPrueba(n: number): string {
  return `${TELEFONO_PRUEBA_PREFIJO}${String(n).padStart(2, '0')}`
}

/** Primer celular reservado que no está en `usados`, o null si no queda ninguno. */
export function elegirTelefonoPrueba(usados: Iterable<string | null | undefined>): string | null {
  const set = new Set([...usados].map((p) => (p ?? '').replace(/\D/g, '')))
  for (let n = 0; n < TELEFONOS_PRUEBA; n++) {
    const tel = telefonoPrueba(n)
    if (!set.has(tel)) return tel
  }
  return null
}

/** Falta ejecutar supabase/migrations/101_probar_bot.sql. */
export class FaltaMigracionPruebaError extends Error {
  constructor() {
    super('Falta ejecutar la migración 101_probar_bot.sql en Supabase.')
    this.name = 'FaltaMigracionPruebaError'
  }
}

function esColumnaFaltante(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false
  return (
    err.code === '42703' ||
    err.code === 'PGRST204' ||
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    /es_prueba|prueba_bot_notas/.test(err.message ?? '')
  )
}

export interface SesionPrueba {
  accountId: string
  /** Administrador que prueba. */
  adminUserId: string
  /** Dueño de la configuración de WhatsApp (mismo autor que usa el webhook). */
  configOwnerUserId: string
  contactId: string
  conversationId: string
  phone: string
}

export type EntradaPrueba =
  | { kind: 'text'; text: string }
  | { kind: 'interactive'; replyId: string; replyTitle: string }

export interface MensajePrueba {
  id: string
  tipo: 'mensaje' | 'nota'
  sender_type: 'customer' | 'agent' | 'bot' | 'sistema'
  content_type: string
  content_text: string | null
  media_url: string | null
  filename: string | null
  interactive_payload: InteractiveMessagePayload | null
  interactive_reply_id: string | null
  ai_generated: boolean
  created_at: string
}

async function cargarConfigOwner(db: SupabaseClient, accountId: string): Promise<string | null> {
  const { data } = await db
    .from('whatsapp_config')
    .select('user_id')
    .eq('account_id', accountId)
    .limit(1)
    .maybeSingle()
  return typeof data?.user_id === 'string' ? data.user_id : null
}

async function buscarContactoPrueba(
  db: SupabaseClient,
  accountId: string,
  adminUserId: string,
): Promise<{ id: string; phone: string } | null> {
  const { data, error } = await db
    .from('contacts')
    .select('id, phone')
    .eq('account_id', accountId)
    .eq('user_id', adminUserId)
    .eq('es_prueba', true)
    .order('created_at', { ascending: true })
    .limit(1)
  if (error) {
    if (esColumnaFaltante(error)) throw new FaltaMigracionPruebaError()
    throw new Error(`contacto de prueba: ${error.message}`)
  }
  const row = data?.[0] as { id: string; phone: string | null } | undefined
  return row ? { id: row.id, phone: row.phone ?? '' } : null
}

async function crearContactoPrueba(
  db: SupabaseClient,
  accountId: string,
  adminUserId: string,
): Promise<{ id: string; phone: string }> {
  for (let intento = 0; intento < 3; intento++) {
    const candidatos = Array.from({ length: TELEFONOS_PRUEBA }, (_, n) => telefonoPrueba(n))
    const { data: usados, error: usadosErr } = await db
      .from('contacts')
      .select('phone')
      .eq('account_id', accountId)
      .in('phone', candidatos)
    if (usadosErr) throw new Error(`contacto de prueba: ${usadosErr.message}`)
    const phone = elegirTelefonoPrueba((usados ?? []).map((r) => (r as { phone: string | null }).phone))
    if (!phone) throw new Error('No quedan números de prueba libres en esta cuenta.')
    const { data, error } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: adminUserId,
        phone,
        name: NOMBRE_CONTACTO_PRUEBA,
        es_prueba: true,
      })
      .select('id, phone')
      .single()
    if (!error && data) return { id: data.id as string, phone }
    if (esColumnaFaltante(error)) throw new FaltaMigracionPruebaError()
    // 23505: otro proceso tomó ese número a la vez; se reintenta con otro.
    if (error?.code !== '23505') throw new Error(`contacto de prueba: ${error?.message}`)
  }
  throw new Error('No se pudo crear el contacto de prueba.')
}

async function buscarConversacion(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<{ id: string } | null> {
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)
  if (error) throw new Error(`conversación de prueba: ${error.message}`)
  return (data?.[0] as { id: string } | undefined) ?? null
}

/**
 * Sesión de prueba del administrador. Con `crear`, crea el contacto y la
 * conversación si faltan; sin `crear`, devuelve null si aún no existe.
 */
export async function obtenerSesionPrueba(
  db: SupabaseClient,
  accountId: string,
  adminUserId: string,
  crear: boolean,
): Promise<SesionPrueba | null> {
  const configOwnerUserId = await cargarConfigOwner(db, accountId)
  if (!configOwnerUserId) throw new Error('WhatsApp no está configurado en esta cuenta.')

  let contacto = await buscarContactoPrueba(db, accountId, adminUserId)
  if (!contacto) {
    if (!crear) return null
    contacto = await crearContactoPrueba(db, accountId, adminUserId)
  }

  let conv = await buscarConversacion(db, accountId, contacto.id)
  if (!conv) {
    if (!crear) return null
    const { data, error } = await db
      .from('conversations')
      .insert({
        account_id: accountId,
        user_id: configOwnerUserId,
        contact_id: contacto.id,
        es_prueba: true,
      })
      .select('id')
      .single()
    if (error || !data) {
      if (esColumnaFaltante(error)) throw new FaltaMigracionPruebaError()
      throw new Error(`conversación de prueba: ${error?.message}`)
    }
    conv = { id: data.id as string }
  }

  return {
    accountId,
    adminUserId,
    configOwnerUserId,
    contactId: contacto.id,
    conversationId: conv.id,
    phone: contacto.phone,
  }
}

/** Mensajes y notas del simulador, en orden de llegada. */
export async function listarMensajesPrueba(
  db: SupabaseClient,
  conversationId: string,
): Promise<MensajePrueba[]> {
  const { data: msgs, error } = await db
    .from('messages')
    .select(
      'id, sender_type, content_type, content_text, media_url, filename, interactive_payload, interactive_reply_id, ai_generated, created_at',
    )
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true })
    .limit(500)
  if (error) throw new Error(`mensajes: ${error.message}`)

  const { data: notas } = await db
    .from('prueba_bot_notas')
    .select('id, texto, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true })
    .limit(200)

  const out: MensajePrueba[] = []
  for (const m of (msgs ?? []) as Record<string, unknown>[]) {
    out.push({
      id: String(m.id),
      tipo: 'mensaje',
      sender_type: (m.sender_type as MensajePrueba['sender_type']) ?? 'bot',
      content_type: String(m.content_type ?? 'text'),
      content_text: (m.content_text as string | null) ?? null,
      media_url: (m.media_url as string | null) ?? null,
      filename: (m.filename as string | null) ?? null,
      interactive_payload: (m.interactive_payload as InteractiveMessagePayload | null) ?? null,
      interactive_reply_id: (m.interactive_reply_id as string | null) ?? null,
      ai_generated: m.ai_generated === true,
      created_at: String(m.created_at),
    })
  }
  for (const n of (notas ?? []) as Record<string, unknown>[]) {
    out.push({
      id: `nota-${String(n.id)}`,
      tipo: 'nota',
      sender_type: 'sistema',
      content_type: 'text',
      content_text: (n.texto as string | null) ?? null,
      media_url: null,
      filename: null,
      interactive_payload: null,
      interactive_reply_id: null,
      ai_generated: false,
      created_at: String(n.created_at),
    })
  }
  out.sort((a, b) => a.created_at.localeCompare(b.created_at))
  return out
}

/**
 * Guarda el mensaje del "cliente" igual que el webhook (mismas columnas)
 * y devuelve lo que necesita el procesamiento. No envía nada.
 */
export async function guardarEntradaPrueba(
  db: SupabaseClient,
  sesion: SesionPrueba,
  entrada: EntradaPrueba,
): Promise<{ metaMessageId: string; isFirstInboundMessage: boolean }> {
  const { count } = await db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', sesion.conversationId)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (count ?? 0) === 0

  const metaMessageId = `prueba-in-${globalThis.crypto.randomUUID()}`
  const texto = entrada.kind === 'text' ? entrada.text : entrada.replyTitle
  const { error } = await db.from('messages').insert({
    conversation_id: sesion.conversationId,
    sender_type: 'customer',
    content_type: entrada.kind === 'text' ? 'text' : 'interactive',
    content_text: texto,
    message_id: metaMessageId,
    status: 'delivered',
    interactive_reply_id: entrada.kind === 'interactive' ? entrada.replyId : null,
  })
  if (error) throw new Error(`mensaje de prueba: ${error.message}`)

  const { data: conv } = await db
    .from('conversations')
    .select('id, status')
    .eq('id', sesion.conversationId)
    .maybeSingle()
  // Sin sumar no leídos: la conversación de prueba no es trabajo de nadie.
  await db
    .from('conversations')
    .update({
      last_message_text: texto,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', sesion.conversationId)
  if (conv) await reopenClosedConversation(db, conv as { id: string; status?: string | null })

  return { metaMessageId, isFirstInboundMessage }
}

/**
 * Nota del simulador con "Simular fin de semana": a dónde iría el chat el
 * lunes a las 8:00. Un caso ATC (trabajo, spam, proveedor…) va a ATC, no
 * a un asesor. Solo texto de prueba: el WhatsApp real no cambia.
 */
export function notaColaFinde(atc: MotivoAtc | null): string {
  return atc
    ? `Fuera de horario: el chat quedaría en cola y el lunes a las 8:00 iría a ATC (${MOTIVO_ATC_TEXTO[atc]}), no a un asesor.`
    : 'Fuera de horario: el chat quedaría en cola y se derivaría a un asesor el lunes a las 8:00.'
}

/**
 * Procesa el mensaje con el motor real, en el mismo orden que el webhook
 * de WhatsApp (extranjero fuera de Perú → despedida por "gracias" →
 * flujos → derivación automática → IA), todo dentro del modo prueba.
 * No se ejecutan las automatizaciones, el aviso a webhooks externos ni
 * la marca de respuesta a difusiones (efectos sin respuesta al cliente).
 */
export async function procesarEntradaPrueba(
  db: SupabaseClient,
  sesion: SesionPrueba,
  entrada: EntradaPrueba,
  meta: { metaMessageId: string; isFirstInboundMessage: boolean },
  opciones: { simularFinde?: boolean } = {},
): Promise<void> {
  // "Simular fin de semana": el flujo de fin de semana (lib/finde-llamada)
  // toma este instante como "ahora" (sábado 15:00 si hoy no es fin de semana).
  const findeSimulado = opciones.simularFinde ? ahoraFindeSimulado(new Date()).toISOString() : null
  await runEnModoPrueba({ conversationId: sesion.conversationId, findeSimulado }, async () => {
    const isInteractive = entrada.kind === 'interactive'
    const texto = entrada.kind === 'text' ? entrada.text : entrada.replyTitle

    if (
      await turnoDeReclamo(
        db,
        {
          accountId: sesion.accountId,
          userId: sesion.configOwnerUserId,
          conversationId: sesion.conversationId,
          contactId: sesion.contactId,
        },
        { texto, esBoton: isInteractive },
      )
    ) {
      return
    }

    const extranjero = await routeExtranjeroFueraDePeru({
      accountId: sesion.accountId,
      userId: sesion.configOwnerUserId,
      conversationId: sesion.conversationId,
      contactId: sesion.contactId,
      phone: sesion.phone,
      text: texto,
      isInteractive,
      db,
    })

    const ack =
      !extranjero && !isInteractive
        ? await routeAcknowledgement({
            db,
            accountId: sesion.accountId,
            userId: sesion.configOwnerUserId,
            conversationId: sesion.conversationId,
            contactId: sesion.contactId,
            text: texto,
            isSticker: false,
          })
        : null

    const flowResult =
      extranjero || ack
        ? { consumed: true as const }
        : await dispatchInboundToFlows({
            accountId: sesion.accountId,
            userId: sesion.configOwnerUserId,
            contactId: sesion.contactId,
            conversationId: sesion.conversationId,
            message:
              entrada.kind === 'interactive'
                ? {
                    kind: 'interactive_reply',
                    reply_id: entrada.replyId,
                    reply_title: entrada.replyTitle,
                    meta_message_id: meta.metaMessageId,
                  }
                : {
                    kind: 'text',
                    text: entrada.text,
                    meta_message_id: meta.metaMessageId,
                    isImageMessage: false,
                  },
            isFirstInboundMessage: meta.isFirstInboundMessage,
          })
    const answerAfterWelcome =
      'answer_with_ai' in flowResult && flowResult.answer_with_ai === true

    // Derivación automática al escribir: en modo prueba solo deja la nota.
    if (findeSimulado) {
      // Fin de semana: fuera del horario de derivación, el chat espera en cola.
      if (numeroSeDerivara(sesion.phone)) {
        const atc = await motivoAtcFinde(db, sesion.accountId, sesion.contactId)
        await registrarNotaPrueba(db, sesion.conversationId, notaColaFinde(atc))
      }
    } else if (!esNumeroExtranjero(sesion.phone) && numeroSeDerivara(sesion.phone)) {
      programarDerivacionAuto(db, sesion.conversationId, { soloSinAsesor: true })
    }
    if (
      extranjero !== 'despedida' &&
      texto.trim() !== '' &&
      esNumeroExtranjero(sesion.phone) &&
      numeroSeDerivara(sesion.phone)
    ) {
      programarDerivacionExtranjero(db, sesion.conversationId)
    }

    if ((!flowResult.consumed || answerAfterWelcome) && texto.trim()) {
      await dispatchInboundToAiReply({
        accountId: sesion.accountId,
        conversationId: sesion.conversationId,
        contactId: sesion.contactId,
        configOwnerUserId: sesion.configOwnerUserId,
        isTextMessage: true,
        isImageMessage: false,
      })
    }

    await notaSiNoHuboRespuesta(db, sesion.conversationId)
  })
}

export const NOTA_SIN_RESPUESTA_PAUSA =
  'El bot no respondió a este mensaje: el chat está en pausa (ya se pasó a un asesor o a ATC) y el bot no contesta hasta que lo reactiven.'
export const NOTA_SIN_RESPUESTA =
  'El bot no respondió a este mensaje: ningún flujo ni la IA generaron una respuesta.'

/**
 * Si tras procesar el último mensaje del cliente no hubo respuesta del bot
 * ni nota nueva, deja una nota que lo explique: el chat de prueba nunca se
 * queda en "El bot está respondiendo…" sin nada. Si la IA todavía tiene
 * una ráfaga en curso (debounce), no dice nada: la respuesta llegará.
 */
async function notaSiNoHuboRespuesta(db: SupabaseClient, conversationId: string): Promise<void> {
  try {
    const { data: ultimo } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const desde = (ultimo as { created_at?: string } | null)?.created_at
    if (!desde) return
    const [{ data: respuestas }, { data: notas }, { data: conv }] = await Promise.all([
      db
        .from('messages')
        .select('id')
        .eq('conversation_id', conversationId)
        .neq('sender_type', 'customer')
        .gt('created_at', desde)
        .limit(1),
      db.from('prueba_bot_notas').select('id').eq('conversation_id', conversationId).gt('created_at', desde).limit(1),
      db
        .from('conversations')
        .select('ai_autoreply_disabled, ai_debounce_until')
        .eq('id', conversationId)
        .maybeSingle(),
    ])
    if ((respuestas ?? []).length > 0 || (notas ?? []).length > 0) return
    const c = conv as { ai_autoreply_disabled?: boolean | null; ai_debounce_until?: string | null } | null
    if (c?.ai_debounce_until && new Date(c.ai_debounce_until).getTime() > Date.now()) return
    await registrarNotaPrueba(
      db,
      conversationId,
      c?.ai_autoreply_disabled ? NOTA_SIN_RESPUESTA_PAUSA : NOTA_SIN_RESPUESTA,
      { repetir: true },
    )
  } catch (err) {
    console.warn('[probar-bot] no se pudo revisar si hubo respuesta:', err)
  }
}

/**
 * Borra todo lo de la prueba del administrador: estado de flujos,
 * conversación (mensajes, notas y demás en cascada), memoria de cliente
 * y el contacto. La próxima vez empieza de cero (vuelve la bienvenida).
 */
export async function reiniciarPrueba(
  db: SupabaseClient,
  accountId: string,
  adminUserId: string,
): Promise<void> {
  const contacto = await buscarContactoPrueba(db, accountId, adminUserId)
  if (!contacto) return
  const borrar = async (tabla: string, col: string, valor: string) => {
    const { error } = await db.from(tabla).delete().eq(col, valor)
    // Tablas opcionales (según migraciones aplicadas): se ignoran si faltan.
    if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
      throw new Error(`${tabla}: ${error.message}`)
    }
  }
  // flow_runs.contact_id es ON DELETE SET NULL: se borran a mano.
  await borrar('flow_runs', 'contact_id', contacto.id)
  await borrar('flow_contact_state', 'contact_id', contacto.id)
  await borrar('contact_ai_memory', 'contact_id', contacto.id)
  await borrar('conversations', 'contact_id', contacto.id)
  await borrar('contacts', 'id', contacto.id)
}
