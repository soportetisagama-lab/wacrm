import type { SupabaseClient } from '@supabase/supabase-js'

import { loadBusinessInfo } from '@/lib/ai/business-info'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { buildSystemPrompt, NOT_LEAD_REPLIED_SUMMARY } from '@/lib/ai/defaults'
import { generateReply } from '@/lib/ai/generate'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { loadLearnedRules } from '@/lib/ai/learning/rules'
import { recentUserMessages } from '@/lib/ai/query'
import { logAiUsage } from '@/lib/ai/usage'
import { hasRecentHumanReply } from '@/lib/conversations/human-activity'
import { esNumeroExtranjero } from '@/lib/derivacion-auto'
import { engineSendInteractiveButtons, engineSendText } from '@/lib/flows/meta-send'
import { loadOutboundTransferContext } from '@/lib/line-transfer-outbound'
import { decrypt } from '@/lib/whatsapp/encryption'
import { sendTemplateToPhone } from '@/lib/whatsapp/send-template-to-phone'
import type { MessageTemplate } from '@/types'

import {
  botonDePlantilla,
  decidirEnvio,
  INICIO_MS,
  leerEstado,
  minutoNavidad,
  navidadEnCurso,
  PASO_LLAMADA,
  PASO_PROYECTO,
  pendientes,
  pideBaja,
  PLANTILLAS,
  respuestaBoton,
  ultimaPlantilla,
  type EnvioPendiente,
  type EstadoNavidad,
  type FilaMensaje,
} from './estado'
import { contextoNavidad, leerRespuestaIa } from './ia'
import { DESPEDIDA_PROVINCIA, SITIO } from './linea'
import {
  MENSAJE_31,
  PASOS_NAVIDAD,
  RESPUESTA_OTRO_MENSAJE,
  RESPUESTAS_31,
  RESPUESTAS_LIBRES,
  TEXTO_RECORDATORIO,
} from './secuencia'
import { detectarUbicacion } from './ubicacion'

// ============================================================
// Envío real de los mensajes de Año Nuevo (31 de diciembre de 2026 al 4 de enero de 2027).
// Se apaga con ANIO_NUEVO_ENVIO=0. Solo WhatsApp y solo clientes que
// escribieron desde el 31. Las reglas están en estado.ts.
//
// - runNavidadSiToca: cron, envía el mensaje del día, el recordatorio o la
//   plantilla.
// - responderBotonNavidad y responderNavidad: webhook, contestan al cliente.
// ============================================================

const LOG = '[navidad]'
/** Chat o contacto de "Probar bot". */
const esFilaPrueba = (fila: { es_prueba?: unknown }) => fila.es_prueba === true
const INICIO_ISO = new Date(INICIO_MS).toISOString()
/** Si un asesor escribió hace menos de esto, el bot no interviene. */
const HORAS_ASESOR = 3
const CADA_MS = 5 * 60_000
const MAX_POR_PASADA = 80
const MAX_INTENTOS = 2
/** Freno por chat y día, por si algo escribe sin parar. */
const MAX_RESPUESTAS_DIA = 40
const PAGINA = 1000
const LOTE = 40
const IDIOMA = 'es_PE'

interface Chat {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
}

interface FilaConversacion {
  id: string
  account_id: string
  user_id: string
  contact_id: string
  status: string | null
  ai_handoff_summary?: string | null
  derivacion_clasificacion?: { tipo?: unknown } | null
  es_prueba?: boolean | null
}

const CAMPOS =
  'conversation_id, sender_type, content_type, content_text, transcript, template_name, interactive_reply_id, ai_generated, is_sticker, created_at'
type Fila = FilaMensaje & { conversation_id: string; transcript?: string | null; is_sticker?: boolean | null }

async function leerMensajes(db: SupabaseClient, ids: string[]): Promise<Map<string, Fila[]>> {
  const porChat = new Map<string, Fila[]>()
  for (let desde = 0; ; desde += PAGINA) {
    const { data, error } = await db
      .from('messages')
      .select(CAMPOS)
      .in('conversation_id', ids)
      .gte('created_at', INICIO_ISO)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(desde, desde + PAGINA - 1)
    if (error) throw new Error(`no se pudieron leer los mensajes: ${error.message}`)
    for (const m of (data ?? []) as Fila[]) {
      const filas = porChat.get(m.conversation_id)
      if (filas) filas.push(m)
      else porChat.set(m.conversation_id, [m])
    }
    if ((data?.length ?? 0) < PAGINA) return porChat
  }
}

const enviarBotones = (chat: Chat, paso: number, texto?: string) => {
  const { mensaje } = PASOS_NAVIDAD[paso]
  return engineSendInteractiveButtons({ ...chat, bodyText: texto ?? mensaje.body, buttons: mensaje.buttons })
}

const enviarTexto = (chat: Chat, text: string, aiGenerated = false) =>
  engineSendText({ ...chat, text, aiGenerated })

/** El mensaje ya salió y solo falló guardarlo: no se debe repetir. */
const yaSalio = (err: unknown) => err instanceof Error && err.message.startsWith('sent to Meta')

async function enviarPaso(chat: Chat, paso: number): Promise<void> {
  const { imagen, mensaje } = PASOS_NAVIDAD[paso]
  if (imagen) {
    try {
      await engineSendInteractiveButtons({
        ...chat,
        bodyText: mensaje.body,
        buttons: mensaje.buttons,
        headerImageUrl: `${SITIO}${imagen}`,
      })
      return
    } catch (err) {
      if (yaSalio(err)) throw err
      console.error(LOG, 'la imagen falló, va sin imagen:', err instanceof Error ? err.message : err)
    }
  }
  await enviarBotones(chat, paso)
}

// ------------------------------------------------------------
// Webhook
// ------------------------------------------------------------

/**
 * Pregunta del horario de llamada, apenas responde la del proyecto.
 * `estado` es el de antes de contestarle.
 */
async function seguirConLlamada(chat: Chat, estado: EstadoNavidad): Promise<void> {
  if (estado.provincia || estado.enviados.has(PASO_LLAMADA) || !estado.enviados.has(PASO_PROYECTO)) return
  await enviarBotones(chat, PASO_LLAMADA)
}

/**
 * Botón de Año Nuevo (del chat o de una plantilla) o "NO" a una plantilla.
 * True si ya se le contestó: nada más debe responder ese mensaje.
 */
export async function responderBotonNavidad(
  db: SupabaseClient,
  chat: Chat,
  toque: { botonId: string | null; plantilla: string | null; texto: string },
  ahora: Date = new Date(),
): Promise<boolean> {
  if (!navidadEnCurso(ahora)) return false
  if (toque.botonId && !respuestaBoton(toque.botonId)) return false
  try {
    const filas = (await leerMensajes(db, [chat.conversationId])).get(chat.conversationId) ?? []
    // También si escribió el título del botón en lugar de tocarlo.
    const plantilla = ultimaPlantilla(filas)
    const id = toque.botonId ?? botonDePlantilla(toque.plantilla ?? plantilla, toque.texto)
    const respuesta = id ? respuestaBoton(id) : null
    if (!respuesta) {
      if (toque.botonId || !plantilla || !pideBaja(toque.texto)) return false
      const { error } = await db
        .from('contacts')
        .update({ ai_nudge_opt_out: true, ai_nudge_opt_out_at: ahora.toISOString() })
        .eq('id', chat.contactId)
        .eq('account_id', chat.accountId)
      if (error) console.error(LOG, 'no se guardó la baja:', error.message)
      await enviarTexto(chat, '🎆 Listo, no te enviaremos más promociones. ¡Feliz 2027! 🎉')
      return true
    }
    const estado = leerEstado(filas)
    // El toque ya está guardado: en Castor, "Provincia" deja el estado en provincia.
    if (estado.provincia && DESPEDIDA_PROVINCIA !== null) {
      await enviarTexto(chat, DESPEDIDA_PROVINCIA)
      return true
    }
    await enviarTexto(chat, respuesta.texto)
    if (respuesta.paso === PASO_PROYECTO) await seguirConLlamada(chat, estado)
  } catch (err) {
    console.error(LOG, 'botón:', err instanceof Error ? err.message : err, { conversationId: chat.conversationId })
    // Si no era un botón, lo contesta la IA.
    return Boolean(toque.botonId)
  }
  return true
}

/**
 * True si estos días contesta Año Nuevo en este chat, en lugar del menú, las
 * automatizaciones y la IA de siempre. Siguen como siempre: Instagram y
 * Messenger, números extranjeros o sin número, spam, chats transferidos a
 * otra línea y los que un asesor está atendiendo. Nunca lanza.
 */
export async function navidadAtiende(
  db: SupabaseClient,
  conversationId: string,
  contactId: string,
  ahora: Date = new Date(),
): Promise<boolean> {
  if (!navidadEnCurso(ahora)) return false
  try {
    const [{ data: conv }, { data: contacto }] = await Promise.all([
      db.from('conversations').select('*').eq('id', conversationId).maybeSingle(),
      db.from('contacts').select('*').eq('id', contactId).maybeSingle(),
    ])
    if (!conv || !contacto?.phone || (conv.channel ?? 'whatsapp') !== 'whatsapp') return false
    if (esFilaPrueba(conv) || esFilaPrueba(contacto) || esNumeroExtranjero(contacto.phone)) return false
    if (typeof conv.ai_handoff_summary === 'string' && conv.ai_handoff_summary.startsWith('🚫')) return false
    if (await hasRecentHumanReply(db, conversationId, HORAS_ASESOR)) return false
    return (await loadOutboundTransferContext(db, conversationId, contactId)) === null
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId })
    return false
  }
}

function tipoDe(m: Fila): keyof typeof RESPUESTAS_LIBRES | null {
  if (m.is_sticker) return 'sticker'
  if (m.content_type === 'image') return 'imagen'
  if (m.content_type === 'audio') return 'audio'
  return m.content_type === 'text' || m.content_type === 'interactive' ? 'texto' : null
}

async function respuestaIa(
  db: SupabaseClient,
  chat: Chat,
  estado: EstadoNavidad,
  ahora: Date,
  /** Lo pendiente, por si el bot ya escribió algo después. */
  pendiente: string,
  esImagen: boolean,
) {
  try {
    const config = await loadAiConfig(db, chat.accountId)
    // El bot solo usa OpenAI.
    if (!config?.autoReplyEnabled || config.provider !== 'openai') return null
    if (esImagen && !config.visionEnabled) return null
    const messages = await buildConversationContext(db, chat.conversationId, undefined, {
      includeImages: config.visionEnabled,
    })
    if (messages.at(-1)?.role !== 'user') {
      if (!pendiente) return null
      messages.push({ role: 'user', content: pendiente })
    }
    const [knowledge, learnedRules, businessInfo] = await Promise.all([
      retrieveKnowledge(db, chat.accountId, config, recentUserMessages(messages, 3)),
      loadLearnedRules(db, chat.accountId),
      loadBusinessInfo(db, chat.accountId),
    ])
    const { text, usage } = await generateReply({
      config,
      // 'draft': sin el traspaso automático a un asesor, que no aplica estos días.
      systemPrompt: buildSystemPrompt({
        mode: 'draft',
        userPrompt: [
          config.systemPrompt,
          contextoNavidad(estado.ultimoEnvio?.paso ?? null, estado.ubicacion, estado.provincia),
        ]
          .filter(Boolean)
          .join('\n\n'),
        knowledge,
        learnedRules,
        businessInfo,
        now: ahora,
      }),
      messages,
    })
    void logAiUsage(db, {
      accountId: chat.accountId,
      conversationId: chat.conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })
    return leerRespuestaIa(text, estado.provincia)
  } catch (err) {
    console.error(LOG, 'la IA no respondió:', err instanceof Error ? err.message : err)
    return null
  }
}

/** Contesta lo último que mandó el cliente: con la IA o, si falla, con el texto fijo. */
export async function responderNavidad(
  db: SupabaseClient,
  chat: Chat,
  opciones: { desde?: number; huerfano?: boolean } = {},
  ahora: Date = new Date(),
): Promise<void> {
  try {
    const filas = (await leerMensajes(db, [chat.conversationId])).get(chat.conversationId) ?? []
    const hoy = Math.floor(minutoNavidad(ahora) / 1440)
    const delBotHoy = filas.filter(
      (m) => m.sender_type === 'bot' && Math.floor(minutoNavidad(new Date(m.created_at)) / 1440) === hoy,
    )
    if (delBotHoy.length >= MAX_RESPUESTAS_DIA) return

    const estado = leerEstado(filas)
    const nuevos = pendientes(filas, opciones)
    if (nuevos.length === 0) return
    const texto = nuevos
      .map((m) => m.content_text ?? m.transcript ?? '')
      .filter(Boolean)
      .join('\n')
    const tipo = tipoDe(nuevos[nuevos.length - 1])
    // Un archivo o un sticker solo no le dicen nada a la IA.
    // Un audio sin transcripción tampoco.
    const legible = nuevos.some((m) => tipoDe(m) === 'texto' || tipoDe(m) === 'imagen' || (tipoDe(m) === 'audio' && Boolean(m.transcript)))
    const ia = legible ? await respuestaIa(db, chat, estado, ahora, texto, nuevos.every((m) => tipoDe(m) === 'imagen')) : null

    if (ia) {
      if (estado.provincia && ia.ubicacion && !ia.provincia) {
        await enviarTexto(chat, RESPUESTAS_31.an31_lima)
        return
      }
      const pregunta = estado.ultimoEnvio === null && !estado.ubicacion && !ia.ubicacion
      if (pregunta) {
        await engineSendInteractiveButtons({ ...chat, bodyText: ia.texto, buttons: MENSAJE_31.buttons })
      } else {
        await enviarTexto(chat, ia.texto, !ia.provincia)
      }
      if (!ia.provincia) await seguirSiEsProyecto(chat, estado)
      return
    }

    const lugar = detectarUbicacion(texto)
    if (DESPEDIDA_PROVINCIA !== null && (lugar === 'provincia' || (estado.provincia && lugar !== 'lima'))) {
      await enviarTexto(chat, DESPEDIDA_PROVINCIA)
      return
    }
    if (lugar && (estado.ultimoEnvio === null || estado.provincia)) {
      await enviarTexto(chat, RESPUESTAS_31[lugar === 'lima' ? 'an31_lima' : 'an31_provincia'])
    } else if (estado.ultimoEnvio === null && !estado.ubicacion) {
      await engineSendInteractiveButtons({ ...chat, bodyText: MENSAJE_31.body, buttons: MENSAJE_31.buttons })
    } else {
      const fijas = new Set<string | null>(Object.values(RESPUESTAS_LIBRES))
      const repetida = delBotHoy.some((m) => fijas.has(m.content_text))
      await enviarTexto(chat, tipo && !repetida ? RESPUESTAS_LIBRES[tipo] : RESPUESTA_OTRO_MENSAJE)
    }
    await seguirSiEsProyecto(chat, estado)
  } catch (err) {
    console.error(LOG, 'respuesta:', err instanceof Error ? err.message : err, {
      conversationId: chat.conversationId,
    })
  }
}

const seguirSiEsProyecto = async (chat: Chat, estado: EstadoNavidad) => {
  if (estado.ultimoEnvio?.paso === PASO_PROYECTO) await seguirConLlamada(chat, estado)
}

// ------------------------------------------------------------
// Cron
// ------------------------------------------------------------

type Credenciales = { phoneNumberId: string; accessToken: string; plantillas: MessageTemplate[] }

async function cargarCredenciales(db: SupabaseClient, accountId: string): Promise<Credenciales | null> {
  const [{ data: config }, { data: plantillas }] = await Promise.all([
    db.from('whatsapp_config').select('phone_number_id, access_token').eq('account_id', accountId).maybeSingle(),
    db
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('language', IDIOMA)
      .in('name', Object.values(PLANTILLAS)),
  ])
  if (!config?.phone_number_id || !config.access_token) return null
  return {
    phoneNumberId: config.phone_number_id as string,
    accessToken: decrypt(config.access_token as string),
    plantillas: (plantillas ?? []) as MessageTemplate[],
  }
}

/** False si la plantilla todavía no está aprobada (se reintenta más tarde). */
async function enviarPlantilla(
  db: SupabaseClient,
  chat: Chat,
  paso: number,
  contacto: { phone: string },
  cred: Credenciales | null,
): Promise<boolean> {
  const plantilla = cred?.plantillas.find((t) => t.name === PLANTILLAS[paso])
  if (!cred || plantilla?.status !== 'APPROVED') return false
  const r = await sendTemplateToPhone({
    phoneNumberId: cred.phoneNumberId,
    accessToken: cred.accessToken,
    phone: contacto.phone,
    templateName: plantilla.name,
    language: IDIOMA,
    template: plantilla,
    contacto,
  })
  if (r.status !== 'sent') throw new Error(`plantilla: ${r.error}`)
  const { error } = await db.from('messages').insert({
    conversation_id: chat.conversationId,
    sender_type: 'bot',
    content_type: 'template',
    content_text: plantilla.body_text ?? null,
    template_name: plantilla.name,
    message_id: r.messageId,
    status: 'sent',
  })
  if (error) throw new Error(`sent to Meta but DB insert failed: ${error.message}`)
  return true
}

const g = globalThis as {
  __wacrmNavidad?: { corriendo: boolean; ultima: number; intentos: Map<string, number> }
}

/** Entrada del cron de flujos. Se apaga con ANIO_NUEVO_ENVIO=0; cada 5 min. Nunca lanza. */
export async function runNavidadSiToca(db: SupabaseClient, ahora: Date = new Date()): Promise<void> {
  if (!navidadEnCurso(ahora)) return
  const s = (g.__wacrmNavidad ??= { corriendo: false, ultima: 0, intentos: new Map() })
  if (s.corriendo || ahora.getTime() - s.ultima < CADA_MS) return
  s.corriendo = true
  s.ultima = ahora.getTime()
  try {
    const r = await enviarPendientes(db, ahora, s.intentos)
    if (r.enviados + r.fallidos > 0) console.log(LOG, r)
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err)
  } finally {
    s.corriendo = false
  }
}

export async function enviarPendientes(
  db: SupabaseClient,
  ahora: Date,
  intentos: Map<string, number>,
): Promise<{ revisados: number; enviados: number; fallidos: number }> {
  const res = { revisados: 0, enviados: 0, fallidos: 0 }
  const minuto = minutoNavidad(ahora)
  const chats: FilaConversacion[] = []
  for (let desde = 0; ; desde += PAGINA) {
    const { data, error } = await db
      .from('conversations')
      .select('*')
      .eq('channel', 'whatsapp')
      .gte('last_message_at', INICIO_ISO)
      .order('id', { ascending: true })
      .range(desde, desde + PAGINA - 1)
    if (error) throw new Error(`no se pudieron leer los chats: ${error.message}`)
    chats.push(...((data ?? []) as FilaConversacion[]))
    if ((data?.length ?? 0) < PAGINA) break
  }
  const aptos = chats.filter(
    (c) =>
      c.status !== 'closed' &&
      !esFilaPrueba(c) &&
      c.derivacion_clasificacion?.tipo !== 'atc' &&
      c.ai_handoff_summary !== NOT_LEAD_REPLIED_SUMMARY,
  )
  const credenciales = new Map<string, Credenciales | null>()

  for (let i = 0; i < aptos.length; i += LOTE) {
    const lote = aptos.slice(i, i + LOTE)
    const mensajes = await leerMensajes(db, lote.map((c) => c.id))
    for (const c of lote) {
      res.revisados++
      const envio = decidirEnvio(leerEstado(mensajes.get(c.id) ?? []), minuto)
      if (!envio) continue
      const clave = `${c.id}:${envio.tipo}:${envio.paso}`
      if ((intentos.get(clave) ?? 0) >= MAX_INTENTOS) continue
      if (!(await navidadAtiende(db, c.id, c.contact_id, ahora))) continue
      try {
        if (await enviarUno(db, c, envio, ahora, credenciales)) {
          intentos.set(clave, MAX_INTENTOS)
          res.enviados++
        }
      } catch (err) {
        intentos.set(clave, yaSalio(err) ? MAX_INTENTOS : (intentos.get(clave) ?? 0) + 1)
        res.fallidos++
        console.error(LOG, err instanceof Error ? err.message : err, { conversationId: c.id, ...envio })
      }
      if (res.enviados + res.fallidos >= MAX_POR_PASADA) return res
    }
  }
  return res
}

async function enviarUno(
  db: SupabaseClient,
  c: FilaConversacion,
  previsto: EnvioPendiente,
  ahora: Date,
  credenciales: Map<string, Credenciales | null>,
): Promise<boolean> {
  const { data: contacto } = await db.from('contacts').select('*').eq('id', c.contact_id).maybeSingle()
  if (!contacto?.phone || contacto.ai_nudge_opt_out) return false
  // La pasada puede tardar: se vuelve a mirar el chat justo antes de enviar.
  const filas = (await leerMensajes(db, [c.id])).get(c.id) ?? []
  const envio = decidirEnvio(leerEstado(filas), minutoNavidad(ahora))
  if (envio?.tipo !== previsto.tipo || envio.paso !== previsto.paso) return false

  const chat: Chat = {
    accountId: c.account_id,
    userId: c.user_id,
    conversationId: c.id,
    contactId: c.contact_id,
  }
  if (envio.tipo === 'plantilla') {
    if (!credenciales.has(c.account_id)) credenciales.set(c.account_id, await cargarCredenciales(db, c.account_id))
    return enviarPlantilla(db, chat, envio.paso, contacto, credenciales.get(c.account_id) ?? null)
  }
  if (envio.tipo === 'recordatorio') await enviarBotones(chat, envio.paso, TEXTO_RECORDATORIO)
  else await enviarPaso(chat, envio.paso)
  return true
}
