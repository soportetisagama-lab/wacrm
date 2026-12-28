import type { SupabaseClient } from '@supabase/supabase-js'

import { loadAiConfig } from '@/lib/ai/config'
import { runDebounced } from '@/lib/ai/debounce'
import { UNTRUSTED_CUSTOMER_CONTENT_GUARD } from '@/lib/ai/defaults'
import { generateOpenAiStructured } from '@/lib/ai/providers/openai'
import { logAiUsage } from '@/lib/ai/usage'
import { attentionFields } from '@/lib/conversations/attention'
import {
  assignedAdvisorHasReplied,
  hasRecentHumanReply,
  isManualAiPause,
} from '@/lib/conversations/human-activity'
import { asesorReal } from '@/lib/conversations/perfil-sin-numero'
import { alertarReclamoAtc, conservarNotasDerivacion, notaAlertaXlr9 } from '@/lib/derivacion-auto'
import {
  limpiarResumen,
  lineasDeMensajes,
  ocultarNumeros,
  resumenDeRespaldo,
  type LineaConversacion,
  type MensajeClasificar,
} from '@/lib/derivacion-clasificar'
import { engineSendText } from '@/lib/flows/meta-send'

// ============================================================
// Ruta de reclamos (WhatsApp, Messenger e Instagram).
//
// Un cliente que reclama no recibe el menú ni las preguntas de venta: el
// webhook llama a `turnoDeReclamo` ANTES de los flujos, las
// automatizaciones y la IA. Si devuelve true, nadie más contesta.
//
//   1. Detección: palabras candidatas (CANDIDATO_RE) y OpenAI confirma con
//      la conversación; si OpenAI no responde, solo RECLAMO_CLARO_RE.
//   2. Una disculpa que pide, una sola vez, lo que falte (qué pasó,
//      nombre, celular). Si no hay celular se pide una vez más.
//   3. Cierre. Después el bot calla en ese chat RECLAMO_VENTANA_MS: lo
//      atiende una persona.
//   4. Alerta 'reclamo' a la ATC en XLR8 (sin crear lead) en cuanto hay
//      celular, y el chat queda en 'pending' con la nota "⚠️ RECLAMO".
//
// El bot no da ningún teléfono ni el enlace del libro de reclamaciones
// (orden de gerencia, 28/12): dice que no tiene ese dato y lo anota.
//
// Estado sin migración: `derivacion_clasificacion` =
// `{ tipo: 'atc', motivo: 'reclamo', reclamo_at }`.
// ============================================================

const LOG = '[reclamo]'

/** Tiempo desde el reclamo en que el chat sigue por esta ruta. */
export const RECLAMO_VENTANA_MS = 24 * 60 * 60_000

const ANALISIS_TIMEOUT_MS = 5_000
const MENSAJES_MAX = 30

export const RECLAMO_INICIO = 'Lamentamos lo ocurrido.'
export const RECLAMO_PEDIR_CELULAR =
  'Gracias. Lamentamos el inconveniente. ¿Nos compartes tu número de celular para que el equipo revise tu caso?'
export const RECLAMO_CIERRE =
  'Gracias. Lamentamos el inconveniente; ya pasamos tu caso al equipo para que lo revise.'
export const RECLAMO_SIN_DATO =
  'Lamentamos la molestia. Por aquí no contamos con ese dato, pero dejamos anotado tu pedido para que el equipo lo revise.'
const SIN_DATO_FRASE = 'Por aquí no contamos con ese dato, pero dejamos anotado tu pedido.'

/** Inicio de la nota interna del chat. */
export const NOTA_RECLAMO = '⚠️ RECLAMO'
export const NOTA_PIDE_LIBRO = '📕 Pidió el libro de reclamaciones: debe atenderlo una persona.'
export const NOTA_PIDE_TELEFONO = '☎️ Pidió un teléfono para llamar.'

/** Puede ser un reclamo: solo entonces se pregunta a la IA. */
const CANDIDATO_RE =
  /reclam|queja|denunci|indecopi|estaf|enga[ñn]|incumpl|cumpl(?:en|ieron|ido|i[oó])|devoluci[oó]n|devuelv|reembols|mi dinero|mi plata|mal servicio|mala atenci[oó]n|p[eé]sim|decepcion|molest[oa]|indignad|inaceptable|falta de respeto|defectuos|da[ñn]ad|malogr|abollad|oxidad|\brot[oa]s?\b|se rompi[oó]|se cay[oó]|incomplet|no (?:me |nos )?(?:han |ha )?(?:entreg|lleg|instal|termin|respond|contest|atiend|devolv)|nunca (?:me |nos )?(?:entreg|lleg|instal|termin|respond|contest|atend)|no (?:lo |la )?recib[oií]|cobra(?:ron|do)|mal hech|rayad|atrasad|demorando|demoraron|demorad[oa]|(?:mucha|tanta) demora|retras|no (?:sirve|funciona)|sigo esperando|(?:a[uú]n|todav[ií]a) (?:no|espero)|garant[ií]a|nadie (?:me |nos )?(?:responde|contesta|atiende)/i

/** Mensaje que no agrega nada al reclamo. */
const CORTESIA_RE = /^(?:ok(?:ey|ay)?|ya|listo|bien|bueno|(?:muchas |mil )?gracias|de acuerdo|perfecto|[\s.,!👍🙏])+$/iu

/** Quiere comprar el mueble donde va su propio libro: es una venta. */
const COMPRA_PARA_LIBRO_RE = /(?:para|porta)\s*(?:mi|el|un|su)?\s*libro|exhibidor/i

/** Reclamo sin ninguna duda: vale aunque la IA no responda. */
const RECLAMO_CLARO_RE =
  /(?:hacer|poner|presentar|tengo|registrar|dejar|es) (?:un|una|mi) (?:reclamo|queja)|quiero (?:reclamar|quejarme)|libro de reclamaciones|indecopi|no (?:me|nos) (?:han )?cumpl(?:ido|ieron|en)|me (?:han )?estafa(?:do|ron)|mal servicio|mala atenci[oó]n/i

const PIDE_LIBRO_RE = /libro\s+(?:de\s+)?reclam/i
const PIDE_TELEFONO_RE =
  /(?:n[uú]mero|tel[eé]fono|celular|fijo)[^.\n]{0,30}(?:tienda|llamar|llamo|oficina|central|empresa|encargad|gerente|reclam|ustedes)|a\s+(?:d[oó]nde|qu[eé]\s+n[uú]mero)\s+(?:puedo\s+)?llam/i

const SOLO_ACUSE_RE = /^(?:ok(?:ey|ay)?|ya|s[ií]|bueno|bien|gracias|muchas gracias|listo|vale|dale|entendido|de acuerdo|[\p{P}\p{S}\s])+$/iu

export function puedeSerReclamo(texto: string): boolean {
  return CANDIDATO_RE.test(texto)
}

export function esReclamoClaro(texto: string): boolean {
  return RECLAMO_CLARO_RE.test(texto) && !COMPRA_PARA_LIBRO_RE.test(texto)
}

export function pideLibro(texto: string): boolean {
  return PIDE_LIBRO_RE.test(texto)
}

export function pideTelefono(texto: string): boolean {
  return PIDE_TELEFONO_RE.test(texto)
}

/** Lo que la IA entiende de la conversación. */
export interface AnalisisReclamo {
  reclamo: boolean
  /** Ya contó qué pasó. */
  detalle: boolean
  /** Ya dio su nombre. */
  nombre: boolean
  resumen: string
}

const SCHEMA = {
  type: 'object',
  properties: {
    reclamo: { type: 'boolean', description: 'true solo si el cliente reclama a la empresa por algo que ya le pasó con ella.' },
    detalle: { type: 'boolean', description: 'true si el cliente ya contó cuál fue el problema.' },
    nombre: { type: 'boolean', description: 'true si el cliente ya escribió su nombre en la conversación.' },
    resumen: { type: 'string', description: 'Una frase corta con el problema del cliente.' },
  },
  required: ['reclamo', 'detalle', 'nombre', 'resumen'],
  additionalProperties: false,
} as const

export function buildReclamoPrompt(): string {
  return [
    'Recibes la conversación entre un cliente y el bot de una empresa peruana que fabrica y vende productos. Decide:\n' +
      '- `reclamo`: true si el cliente reclama o se queja de la empresa por algo que ya vivió con ella: un pedido o proyecto ' +
      'incompleto, tarde, dañado o mal hecho, un cobro, una garantía de algo que ya compró, mala atención o que nadie le ' +
      'responde, o si pide hacer un reclamo o el libro de reclamaciones para reclamar. ' +
      'false si quiere comprar, cotizar o pregunta antes de comprar (por ejemplo "¿tienen garantía?", "¿hacen devoluciones?", ' +
      '"disculpa la molestia"), si su problema es con otra empresa o con un equipo viejo que quiere reemplazar o reparar, o si ' +
      'quiere comprar un mueble o exhibidor para su propio libro de reclamaciones. Si solo está impaciente con las ' +
      'preguntas del bot, es false. Ante la duda, false.\n' +
      '- `detalle`: true si ya contó cuál fue el problema; decir solo "quiero hacer un reclamo" no basta.\n' +
      '- `nombre`: true si el cliente ya escribió su nombre.\n' +
      '- `resumen`: máximo 25 palabras, en español neutro, con el problema. Sin teléfonos ni montos. No inventes. Si no lo ' +
      'contó, "Quiere hacer un reclamo; aún no contó qué pasó".\n' +
      'Responde siempre llamando a la tool.',
    UNTRUSTED_CUSTOMER_CONTENT_GUARD,
  ].join('\n\n')
}

/** Valida la salida de la IA; null si no es válida. */
export function parseAnalisis(raw: unknown): AnalisisReclamo | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (typeof o.reclamo !== 'boolean') return null
  return {
    reclamo: o.reclamo,
    detalle: o.detalle === true,
    nombre: o.nombre === true,
    resumen: limpiarResumen(typeof o.resumen === 'string' ? o.resumen : ''),
  }
}

/** Primer mensaje: disculpa y, en una sola frase, solo lo que falta. '' si no falta nada. */
export function textoInicial(args: { detalle: boolean; nombre: boolean; celular: boolean; pideDato: boolean }): string {
  const datos = [args.nombre ? '' : 'nombre', args.celular ? '' : 'celular'].filter(Boolean).join(' y ')
  const pedidos = [args.detalle ? '' : 'cuéntanos qué pasó', datos ? `compártenos tu ${datos}` : ''].filter(Boolean)
  if (!pedidos.length) return ''
  return [
    RECLAMO_INICIO,
    args.pideDato ? SIN_DATO_FRASE : '',
    `Para que el equipo revise tu caso, ${pedidos.join(' y ')}.`,
  ]
    .filter(Boolean)
    .join(' ')
}

export type PasoReclamo = { texto: string | null }

/** Lo que contesta el bot en este turno (función pura). */
export function decidirPaso(args: {
  /** Textos que el bot envió desde que empezó el reclamo. */
  enviados: readonly string[]
  /** Lo que el cliente escribió y nadie contestó. */
  pendiente: string
  /** Mandó una foto, audio o archivo. */
  archivo: boolean
  celular: boolean
  analisis: Pick<AnalisisReclamo, 'detalle' | 'nombre'>
}): PasoReclamo {
  const { enviados, pendiente, celular, analisis } = args
  const pideDato = pideLibro(pendiente) || pideTelefono(pendiente)
  const cierre = pideDato ? `${RECLAMO_CIERRE} ${SIN_DATO_FRASE}` : RECLAMO_CIERRE

  if (enviados.some((t) => t.startsWith(RECLAMO_CIERRE))) {
    return { texto: pideDato && !enviados.includes(RECLAMO_SIN_DATO) ? RECLAMO_SIN_DATO : null }
  }
  if (!enviados.some((t) => t.startsWith(RECLAMO_INICIO))) {
    return { texto: textoInicial({ ...analisis, celular, pideDato }) || cierre }
  }
  if (!args.archivo && (!pendiente.trim() || SOLO_ACUSE_RE.test(pendiente.trim()))) return { texto: null }
  if (!celular && !enviados.includes(RECLAMO_PEDIR_CELULAR)) return { texto: RECLAMO_PEDIR_CELULAR }
  return { texto: cierre }
}

/** Hora en que empezó el reclamo si sigue vigente, o null. */
export function reclamoVigenteDesde(clasificacion: unknown, ahora: number = Date.now()): string | null {
  if (!clasificacion || typeof clasificacion !== 'object') return null
  const { motivo, reclamo_at } = clasificacion as { motivo?: unknown; reclamo_at?: unknown }
  if (motivo !== 'reclamo' || typeof reclamo_at !== 'string') return null
  const t = Date.parse(reclamo_at)
  return Number.isFinite(t) && ahora - t < RECLAMO_VENTANA_MS ? reclamo_at : null
}

interface FilaMensaje extends MensajeClasificar {
  id: string
  created_at: string
}

type Fila = Record<string, unknown>

async function cargarConversacion(db: SupabaseClient, conversationId: string): Promise<Fila | null> {
  const { data } = await db.from('conversations').select('*').eq('id', conversationId).maybeSingle()
  return (data as Fila | null) ?? null
}

/** Una persona ya lleva el chat (o lo pausó a mano): el bot no se mete. */
async function loLlevaUnaPersona(db: SupabaseClient, conversationId: string, conv: Fila): Promise<boolean> {
  if (isManualAiPause(conv as { ai_autoreply_disabled?: boolean | null; status?: string | null })) return true
  if (await hasRecentHumanReply(db, conversationId)) return true
  const asesor = await asesorReal(db, conv.assigned_agent_id as string | null | undefined)
  return asesor ? assignedAdvisorHasReplied(db, conversationId, asesor) : false
}

async function cargarMensajes(db: SupabaseClient, conversationId: string): Promise<FilaMensaje[]> {
  const { data, error } = await db
    .from('messages')
    .select('id, sender_type, content_type, content_text, transcript, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(MENSAJES_MAX)
  if (error) throw new Error(`mensajes: ${error.message}`)
  return ((data ?? []) as FilaMensaje[]).slice().reverse()
}

/** OpenAI sobre la conversación; null si no se pudo. Nunca lanza. */
async function analizar(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  lineas: readonly LineaConversacion[],
): Promise<AnalisisReclamo | null> {
  try {
    const config = await loadAiConfig(db, accountId)
    if (!config || config.provider !== 'openai') return null
    const result = await generateOpenAiStructured({
      apiKey: config.apiKey,
      model: config.model,
      systemPrompt: buildReclamoPrompt(),
      messages: [{ role: 'user', content: lineas.map((l) => `${l.de}: ${ocultarNumeros(l.texto)}`).join('\n') }],
      timeoutMs: ANALISIS_TIMEOUT_MS,
      schema: SCHEMA as unknown as Record<string, unknown>,
      toolName: 'analizar_reclamo',
      temperature: 0,
    })
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'context_classification',
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    })
    return parseAnalisis(result.data)
  } catch (err) {
    console.error(LOG, 'la IA no respondió:', err instanceof Error ? err.message : err)
    return null
  }
}

/** True si el chat ya está en la ruta de reclamos. Nunca lanza. */
export async function reclamoEnCurso(db: SupabaseClient, conversationId: string): Promise<boolean> {
  try {
    const conv = await cargarConversacion(db, conversationId)
    return !!conv && !!reclamoVigenteDesde(conv.derivacion_clasificacion)
  } catch {
    return false
  }
}

export interface ChatReclamo {
  accountId: string
  /** Dueño de la configuración del canal (quien firma los envíos). */
  userId: string
  conversationId: string
  contactId: string
}

/**
 * Llamar con el mensaje ya guardado y antes de cualquier otra respuesta.
 * True = el chat va por la ruta de reclamos: nadie más debe contestar ni
 * derivar este mensaje. Nunca lanza (ante un error, sigue el bot normal).
 */
export async function turnoDeReclamo(
  db: SupabaseClient,
  chat: ChatReclamo,
  mensaje: { texto: string; esBoton?: boolean },
): Promise<boolean> {
  try {
    const candidato = !mensaje.esBoton && puedeSerReclamo(mensaje.texto)
    const conv = await cargarConversacion(db, chat.conversationId)
    if (!conv) return false
    const vigente = reclamoVigenteDesde(conv.derivacion_clasificacion) !== null
    if (!vigente && !candidato) return false
    if (await loLlevaUnaPersona(db, chat.conversationId, conv)) return false
    if (!vigente) {
      const config = await loadAiConfig(db, chat.accountId)
      if (!config?.autoReplyEnabled) return false
      const mensajes = await cargarMensajes(db, chat.conversationId)
      const { lineas } = lineasDeMensajes(mensajes)
      const analisis = await analizar(db, chat.accountId, chat.conversationId, lineas)
      if (!(analisis ? analisis.reclamo : esReclamoClaro(mensaje.texto))) return false
      await abrirReclamo(db, chat.conversationId, yaAtendidos(mensajes, mensaje.texto))
    }
    // 'follower': la ventana es de otro turno (IA o collect_ai), que antes de
    // contestar llama a atenderReclamoVigente.
    await runDebounced(db, chat.conversationId, () => responder(db, chat))
    return true
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId: chat.conversationId })
    return false
  }
}

/**
 * Para quien ya tiene la ventana de espera del chat (IA general y
 * collect_ai): si entretanto el chat pasó a reclamo, lo contesta esta ruta.
 * True = no contestar nada más. Llamar en cada vuelta, antes de mirar qué
 * queda pendiente: es seguro repetirla. Nunca lanza.
 */
export async function atenderReclamoVigente(
  db: SupabaseClient,
  chat: ChatReclamo,
): Promise<boolean> {
  if (!(await reclamoEnCurso(db, chat.conversationId))) return false
  try {
    await responder(db, chat)
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId: chat.conversationId })
  }
  return true
}

/**
 * Mensajes del cliente que ya tenían respuesta antes del reclamo. El que lo
 * trae y lo que llegó después quedan sin atender, aunque la IA de ventas
 * haya escrito entretanto.
 */
function yaAtendidos(mensajes: readonly FilaMensaje[], texto: string): string[] {
  let i = mensajes.findLastIndex(
    (m) => m.sender_type === 'customer' && (m.content_text === texto || m.transcript === texto),
  )
  if (i < 0) i = mensajes.findLastIndex((m) => m.sender_type === 'customer')
  const respuesta = mensajes.slice(0, Math.max(i, 0)).findLastIndex((m) => m.sender_type !== 'customer')
  return mensajes.slice(0, respuesta + 1).filter((m) => m.sender_type === 'customer').map((m) => m.id)
}

/** Marca el chat y corta el flujo de ventas que estuviera a medias. */
async function abrirReclamo(db: SupabaseClient, conversationId: string, vistos: string[]): Promise<void> {
  // Un segundo antes: el reloj de Meta (created_at) y el nuestro no coinciden.
  const reclamo_at = new Date(Date.now() - 1000).toISOString()
  const { error } = await db
    .from('conversations')
    .update({ derivacion_clasificacion: { tipo: 'atc', motivo: 'reclamo', reclamo_at, vistos } })
    .eq('id', conversationId)
  if (error) throw new Error(`marcar reclamo: ${error.message}`)
  const { error: runErr } = await db
    .from('flow_runs')
    .update({ status: 'handed_off', ended_at: new Date().toISOString(), end_reason: 'reclamo' })
    .eq('conversation_id', conversationId)
    .eq('status', 'active')
  if (runErr) console.error(LOG, 'no se pudo cerrar el flujo activo:', runErr.message, { conversationId })
}

/**
 * Atiende los mensajes que esta ruta aún no vio. Los vistos se guardan por
 * id (`vistos`), no por hora: la de Meta y la nuestra no coinciden y otro
 * turno pudo escribir en medio.
 */
async function responder(db: SupabaseClient, chat: ChatReclamo): Promise<void> {
  const conv = await cargarConversacion(db, chat.conversationId)
  const desde = conv ? reclamoVigenteDesde(conv.derivacion_clasificacion) : null
  if (!conv || !desde || (await loLlevaUnaPersona(db, chat.conversationId, conv))) return

  const mensajes = await cargarMensajes(db, chat.conversationId)
  const delClienteIds = mensajes.filter((m) => m.sender_type === 'customer').map((m) => m.id)
  const guardados = (conv.derivacion_clasificacion as { vistos?: unknown }).vistos
  const vistos = new Set(Array.isArray(guardados) ? guardados : [])
  const pendientes = mensajes.filter((m) => m.sender_type === 'customer' && !vistos.has(m.id))
  if (!pendientes.length) return
  const { lineas } = lineasDeMensajes(mensajes)
  const analisis = await analizar(db, chat.accountId, chat.conversationId, lineas)

  const { data: contacto } = await db.from('contacts').select('*').eq('id', chat.contactId).maybeSingle()
  const social = (contacto?.channel ?? conv.channel ?? 'whatsapp') !== 'whatsapp'
  const celular = ((social ? contacto?.contact_phone : contacto?.phone) as string | null | undefined) ?? null

  const { error: vistosErr } = await db
    .from('conversations')
    .update({ derivacion_clasificacion: { tipo: 'atc', motivo: 'reclamo', reclamo_at: desde, vistos: delClienteIds } })
    .eq('id', chat.conversationId)
  if (vistosErr) console.error(LOG, 'no se pudo guardar lo atendido:', vistosErr.message)

  const paso = decidirPaso({
    enviados: mensajes
      .filter((m) => m.sender_type === 'bot' && m.created_at >= desde)
      .map((m) => m.content_text ?? ''),
    pendiente: pendientes.map((m) => m.content_text ?? m.transcript ?? '').join('\n'),
    archivo: pendientes.some((m) => ['audio', 'image', 'video', 'document'].includes(m.content_type ?? '')),
    celular: !!celular,
    analisis: { detalle: analisis?.detalle ?? false, nombre: analisis?.nombre ?? false },
  })
  if (paso.texto) {
    try {
      await engineSendText({ ...chat, text: paso.texto })
    } catch (err) {
      // El aviso a la ATC importa más que el mensaje.
      console.error(LOG, 'no se pudo responder:', err instanceof Error ? err.message : err)
    }
  }

  const delCliente = lineas.filter((l) => l.de === 'Cliente').map((l) => l.texto).join('\n')
  const libro = pideLibro(delCliente)
  const resumen = analisis?.resumen || resumenDeRespaldo(lineas)
  const nota = [
    `${NOTA_RECLAMO}: ${resumen}`,
    celular ? `📱 Celular del cliente: +${celular.replace(/^\+/, '')}` : '📵 Aún no dio su celular: atiéndelo por este chat.',
    libro ? NOTA_PIDE_LIBRO : '',
    pideTelefono(delCliente) ? NOTA_PIDE_TELEFONO : '',
  ]
    .filter(Boolean)
    .join('\n')

  // Otra vez a la vista: el envío pudo tardar y la nota de derivación cambiar.
  const actual = (await cargarConversacion(db, chat.conversationId)) ?? conv
  const { error } = await db
    .from('conversations')
    .update({
      ...(actual.es_prueba === true ? {} : attentionFields(actual.unread_count as number | null)),
      status: 'pending',
      ai_autoreply_disabled: true,
      ai_handoff_summary: conservarNotasDerivacion(actual.ai_handoff_summary as string | null, nota),
    })
    .eq('id', chat.conversationId)
  if (error) console.error(LOG, 'no se pudo guardar la nota:', error.message)

  // Un "gracias" después de avisar no abre otra alerta.
  const avisado = String(actual.ai_handoff_summary ?? '').includes(notaAlertaXlr9('reclamo'))
  const soloCortesia = pendientes.every((m) => CORTESIA_RE.test((m.content_text ?? '').trim()))
  if (celular && actual.es_prueba !== true && !(avisado && soloCortesia)) {
    await alertarReclamoAtc(db, chat.conversationId, `${libro ? 'Pide el libro de reclamaciones. ' : ''}${resumen}`)
  }
}
