import { after } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

import { canAssignAgentToConversation } from '@/lib/conversations/assignee-guard'
import { anyHumanHasReplied, assignedAdvisorHasReplied } from '@/lib/conversations/human-activity'
import { esPerfilSinNumero } from '@/lib/conversations/perfil-sin-numero'
import { loadAiConfig } from '@/lib/ai/config'
import { transcribeInboundAudio, type InboundAudioRef } from '@/lib/ai/inbound-audio'
import { limpiarTranscripcion } from '@/lib/ai/transcribe'
import {
  CLASIFICACION_LEAD,
  CLASIFICACION_LEAD_PERU,
  MOTIVO_ATC_TEXTO,
  clasificadorOpenAi,
  resumidorPedidoOpenAi,
  verificadorPeruOpenAi,
  type Clasificacion,
  type ClasificadorDerivacion,
  type MotivoAtc,
  type ResultadoPeru,
  type ResumidorPedido,
  type VerificadorPeru,
} from '@/lib/derivacion-clasificar'
import { esFeriado, feriadosPausanDerivacion } from '@/lib/feriados-peru'
import {
  enModoPrueba,
  NOTA_DERIVACION_AUTO,
  NOTA_DERIVACION_EXTRANJERO,
  NOTA_DERIVACION_FUERA_PERU,
  NOTA_RECLASIFICACION,
} from '@/lib/modo-prueba/estado'
import { esConversacionPrueba, registrarNotaPrueba } from '@/lib/modo-prueba/servidor'

// ============================================================
// Derivación automática de leads de WhatsApp al sistema PHP XLR8.
//
// Facebook (Messenger) e Instagram se derivan con las mismas reglas
// (horario, cola, cupo, 30 días, ATC, extranjero), con el celular que el
// cliente escribió en el chat (`contacts.contact_phone`, migración 086),
// nunca con el id de Meta. Sin celular no se deriva: el chat queda con el
// perfil "@" y el bot lo pide. El PHP recibe `canal_social` ('facebook' |
// 'instagram') y `resumen` (lo que quiere el cliente, lib/derivacion-clasificar
// resumidorPedidoOpenAi) y guarda el lead como FACEBOOK|INSTAGRAM / Directo /
// MESSENGER|INSTAGRAM con código "SIN COD". El asesor lo atiende por
// WhatsApp: en XLR9 los asesores no ven estos chats (lib/channels/types).
// WhatsApp no cambia: su JSON no lleva esos campos.
//
// Se dispara en el traspaso a un asesor ("un asesor se contactará
// contigo"): los dos caminos que existen terminan aquí —
//   - flujos: markConversationPendingHandoff (lib/flows/engine.ts),
//   - IA libre: handOffToHuman (lib/ai/auto-reply.ts), también cuando
//     completa un traspaso que esperaba el número del cliente.
//
// El PHP elige al asesor y responde { ok, asesor_id, asesor_nombre };
// aquí se asigna la conversación al usuario del CRM con ese
// `profiles.xlr8_user_id` (migración 088). Una sola vez por
// conversación (`conversations.derivado_auto_at`, reclamado antes de
// llamar): si el PHP falla no se reintenta, queda para derivación
// manual como antes. Nunca lanza ni bloquea la respuesta del bot.
//
// Cupo lleno: si el PHP responde `sin_asesor` (todos los asesores con
// el cupo lleno), HTTP 503 (`ocupado`) o HTTP 429 (el hosting limita
// las peticiones; llega como página HTML, sin JSON), se deshace el
// reclamo y la conversación vuelve a la cola sin perder su turno (resultado
// 'en_espera'); la pasada de la cola se corta ahí. La clasificación se
// guarda (`derivacion_clasificacion`, migración 096) para no volver a
// llamar a la IA en cada reintento.
//
// Orden estricto: dentro de horario, si ya hay conversaciones en cola,
// un traspaso nuevo entra a la cola en vez de derivarse directo, para
// respetar el orden de llegada.
//
// Histórico (`derivacion_historica`, migración 096): conversaciones
// cargadas a mano a la cola (supabase/manual/derivacion_historica_semana.sql);
// el JSON al PHP lleva `historico: true`.
//
// Horario laboral (HORARIO_DERIVACION, hora de Lima): fuera de horario
// la conversación no se deriva todavía; queda en cola
// (`conversations.derivacion_pendiente_at`, migración 089) y el cron de
// flujos (/api/flows/cron, cada minuto) la deriva en cuanto abre el
// horario, la más antigua primero (`procesarColaDerivacion`).
//
// Clasificación (lib/derivacion-clasificar.ts): justo antes de llamar al
// PHP, la IA (solo OpenAI) decide si es un lead real (destino ASESOR) o
// un caso para ATC (trabajo, spam, proveedor, otro tema, extranjero con
// pedido fuera de Perú). Si la IA falla con un número peruano, va como
// lead a un asesor (sin guardar la clasificación); nunca a ATC.
//
// Número extranjero: nunca va a un asesor sin que verificarPeru confirme
// que su pedido es para Perú. Si OpenAI responde y no lo confirma (dijo
// que no está en Perú o no está claro), va como lead ATC normal (destino
// ATC, sin alerta) y el chat queda marcado (`atc_user`). Solo si OpenAI no
// responde (sin token o sin saldo) el PHP deja una alerta para la ATC
// (motivo 'extranjero', `alerta: true`). En ambos casos, si después
// confirma Perú, derivarExtranjeroSiParaPeru lo reabre y lo deriva a un
// asesor.
// ============================================================

/**
 * MODO PRUEBA: con la lista vacía se deriva a todos los clientes.
 * Para volver al modo prueba, agrega aquí los celulares permitidos
 * (por ejemplo '51926843129' y '926843129'); los demás no se derivan.
 */
export const NUMEROS_PRUEBA: readonly string[] = []

/**
 * Tiempo máximo de la llamada al PHP. Con 8 s el hosting lento cortaba
 * la cola en cada pasada (timeout → reintento y fin de la pasada).
 */
export const DERIVAR_TIMEOUT_MS = 25_000

const LOG = '[derivacion-auto]'
const USER_AGENT = 'wacrm/1.0'

/** Nota interna cuando el traspaso queda en cola fuera de horario. */
export const NOTA_EN_COLA = 'Se derivará automáticamente al abrir el horario'

/** Nota interna cuando el traspaso espera su turno detrás de la cola. */
export const NOTA_EN_TURNO = 'En cola: se derivará automáticamente por orden de llegada'

/** Nota interna (una sola vez) cuando el PHP no tiene asesor con cupo libre. */
export const NOTA_EN_ESPERA = 'En espera: todos los asesores tienen el cupo lleno'

/** Inicio de la nota cuando el cliente ya tenía asesor en XLR8 (menos de 30 días). */
export const NOTA_CLIENTE_REGISTRADO = 'Cliente ya registrado en XLR8'

/** Inicio de la nota cuando el cliente espera cupo de su mismo asesor. */
export const NOTA_ESPERA_ASESOR = 'En espera: cliente de'

/** Inicio de la nota cuando el cliente es de un asesor apagado en la derivación automática. */
export const NOTA_ALERTA_ATC = 'Alerta para ATC:'

/** Nota: cliente de 30 días o más cuyo asesor está apagado; decide la ATC en XLR8. */
export function notaAlertaAtc(nombre: string, fecha: string): string {
  return `${NOTA_ALERTA_ATC} cliente de ${nombre}${fecha ? ` (último registro el ${fecha})` : ''}, que no está en la derivación automática. La ATC decide en XLR8 (Alertas de derivación).`
}

/**
 * Alerta para la ATC que pide XLR9 (campo `alerta` del JSON al PHP):
 * 'extranjero' = número extranjero del que no se pudo saber si su pedido
 * es para Perú porque OpenAI no respondió (sin token o sin saldo). Si
 * OpenAI responde y no lo confirma, va como lead ATC normal. (El PHP también acepta 'ia_fallo', que XLR9 ya no usa: con la IA
 * caída, el número peruano va como lead.)
 * 'reclasificado' = chat enviado a ATC por spam u otro tema en el que el
 * cliente luego mandó un pedido real (reclasificarAtcSiContenidoReal): el
 * chat sigue con la ATC y ella decide a qué asesor derivarlo.
 * 'reclamo' = el cliente reclama (lib/ai/reclamo.ts): nunca crea un lead;
 * la ATC lo atiende.
 */
export type MotivoAlerta = 'extranjero' | 'reclasificado' | 'reclamo'

/** Motivo legible (va en `motivo_atc` y en la nota). */
export const MOTIVO_ALERTA_TEXTO: Readonly<Record<MotivoAlerta, string>> = {
  extranjero: 'Número extranjero: la IA no pudo verificar si es para Perú',
  reclasificado: 'Pasó a ATC por spam u otro tema y luego envió un pedido real',
  reclamo: 'Reclamo de un cliente',
}

/** Nota cuando XLR9 dejó una alerta para la ATC (extranjero, OpenAI sin responder). */
export function notaAlertaXlr9(motivo: MotivoAlerta): string {
  return `${NOTA_ALERTA_ATC} ${MOTIVO_ALERTA_TEXTO[motivo]}. La ATC decide en XLR8 (Alertas de derivación).`
}

/** Inicio de la nota cuando se envió la plantilla de reapertura (lib/derivacion-reapertura.ts). */
export const NOTA_PLANTILLA_REAPERTURA = 'Plantilla enviada 19:00'

/** Inicio de la nota cuando se envió la plantilla justo antes de derivar desde la cola. */
export const NOTA_PLANTILLA_COLA = 'Plantilla enviada antes de derivar'

/** Prefijo común de las notas de plantilla. */
const NOTA_PLANTILLA_PREFIJO = 'Plantilla enviada'

/** Nota: cliente con asesor en XLR8 (menos de 30 días), se queda con él. */
export function notaClienteRegistrado(nombre: string, fecha: string): string {
  return fecha
    ? `${NOTA_CLIENTE_REGISTRADO} el ${fecha}; se mantiene con ${nombre}`
    : `${NOTA_CLIENTE_REGISTRADO}; se mantiene con ${nombre}`
}

/** Nota: su mismo asesor está en no derivación o inactivo; el lead espera a que vuelva. */
export function notaAsesorAusente(nombre: string): string {
  return `En espera de su asesor ${nombre} (en no derivación o inactivo); se deriva cuando vuelva`
}

/** Nota: su mismo asesor tiene el cupo lleno; el chat ya es suyo y el lead espera. */
export function notaEsperaAsesor(nombre: string): string {
  return `${NOTA_ESPERA_ASESOR} ${nombre}; el lead de XLR8 se registra cuando libere un cupo`
}

/**
 * Las notas de la derivación (asesor de XLR8, cola, espera) viven en
 * `ai_handoff_summary`. Un traspaso posterior (flujo o IA) reescribe ese
 * resumen: esto le agrega las líneas de derivación que ya había, para
 * que el asesor no las pierda.
 */
/**
 * Nota del extranjero que dijo que NO está en Perú (lib/extranjero-fuera-peru.ts):
 * el bot se despidió y quedó en pausa en ese chat. Mientras siga la nota y
 * la IA apagada en el chat, el bot no responde.
 */
/**
 * Notas del flujo de fin de semana para el asesor (lib/finde-llamada:
 * "prefiere WhatsApp", otra línea, datos al cerrar el lunes). Los traspasos
 * las conservan.
 */
export const NOTA_FINDE_PREFIJO = 'Fin de semana:'

export const NOTA_EXTRANJERO_FUERA_PERU =
  'Extranjero fuera de Perú: el cliente dijo que no está en Perú; el bot se despidió y quedó en pausa. Va a ATC.'

export function conservarNotasDerivacion(anterior: string | null | undefined, nuevo: string): string {
  const notas = (anterior ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.startsWith('Derivado automáticamente') ||
        l.startsWith(NOTA_CLIENTE_REGISTRADO) ||
        l.startsWith(NOTA_ESPERA_ASESOR) ||
        l.startsWith(NOTA_ALERTA_ATC) ||
        l === NOTA_EXTRANJERO_FUERA_PERU ||
        l === NOTA_RECLASIFICADA ||
        l === NOTA_RECLASIFICADA_SIN_ALERTA ||
        l.startsWith(NOTA_PLANTILLA_PREFIJO) ||
        l.startsWith(NOTA_FINDE_PREFIJO) ||
        l === NOTA_EN_COLA ||
        l === NOTA_EN_TURNO ||
        l === NOTA_EN_ESPERA,
    )
    .filter((l) => !nuevo.includes(l))
  return notas.length ? [nuevo, ...notas].filter(Boolean).join('\n') : nuevo
}

/** Motivos del PHP que significan "reintentar más tarde" (cupo lleno). */
const MOTIVOS_EN_ESPERA: readonly string[] = ['sin_asesor', 'ocupado']

/**
 * Respuestas del PHP que no vuelven a la cola: no tiene sentido reintentar
 * (sin celular, número fuera de la prueba, duplicado sin asesor). Cualquier
 * otra respuesta rara (sin motivo, página de login, error) vuelve a la cola.
 */
const MOTIVOS_FINALES: readonly string[] = ['sin_celular', 'fuera_de_prueba', 'duplicado', 'sin_alerta']

/** Estados en que una conversación de la cola todavía se deriva. */
const ESTADOS_DERIVABLES: readonly string[] = ['pending', 'open']

/** Conversaciones de la cola que se procesan como máximo por pasada del cron. */
export const COLA_LIMITE_POR_PASADA = 10

/** Tramo "HH:MM"–"HH:MM", inicio incluido y fin excluido. */
export type TramoHorario = readonly [desde: string, hasta: string]

export interface HorarioDerivacion {
  zonaHoraria: string
  /** Jornada por día de la semana (0 = domingo … 6 = sábado); null = no se deriva. */
  jornada: Readonly<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, TramoHorario | null>>
  /** Pausa que se excluye todos los días. */
  almuerzo: TramoHorario | null
  /** Fecha de Lima ("AAAA-MM-DD") que no se deriva, como un domingo. */
  esFeriado?: (fecha: string) => boolean
}

/**
 * Horario en que se deriva automáticamente (hora de Lima):
 * L–J 08:00–17:00, viernes 08:00–17:30, sábado 08:00–12:30, almuerzo
 * 12:45–14:00 excluido todos los días, domingo no se deriva.
 */
export const HORARIO_DERIVACION: HorarioDerivacion = {
  zonaHoraria: 'America/Lima',
  jornada: {
    0: null,
    1: ['08:00', '17:00'],
    2: ['08:00', '17:00'],
    3: ['08:00', '17:00'],
    4: ['08:00', '17:00'],
    5: ['08:00', '17:30'],
    6: ['08:00', '12:30'],
  },
  almuerzo: ['12:45', '14:00'],
  // Feriados de Perú (lib/feriados-peru.ts): solo con FERIADOS_PAUSAN_DERIVACION=1.
  // Del 31 de diciembre de 2026 al 3 de enero de 2027 no hay asesores: todo
  // espera en la cola hasta el lunes 4 a las 8:00.
  esFeriado: (fecha) =>
    (fecha >= '2026-12-31' && fecha <= '2027-01-03') || (feriadosPausanDerivacion() && esFeriado(fecha)),
}

const DIAS: Record<string, 0 | 1 | 2 | 3 | 4 | 5 | 6> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function minutosDe(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function enTramo(min: number, tramo: TramoHorario | null): boolean {
  return tramo !== null && min >= minutosDe(tramo[0]) && min < minutosDe(tramo[1])
}

/** True si `date` cae dentro del horario de derivación (función pura). */
export function dentroDeHorario(date: Date, horario: HorarioDerivacion = HORARIO_DERIVACION): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: horario.zonaHoraria,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  const dia = DIAS[get('weekday')]
  if (dia === undefined) return false
  if (horario.esFeriado?.(`${get('year')}-${get('month')}-${get('day')}`)) return false
  const min = Number(get('hour')) * 60 + Number(get('minute'))
  return enTramo(min, horario.jornada[dia]) && !enTramo(min, horario.almuerzo)
}

/**
 * Origen Google según el PRIMER mensaje del cliente (botón de WhatsApp de
 * la web o de un anuncio de Google): "anuncio de Google" → 'Anuncio';
 * "desde Google" / "página de Google" → 'Seo'; si no menciona Google, ''.
 * El PHP guarda el lead como GOOGLE / <origen> / WHATSAPP.
 */
export function origenGoogle(primerMensaje: string | null | undefined): '' | 'Seo' | 'Anuncio' {
  const t = (primerMensaje ?? '').toLowerCase()
  if (!/\bgoogle\b/.test(t)) return ''
  return /\banuncio/.test(t) ? 'Anuncio' : 'Seo'
}

/**
 * True si el PRIMER mensaje del cliente menciona TikTok (enlace de WhatsApp
 * del perfil: "Vi sus videos en Tiktok…"). El PHP guarda el lead como
 * TIK TOK / WHATSAPP, código "SIN COD". Un código de anuncio (Meta) o un
 * origen Google tienen prioridad.
 */
export function origenTiktok(
  primerMensaje: string | null | undefined,
  codigoAnuncio: string | null | undefined = '',
): boolean {
  if ((codigoAnuncio ?? '').trim() || origenGoogle(primerMensaje)) return false
  return /\btik[\s_-]*tok\b/i.test(primerMensaje ?? '')
}

/** True si el número no es peruano (ni 9 dígitos ni 51 + 9 dígitos). Solo contexto para la IA. */
export function esNumeroExtranjero(phone: string | null | undefined): boolean {
  const digits = (phone ?? '').replace(/\D/g, '')
  return digits.length > 0 && celularNueveDigitos(digits) === null
}

/** Celular peruano en 9 dígitos sin el 51, o null si no lo es. */
export function celularNueveDigitos(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '')
  if (digits.length === 9) return digits
  if (digits.length === 11 && digits.startsWith('51')) return digits.slice(2)
  return null
}

/**
 * Celular que se envía al PHP: el peruano en 9 dígitos sin el 51; el
 * extranjero con todos sus dígitos internacionales, sin el + (9 a 15
 * dígitos; el PHP acepta 9 o más). null si tiene menos de 9 o más de 15.
 */
export function celularDerivacion(phone: string | null | undefined): string | null {
  const peruano = celularNueveDigitos(phone)
  if (peruano) return peruano
  const digits = (phone ?? '').replace(/\D/g, '')
  return digits.length >= 9 && digits.length <= 15 ? digits : null
}

/** True cuando el celular se deriva: lista vacía = todos; si no, solo los de la lista. */
export function debeDerivarCelular(
  phone: string | null | undefined,
  numerosPrueba: readonly string[] = NUMEROS_PRUEBA,
): boolean {
  const digits = (phone ?? '').replace(/\D/g, '')
  if (!digits) return false
  if (numerosPrueba.length === 0) return true
  const nueve = celularNueveDigitos(digits)
  return numerosPrueba.includes(digits) || (nueve !== null && numerosPrueba.includes(nueve))
}

/** Canales que se derivan al XLR8: WhatsApp, Messenger (Facebook) e Instagram. */
export const CANALES_DERIVABLES: readonly string[] = ['whatsapp', 'messenger', 'instagram']

/** Canal de Meta tal como lo recibe el PHP (`canal_social`). */
export type CanalSocialPhp = 'facebook' | 'instagram'

/** True si el canal se deriva (sin canal = WhatsApp). */
export function canalDerivable(channel: string | null | undefined): boolean {
  return CANALES_DERIVABLES.includes(channel ?? 'whatsapp')
}

/** `canal_social` para el PHP: 'facebook' (Messenger) o 'instagram'; null en WhatsApp u otro canal. */
export function canalSocialPhp(channel: string | null | undefined): CanalSocialPhp | null {
  if (channel === 'messenger') return 'facebook'
  if (channel === 'instagram') return 'instagram'
  return null
}

/** Contacto que lee la derivación. `contact_phone`: celular escrito en Facebook/Instagram (migración 086). */
export interface ContactoDerivacion {
  phone: string | null
  name: string | null
  contact_phone?: string | null
}

/**
 * Teléfono con el que se deriva: en WhatsApp el del contacto; en Facebook
 * e Instagram el celular que el cliente escribió (`contact_phone`), nunca
 * el id de Meta. null si no hay.
 */
export function telefonoDerivacion(
  channel: string | null | undefined,
  contact: ContactoDerivacion | null | undefined,
): string | null {
  if (!contact) return null
  const tel = canalSocialPhp(channel) ? contact.contact_phone : contact.phone
  return tel?.trim() || null
}

export interface DerivacionEnv {
  url?: string
  secret?: string
  linea?: string
}

export function derivacionEnv(): DerivacionEnv {
  return {
    url: process.env.DERIVAR_AUTO_URL,
    secret: process.env.DERIVAR_AUTO_SECRET,
    linea: process.env.XLR8_LINEA,
  }
}

function envListo(env: DerivacionEnv): env is DerivacionEnv & { url: string; secret: string } {
  return Boolean(env.url?.trim() && env.secret?.trim())
}

/** Línea configurada (XLR8_LINEA), o null. Nunca se asume una por defecto. */
function lineaDe(env: DerivacionEnv): string | null {
  return env.linea?.trim() || null
}

/** True cuando la derivación automática está configurada en la línea (URL, secreto y XLR8_LINEA). */
export function derivacionConfigurada(env: DerivacionEnv = derivacionEnv()): boolean {
  return envListo(env) && lineaDe(env) !== null
}

/**
 * Pura: true cuando derivarAuto intentaría derivar este número (variables
 * configuradas, línea definida, celular válido y permitido por el MODO
 * PRUEBA). Horario, cola y cupo no cuentan: esos casos igual se derivan
 * después. La usa el webhook antes de prometer la derivación.
 */
export function numeroSeDerivara(
  phone: string | null | undefined,
  env: DerivacionEnv = derivacionEnv(),
  numerosPrueba: readonly string[] = NUMEROS_PRUEBA,
): boolean {
  return (
    envListo(env) &&
    lineaDe(env) !== null &&
    celularDerivacion(phone) !== null &&
    debeDerivarCelular(phone, numerosPrueba)
  )
}

export interface ConversacionDerivacion {
  account_id: string
  channel: string | null
  contact_id: string
  assigned_agent_id?: string | null
  status?: string | null
  /** Cargada a la cola a mano (migración 096): el PHP recibe `historico: true`. */
  derivacion_historica?: boolean | null
  /** Clasificación guardada en un intento anterior (migración 096). */
  derivacion_clasificacion?: unknown
  /** Ya reclamada por la derivación automática (migración 088). */
  derivado_auto_at?: string | null
}

/** Conversación en cola con su hora de entrada (su turno). */
export interface ColaItem {
  id: string
  at: Date
}

/** Chat reclamado cuyo intento se cortó (p. ej. el servidor se reinició al actualizarse). */
export interface ChatCortado {
  id: string
  /** Su turno en la cola. */
  turno: Date
  /** `updated_at` tal como está guardado: si cambió, no se toca. */
  actualizadoAt: string
  agente: string | null
}

/** Acceso a datos que usa la derivación (inyectable en los tests). */
export interface DerivacionStore {
  loadConversation(id: string): Promise<ConversacionDerivacion | null>
  loadContact(id: string): Promise<ContactoDerivacion | null>
  /** Marca la conversación como derivada; false si ya lo estaba (o falla). */
  claim(conversationId: string, intento?: { turno: Date; agente: string | null }): Promise<boolean>
  /**
   * El intento terminó (con cualquier resultado): quita la marca "en curso"
   * que puso `claim` con su turno. Si el servidor se corta a mitad, la marca
   * queda y el barrido devuelve el chat a la cola (migración 110).
   */
  finalizarReclamo?(conversationId: string): Promise<void>
  /** Pone la marca "en curso" sin reclamar (alerta de un reclamo). */
  marcarEnCurso?(conversationId: string, turno: Date): Promise<void>
  /**
   * Con la marca "en curso" y sin cambios entre `desde` y `hasta`: su
   * intento no terminó. Sin asesor nuevo, o reclamos (alerta pendiente).
   */
  listCortadas?(desde: Date, hasta: Date, limit: number): Promise<ChatCortado[]>
  /** Devuelve a la cola un chat cortado, con su turno; false si ya cambió. */
  recuperarCortada?(chat: ChatCortado): Promise<boolean>
  /** ID del anuncio de Meta (click-to-WhatsApp) de la conversación, o ''. */
  loadAdId(conversationId: string): Promise<string>
  /** Texto del primer mensaje del cliente en la conversación, o ''. Sin implementar = ''. */
  loadPrimerMensaje?(conversationId: string): Promise<string>
  /** user_id del perfil con ese ID XLR8 en la cuenta, o null. */
  findAgentByXlr8(accountId: string, xlr8UserId: number): Promise<string | null>
  /**
   * True si el asesor asignado es el perfil "@" de los chats sin número
   * (lib/conversations/perfil-sin-numero): cuenta como sin asesor. Sin
   * implementar = nunca.
   */
  esPerfilSinNumero?(userId: string): Promise<boolean>
  /** Asigna la conversación; false si no se pudo. */
  assign(conversationId: string, userId: string): Promise<boolean>
  /** Agrega una línea a la nota interna del traspaso; no la repite si ya está. */
  appendNote(conversationId: string, line: string): Promise<void>
  /** Pone la conversación en cola (fuera de horario); false si ya estaba, ya se derivó o falla. */
  enqueue(conversationId: string, at: Date, agente: string | null): Promise<boolean>
  /**
   * Cupo lleno: deshace el reclamo (`derivado_auto_at = null`) y la deja
   * en cola con la hora `at`; false si falla.
   */
  requeue(conversationId: string, at: Date, agente: string | null): Promise<boolean>
  /** True si hay otra conversación en cola todavía derivable (pending/open). */
  hasPendingQueue(excludeConversationId: string): Promise<boolean>
  /** Guarda la clasificación para reutilizarla en los reintentos. */
  saveClasificacion(conversationId: string, clasificacion: Clasificacion): Promise<void>
  /**
   * Guarda la clasificación con la marca `espera_asesor` (espera cupo de
   * su mismo asesor): esa conversación no frena a las demás de la cola.
   */
  marcarEsperaAsesor?(conversationId: string, clasificacion: Clasificacion): Promise<void>
  /**
   * Enviada a ATC por número extranjero: guarda a qué usuario (atc_user)
   * para reabrirla si después confirma que es para Perú.
   */
  marcarAtcExtranjero?(conversationId: string, userId: string): Promise<void>
  /**
   * Extranjero en ATC que confirmó Perú: si sigue con ese usuario ATC,
   * la deja como lead y quita el reclamo (`derivado_auto_at = null`) para
   * derivarla de nuevo. false si ya no aplica u otro proceso la tomó.
   */
  reabrirAtcExtranjero?(conversationId: string, atcUser: string): Promise<boolean>
  /**
   * Extranjero sin confirmar Perú que quedó como alerta para la ATC:
   * marca `{ tipo: 'atc', motivo: 'extranjero', alerta: true }`.
   */
  marcarAlertaExtranjero?(conversationId: string): Promise<void>
  /**
   * Extranjero en alerta (sin asesor) que confirmó Perú: lo deja como lead
   * (peru) y quita el reclamo para derivarlo. false si ya no aplica.
   */
  reabrirAlertaExtranjero?(conversationId: string): Promise<boolean>
  /**
   * Extranjero en alerta (sin asesor) que dijo que NO está en Perú: lo deja
   * como ATC extranjero y quita el reclamo para derivarlo como lead ATC
   * normal. false si ya no aplica.
   */
  reabrirAlertaExtranjeroComoAtc?(conversationId: string): Promise<boolean>
  /**
   * Extranjero sin asesor que confirmó Perú: guarda la clasificación lead
   * solo si sigue sin reclamar (`derivado_auto_at` null). false si no.
   */
  marcarLeadSinReclamo?(conversationId: string): Promise<boolean>
  /**
   * Reclasificación (reclasificarAtcSiContenidoReal): marca la
   * clasificación ATC con `reclasificado: true` solo si sigue siendo ese
   * motivo y no se reclasificó antes. Atómico: true solo para quien la marca.
   */
  marcarReclasificacion?(conversationId: string, motivo: MotivoAtc): Promise<boolean>
  /**
   * Reclasificada como lead y avisada a la ATC (alerta 'reclasificado'):
   * marca `{ tipo: 'atc', motivo, reclasificado: true, alerta: 'reclasificado' }`.
   * El chat sigue con la ATC y reclamado.
   */
  marcarAlertaReclasificada?(conversationId: string, motivo: MotivoAtc): Promise<void>
  /** True si ese usuario ya escribió a mano en el chat. Sin implementar = nunca. */
  usuarioRespondio?(conversationId: string, userId: string): Promise<boolean>
  /** True si cualquier agente humano ya escribió a mano en el chat. Sin implementar = nunca. */
  humanoRespondio?(conversationId: string): Promise<boolean>
  /** Conversaciones en cola, la más antigua primero. */
  listQueue(limit: number): Promise<ColaItem[]>
  /**
   * Chats de WhatsApp sin asesor, que nunca se reclamaron ni están en
   * cola, con actividad desde `desde`: en traspaso (pending) o abiertos
   * con la IA y sin movimiento desde `quietoDesde`. Con su último
   * mensaje, para encolarlos con ese turno.
   */
  listSinCola?(desde: Date, limit: number, quietoDesde?: Date): Promise<ColaItem[]>
  /**
   * Saca de la cola y devuelve el asesor que tenía al encolar; null si
   * otro proceso ya la sacó (idempotencia). Con `turno` pone la marca "en
   * curso" a la vez.
   */
  dequeue(conversationId: string, turno?: Date): Promise<{ agente: string | null } | null>
  /**
   * True si es la conversación del simulador "Probar bot" (lib/modo-prueba):
   * nunca se deriva ni se llama al PHP. Sin implementar = nunca.
   */
  esPrueba?(conversationId: string): Promise<boolean>
  /** Deja la nota "[Prueba] Aquí se derivaría…" en el simulador. */
  notaPrueba?(conversationId: string, texto: string): Promise<void>
}

export type DerivacionResultado =
  | 'sin_env'
  | 'sin_linea'
  | 'en_cola'
  | 'ya_en_cola'
  | 'en_espera'
  | 'espera_asesor'
  | 'sin_conversacion'
  | 'no_whatsapp'
  | 'sin_celular'
  | 'no_es_prueba'
  | 'ya_derivada'
  | 'error_php'
  /** El PHP falló o no respondió: vuelve a la cola y se reintenta. */
  | 'reintento_php'
  | 'espera_atc'
  | 'rechazada'
  | 'asignada'
  | 'sin_usuario'
  | 'con_asesor'
  | 'alerta_atc'
  /** Conversación del simulador "Probar bot": no se deriva (lib/modo-prueba). */
  | 'modo_prueba'

interface RespuestaPhp {
  ok?: unknown
  asesor_id?: unknown
  asesor_nombre?: unknown
  motivo?: unknown
  /** Fecha (dd/mm/aaaa) del último registro del cliente en XLR8. */
  fecha_registro?: unknown
  /** El cliente ya tenía este asesor (regla de los 30 días). */
  cliente_de_asesor?: unknown
  /** Lead nuevo para su mismo asesor (30 días o más). */
  mismo_asesor?: unknown
}

/** Asesor de la respuesta del PHP: nombre para la nota y usuario del CRM. */
async function asesorDeRespuesta(
  store: DerivacionStore,
  accountId: string,
  body: RespuestaPhp,
): Promise<{ nombre: string; userId: string | null }> {
  const asesorId = Number(body.asesor_id)
  const asesorNombre = typeof body.asesor_nombre === 'string' ? body.asesor_nombre.trim() : ''
  const nombre = asesorNombre || (Number.isInteger(asesorId) ? `asesor ${asesorId}` : 'un asesor')
  const userId = Number.isInteger(asesorId) && asesorId > 0 ? await store.findAgentByXlr8(accountId, asesorId) : null
  return { nombre, userId }
}

function fechaRegistro(body: RespuestaPhp): string {
  return typeof body.fecha_registro === 'string' ? body.fecha_registro.trim() : ''
}

function tieneMarcaEsperaAsesor(valor: unknown): boolean {
  return !!valor && typeof valor === 'object' && (valor as { espera_asesor?: unknown }).espera_asesor === true
}

export interface DerivacionDeps {
  store: DerivacionStore
  env?: DerivacionEnv
  fetchFn?: typeof fetch
  /** Hora actual (inyectable en los tests). */
  now?: Date
  horario?: HorarioDerivacion
  /**
   * Clasificador lead/ATC; sin él, todo va como lead. Si lanza: número
   * peruano → lead (sin guardar); extranjero → alerta para la ATC.
   */
  clasificar?: ClasificadorDerivacion
  /**
   * Número extranjero: confirma si su pedido es para Perú antes de
   * derivarlo a un asesor. Sin él (o si falla) cuenta como 'error':
   * alerta para la ATC.
   */
  verificarPeru?: VerificadorPeru
  /**
   * Facebook/Instagram: resumen de lo que quiere el cliente para la
   * descripción del lead (solo OpenAI, sin precios). Sin él, va vacío.
   */
  resumir?: ResumidorPedido
  /** Solo para los tests: reemplaza NUMEROS_PRUEBA. */
  numerosPrueba?: readonly string[]
  /**
   * Cola: se llama justo antes de derivar cada chat (p. ej. enviar la
   * plantilla si la ventana de 24 h cerró). Sus errores se ignoran.
   */
  antesDeDerivar?: (conversationId: string) => Promise<void>
}

/** True si la clasificación guardada es un reclamo. */
function esReclamoGuardado(valor: unknown): boolean {
  return clasificacionGuardada(valor)?.motivo === 'reclamo'
}

/** Filtro PostgREST: el chat no está marcado como reclamo. */
const SIN_RECLAMO =
  'derivacion_clasificacion.is.null,derivacion_clasificacion->>motivo.is.null,derivacion_clasificacion->>motivo.neq.reclamo'

/** Opciones internas de derivarAuto. */
export interface DerivarOpciones {
  /** Viene de la cola: hora original de entrada (su turno si vuelve a esperar). */
  desdeCola?: { at: Date }
  /**
   * Viene del webhook (cualquier mensaje entrante): no toca chats que
   * ya tienen asesor, para no reasignar conversaciones atendidas. El
   * perfil "@" (chats sin número) cuenta como sin asesor.
   */
  soloSinAsesor?: boolean
}

/** Clasificación guardada en la conversación, o null si no hay o no es válida. */
export function clasificacionGuardada(valor: unknown): Clasificacion | null {
  if (!valor || typeof valor !== 'object') return null
  const { tipo, motivo, peru } = valor as { tipo?: unknown; motivo?: unknown; peru?: unknown }
  if (tipo === 'lead') return peru === true ? CLASIFICACION_LEAD_PERU : CLASIFICACION_LEAD
  if (tipo === 'atc' && typeof motivo === 'string' && Object.hasOwn(MOTIVO_ATC_TEXTO, motivo)) {
    return { tipo: 'atc', motivo: motivo as keyof typeof MOTIVO_ATC_TEXTO }
  }
  return null
}

/**
 * Clasifica. Sin clasificador: lead sin guardar (`confiable` false). Si
 * el clasificador falla: null (peruano → lead sin guardar; extranjero → alerta).
 */
async function clasificarSeguro(
  deps: DerivacionDeps,
  input: Parameters<ClasificadorDerivacion>[0],
): Promise<{ clasificacion: Clasificacion; confiable: boolean } | null> {
  if (!deps.clasificar) return { clasificacion: CLASIFICACION_LEAD, confiable: false }
  try {
    return { clasificacion: await deps.clasificar(input), confiable: true }
  } catch (err) {
    console.error(LOG, 'clasificación falló (peruano: lead; extranjero: alerta):', err instanceof Error ? err.message : err, {
      conversationId: input.conversationId,
    })
    return null
  }
}

/** Resultado de verificarPeru; sin verificador o si lanza, 'error' (OpenAI no respondió). */
async function verificarPeruSeguro(
  deps: DerivacionDeps,
  accountId: string,
  conversationId: string,
): Promise<ResultadoPeru> {
  if (!deps.verificarPeru) return 'error'
  try {
    return await deps.verificarPeru({ accountId, conversationId })
  } catch (err) {
    console.error(LOG, 'verificación de Perú falló:', err instanceof Error ? err.message : err, { conversationId })
    return 'error'
  }
}

/** Resumen del pedido (Facebook/Instagram); '' sin resumidor o si falla. */
async function resumirSeguro(deps: DerivacionDeps, accountId: string, conversationId: string): Promise<string> {
  if (!deps.resumir) return ''
  try {
    return (await deps.resumir({ accountId, conversationId })).trim()
  } catch (err) {
    console.error(LOG, 'resumen del pedido falló:', err instanceof Error ? err.message : err, { conversationId })
    return ''
  }
}

/** Extranjero que no confirmó Perú (OpenAI respondió): lead ATC normal. */
const CLASIFICACION_ATC_EXTRANJERO: Clasificacion = { tipo: 'atc', motivo: 'extranjero' }

/** Motivos ATC que no son un posible lead: van al usuario ATC aunque el número sea extranjero. */
const MOTIVOS_ATC_DIRECTO: readonly string[] = ['trabajo', 'spam', 'proveedor', 'otro_tema', 'reclamo']

/**
 * Cuando el PHP falla (XLR8 caído, HTTP 5xx/520, sin respuesta o respuesta
 * rara) el chat vuelve a la cola y se reintenta siempre, sin tope.
 * Reintentar es seguro: si el lead ya se creó, el PHP responde
 * `duplicado` y el chat va a ese asesor.
 */

/** Nota solo si ni siquiera se pudo volver a la cola (falla de la base). */
export const NOTA_ERROR_PHP = 'No se pudo derivar: el XLR8 no respondió. Derívalo a mano.'

/**
 * El PHP falló: vuelve a la cola al final (no frena a los demás) para la
 * próxima pasada.
 */
async function reintentarTrasErrorPhp(
  store: DerivacionStore,
  conversationId: string,
  agente: string | null,
  now: Date,
): Promise<DerivacionResultado> {
  if (!(await store.requeue(conversationId, now, agente).catch(() => false))) {
    console.error(LOG, 'el PHP falló y no se pudo volver a la cola; queda para derivación manual', { conversationId })
    await store.appendNote(conversationId, NOTA_ERROR_PHP)
    return 'error_php'
  }
  return 'reintento_php'
}

/** JSON que se envía a derivar_auto.php. */
export interface PeticionPhp {
  linea: string
  celular: string
  nombre: string
  codigo_anuncio: string
  conversation_id: string
  destino: 'ATC' | 'ASESOR'
  motivo_atc: string
  alerta?: MotivoAlerta
  historico: boolean
  origen_google: '' | 'Seo' | 'Anuncio'
  /** Solo WhatsApp que vino de TikTok: el PHP guarda el lead como TIK TOK / WHATSAPP, código "SIN COD". */
  origen_tiktok?: true
  espera_desde: string
  /** Solo Facebook/Instagram: el PHP guarda el lead como FACEBOOK|INSTAGRAM / Directo, código "SIN COD". */
  canal_social?: CanalSocialPhp
  /** Solo Facebook/Instagram: lo que quiere el cliente (descripción del lead). */
  resumen?: string
}

/**
 * Llama a derivar_auto.php. Lanza si la llamada falla (red o timeout).
 * 503 = PHP ocupado (cupo lleno) y 429 = el hosting limita las peticiones
 * (página HTML): ambos se devuelven como `{ ok: false, motivo: 'ocupado' }`.
 */
async function llamarPhpDerivar(
  url: string,
  secret: string,
  fetchFn: typeof fetch,
  peticion: PeticionPhp,
): Promise<{ status: number; ok: boolean; body: RespuestaPhp }> {
  const res = await fetchFn(url, {
    method: 'POST',
    // Mod_Security del hosting rechaza (406) un POST sin Content-Type
    // JSON o sin User-Agent propio.
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-Derivar-Secret': secret,
    },
    body: JSON.stringify(peticion),
    signal: AbortSignal.timeout(DERIVAR_TIMEOUT_MS),
    cache: 'no-store',
  })
  let body = ((await res.json().catch(() => null)) ?? {}) as RespuestaPhp
  if (res.status === 503 || res.status === 429) body = { ...body, ok: false, motivo: 'ocupado' }
  return { status: res.status, ok: res.ok, body }
}

/** Se conserva para los tests: ya no hay contador de reintentos. */
export function reiniciarReintentosPhp(): void {}

/**
 * Deriva la conversación al PHP si cumple todas las condiciones.
 * Fuera de horario la deja en cola (sin llamar al PHP).
 * Nunca lanza: cualquier error se registra y la conversación queda
 * para derivación manual.
 */
export async function derivarAuto(
  conversationId: string,
  deps: DerivacionDeps,
  opciones: DerivarOpciones = {},
): Promise<DerivacionResultado> {
  const env = deps.env ?? derivacionEnv()
  if (!envListo(env)) return 'sin_env'
  const linea = lineaDe(env)
  if (!linea) {
    console.error(LOG, 'falta XLR8_LINEA: no se deriva', { conversationId })
    return 'sin_linea'
  }
  const { store } = deps
  const now = deps.now ?? new Date()
  const fetchFn = deps.fetchFn ?? fetch
  let reclamada = false
  let fallo = false
  let agente: string | null = null
  try {
    const conv = await store.loadConversation(conversationId)
    if (!conv) return 'sin_conversacion'
    if (await store.esPrueba?.(conversationId)) {
      await store.notaPrueba?.(conversationId, NOTA_DERIVACION_AUTO)
      return 'modo_prueba'
    }
    agente = conv.assigned_agent_id ?? null
    // WhatsApp, Messenger e Instagram (TikTok y otros no se derivan).
    if (!canalDerivable(conv.channel)) return 'no_whatsapp'
    const canalSocial = canalSocialPhp(conv.channel)
    if (
      opciones.soloSinAsesor &&
      conv.assigned_agent_id &&
      !(await store.esPerfilSinNumero?.(conv.assigned_agent_id))
    ) {
      return 'con_asesor'
    }

    const contact = await store.loadContact(conv.contact_id)
    const telefono = telefonoDerivacion(conv.channel, contact)
    const celular = celularDerivacion(telefono)
    if (!celular) return 'sin_celular'
    // Un reclamo solo deja una alerta: vale también en una línea en prueba.
    if (!debeDerivarCelular(telefono, deps.numerosPrueba) && !esReclamoGuardado(conv.derivacion_clasificacion)) {
      return 'no_es_prueba'
    }

    // Fuera de horario: a la cola, sin llamar al PHP. El cron la deriva
    // al abrir el horario.
    if (!dentroDeHorario(now, deps.horario)) {
      if (!(await store.enqueue(conversationId, now, conv.assigned_agent_id ?? null))) return 'ya_en_cola'
      await store.appendNote(conversationId, NOTA_EN_COLA)
      return 'en_cola'
    }

    // Orden estricto: si ya hay conversaciones esperando en la cola, el
    // traspaso en vivo entra detrás de ellas (la cola las deriva en orden).
    if (!opciones.desdeCola && (await store.hasPendingQueue(conversationId))) {
      if (!(await store.enqueue(conversationId, now, conv.assigned_agent_id ?? null))) return 'ya_en_cola'
      await store.appendNote(conversationId, NOTA_EN_TURNO)
      return 'en_cola'
    }

    // Reclamada ANTES de llamar: una sola llamada por conversación,
    // aunque el PHP falle o dos traspasos coincidan.
    if (!(await store.claim(conversationId, { turno: opciones.desdeCola?.at ?? now, agente }))) return 'ya_derivada'
    reclamada = true

    // Facebook/Instagram: sin código de anuncio ni origen Google (el PHP
    // pone "SIN COD").
    const codigoAnuncio = canalSocial ? '' : await store.loadAdId(conversationId).catch(() => '')
    const primerMensaje = canalSocial ? '' : ((await store.loadPrimerMensaje?.(conversationId).catch(() => '')) ?? '')
    const extranjero = esNumeroExtranjero(telefono)
    // Reintento tras cupo lleno: reutiliza la clasificación guardada.
    let clasificacion: Clasificacion | null = clasificacionGuardada(conv.derivacion_clasificacion)
    // Alerta para la ATC en vez de derivar (el PHP no crea lead).
    let alerta: MotivoAlerta | null = null
    if (!clasificacion) {
      const r = await clasificarSeguro(deps, {
        accountId: conv.account_id,
        conversationId,
        numeroExtranjero: extranjero,
      })
      if (!r) {
        // La IA falló: el peruano va como lead (como antes) y el extranjero
        // como alerta. No se guarda: el reintento vuelve a clasificar.
        if (extranjero) alerta = 'extranjero'
        else clasificacion = CLASIFICACION_LEAD
      } else {
        clasificacion = r.clasificacion
        if (r.confiable) await store.saveClasificacion(conversationId, clasificacion).catch(() => undefined)
      }
    }
    // Número extranjero: a un asesor solo si confirmó que es para Perú.
    // Trabajo, spam, proveedor u otro tema siguen yendo al usuario ATC.
    const necesitaPeru =
      extranjero &&
      !!clasificacion &&
      (clasificacion.tipo === 'lead'
        ? clasificacion.peru !== true
        : !MOTIVOS_ATC_DIRECTO.includes(clasificacion.motivo))
    // OpenAI responde y no confirma Perú: lead ATC normal, sin alerta. La
    // alerta queda solo para cuando OpenAI no responde.
    if (!alerta && necesitaPeru) {
      const peru = await verificarPeruSeguro(deps, conv.account_id, conversationId)
      if (peru === 'peru') {
        clasificacion = CLASIFICACION_LEAD_PERU
        await store.saveClasificacion(conversationId, clasificacion).catch(() => undefined)
      } else if (peru === 'error') {
        alerta = 'extranjero'
      } else {
        clasificacion = CLASIFICACION_ATC_EXTRANJERO
      }
    }
    // Extranjero en alerta: si el PHP aún no conoce `alerta` y lo envía al
    // usuario ATC, queda marcado (atc_user) como antes.
    if (alerta === 'extranjero') clasificacion = { tipo: 'atc', motivo: 'extranjero' }
    // Reclamo: siempre alerta para la ATC, nunca un lead.
    if (clasificacion?.tipo === 'atc' && clasificacion.motivo === 'reclamo') alerta = 'reclamo'
    // El reclamo entró mientras se clasificaba (lib/ai/reclamo.ts): tampoco es venta.
    if (alerta !== 'reclamo' && esReclamoGuardado((await store.loadConversation(conversationId))?.derivacion_clasificacion)) {
      clasificacion = { tipo: 'atc', motivo: 'reclamo' }
      alerta = 'reclamo'
    }
    const motivoAtc = alerta
      ? MOTIVO_ALERTA_TEXTO[alerta]
      : clasificacion?.tipo === 'atc'
        ? MOTIVO_ATC_TEXTO[clasificacion.motivo]
        : ''
    // Facebook/Instagram: lo que quiere el cliente, para la descripción del
    // lead (también si queda como alerta: la ATC crea el lead con él).
    const resumen =
      canalSocial || alerta === 'reclamo' ? await resumirSeguro(deps, conv.account_id, conversationId) : ''
    let body: RespuestaPhp
    try {
      const res = await llamarPhpDerivar(env.url, env.secret, fetchFn, {
        linea,
        celular,
        nombre: contact?.name?.trim() ?? '',
        codigo_anuncio: codigoAnuncio,
        conversation_id: conversationId,
        destino: alerta || clasificacion?.tipo === 'atc' ? 'ATC' : 'ASESOR',
        motivo_atc: motivoAtc,
        // Pide al PHP una alerta para la ATC (alertas_derivacion.php) en
        // vez de crear el lead. Un PHP que no lo conoce lo envía al
        // usuario ATC (destino ATC): nunca a un asesor.
        ...(alerta ? { alerta } : {}),
        historico: conv.derivacion_historica === true,
        origen_google: origenGoogle(primerMensaje),
        ...(origenTiktok(primerMensaje, codigoAnuncio) ? { origen_tiktok: true as const } : {}),
        // Turno compartido con las hojas de leads (derivar_auto.php): desde
        // cuándo espera este chat (su hora de entrada a la cola, o ahora).
        espera_desde: (opciones.desdeCola?.at ?? now).toISOString(),
        ...(canalSocial ? { canal_social: canalSocial } : {}),
        ...(canalSocial || alerta === 'reclamo' ? { resumen } : {}),
      })
      body = res.body
      if (!res.ok && body.ok !== false) {
        console.error(LOG, `PHP respondió HTTP ${res.status}`, { conversationId })
        return await reintentarTrasErrorPhp(store, conversationId, conv.assigned_agent_id ?? null, now)
      }
    } catch (err) {
      console.error(LOG, 'falló la llamada al PHP:', err instanceof Error ? err.message : err, { conversationId })
      return await reintentarTrasErrorPhp(store, conversationId, conv.assigned_agent_id ?? null, now)
    }

    // `duplicado` con asesor_id: el lead ya tenía asesor en XLR8, se le
    // asigna igual. Cualquier otro ok:false queda para derivación manual.
    const duplicadoConAsesor = body.motivo === 'duplicado' && body.asesor_id != null && body.asesor_id !== ''

    // Cupo lleno: vuelve a la cola con su turno (la hora original si
    // venía de la cola; ahora si fue un traspaso en vivo).
    // Cliente de un asesor con el cupo lleno (regla de los 30 días): el
    // chat se le asigna ya y el lead de XLR8 espera en la cola hasta que
    // libere un cupo, sin frenar a las demás conversaciones.
    if (body.ok !== true && body.motivo === 'cupo_asesor') {
      const { nombre, userId } = await asesorDeRespuesta(store, conv.account_id, body)
      const asignado =
        !!userId && (conv.assigned_agent_id === userId || (await store.assign(conversationId, userId)))
      if (!asignado) {
        console.error(LOG, 'cupo de su asesor lleno y sin usuario del CRM para asignarle el chat', { conversationId })
        await store.appendNote(conversationId, `${notaEsperaAsesor(nombre)}. Sin usuario del CRM con ese ID XLR8.`)
        return 'sin_usuario'
      }
      if (clasificacion) await store.marcarEsperaAsesor?.(conversationId, clasificacion).catch(() => undefined)
      if (!(await store.requeue(conversationId, opciones.desdeCola?.at ?? now, userId))) {
        console.error(LOG, 'cupo de su asesor lleno y no se pudo volver a la cola; queda para derivación manual', {
          conversationId,
        })
        return 'rechazada'
      }
      await store.appendNote(conversationId, notaEsperaAsesor(nombre))
      return 'espera_asesor'
    }

    // Cliente de 30 días o más cuyo asesor está apagado en la derivación
    // automática: el PHP no crea lead y deja una alerta para la ATC. El
    // chat queda sin asignar con la nota; no vuelve a la cola.
    if (body.ok !== true && body.motivo === 'alerta_atc' && alerta) {
      // Alerta pedida por XLR9: el chat queda sin asignar y reclamado. El
      // extranjero queda marcado para reabrirlo si después confirma Perú.
      if (alerta === 'extranjero') await store.marcarAlertaExtranjero?.(conversationId).catch(() => undefined)
      await store.appendNote(conversationId, notaAlertaXlr9(alerta))
      return 'alerta_atc'
    }
    if (body.ok !== true && body.motivo === 'alerta_atc') {
      const { nombre } = await asesorDeRespuesta(store, conv.account_id, body)
      await store.appendNote(conversationId, notaAlertaAtc(nombre, fechaRegistro(body)))
      return 'alerta_atc'
    }

    if (body.ok !== true && typeof body.motivo === 'string' && MOTIVOS_EN_ESPERA.includes(body.motivo)) {
      // Ya no espera a su asesor (p. ej. dejó de estar ACTIVO): vuelve a
      // esperar en orden con las demás.
      if (clasificacion && tieneMarcaEsperaAsesor(conv.derivacion_clasificacion)) {
        await store.saveClasificacion(conversationId, clasificacion).catch(() => undefined)
      }
      const turno = opciones.desdeCola?.at ?? now
      if (!(await store.requeue(conversationId, turno, conv.assigned_agent_id ?? null))) {
        console.error(LOG, 'cupo lleno y no se pudo volver a la cola; queda para derivación manual', {
          conversationId,
        })
        return 'rechazada'
      }
      await store.appendNote(conversationId, NOTA_EN_ESPERA)
      return 'en_espera'
    }
    if (body.ok !== true && !duplicadoConAsesor) {
      const motivo = typeof body.motivo === 'string' ? body.motivo : 'sin motivo'
      console.error(LOG, 'PHP no derivó:', motivo, { conversationId })
      if (motivo === 'sin_alerta') await store.appendNote(conversationId, NOTA_RECLAMO_SIN_ALERTA)
      if (MOTIVOS_FINALES.includes(motivo)) return 'rechazada'
      // Sin ATC configurada: vuelve al final de la cola sin frenar a los
      // demás (la pasada sigue con el siguiente).
      if (motivo === 'sin_atc') {
        const r = await reintentarTrasErrorPhp(store, conversationId, conv.assigned_agent_id ?? null, now)
        return r === 'reintento_php' ? 'espera_atc' : r
      }
      // Su mismo asesor está en no derivación (reunión…) o inactivo: el
      // lead espera al final de la cola a que vuelva, sin frenar a los demás.
      if (motivo === 'asesor_ausente') {
        const r = await reintentarTrasErrorPhp(store, conversationId, conv.assigned_agent_id ?? null, now)
        if (r !== 'reintento_php') return r
        const { nombre } = await asesorDeRespuesta(store, conv.account_id, body)
        await store.appendNote(conversationId, notaAsesorAusente(nombre))
        return 'espera_atc'
      }
      // Respuesta rara (sin motivo, login, error): vuelve a la cola.
      return await reintentarTrasErrorPhp(store, conversationId, conv.assigned_agent_id ?? null, now)
    }

    const { nombre, userId } = await asesorDeRespuesta(store, conv.account_id, body)
    const fecha = fechaRegistro(body)

    const nota = motivoAtc
      ? `Derivado automáticamente a ATC (${motivoAtc})`
      : duplicadoConAsesor && body.cliente_de_asesor === true
        ? notaClienteRegistrado(nombre, fecha)
        : body.mismo_asesor === true
          ? `Derivado automáticamente a ${nombre} (XLR8): su cliente${fecha ? `, último registro el ${fecha}` : ''}`
          : `Derivado automáticamente a ${nombre} (XLR8)`
    if (userId && (await store.assign(conversationId, userId))) {
      await store.appendNote(conversationId, nota)
      if (clasificacion?.tipo === 'atc' && clasificacion.motivo === 'extranjero') {
        await store.marcarAtcExtranjero?.(conversationId, userId).catch(() => undefined)
      }
      return 'asignada'
    }
    console.error(LOG, `sin usuario del CRM con ID XLR8 ${String(body.asesor_id)}; queda sin asignar`, {
      conversationId,
    })
    await store.appendNote(
      conversationId,
      `${nota}. Sin usuario del CRM con ese ID XLR8: queda sin asignar.`,
    )
    return 'sin_usuario'
  } catch (err) {
    console.error(LOG, err instanceof Error ? err.message : err, { conversationId })
    fallo = true
    // Ya reclamada: no se queda fuera de la cola.
    if (reclamada) {
      return await reintentarTrasErrorPhp(store, conversationId, agente, now).catch(
        (): DerivacionResultado => 'error_php',
      )
    }
    return 'error_php'
  } finally {
    // Un fallo antes de reclamar conserva la marca: el barrido lo recupera.
    if (reclamada || (opciones.desdeCola && !fallo)) {
      await store.finalizarReclamo?.(conversationId).catch(() => undefined)
    }
  }
}

/** True si el error es por una columna que aún no existe (migración sin aplicar). */
function faltaColumna(error: { code?: string } | null): boolean {
  return error?.code === '42703' || error?.code === 'PGRST204'
}

/** Store real sobre Supabase (cliente service role). */
export function supabaseDerivacionStore(db: SupabaseClient): DerivacionStore {
  return {
    esPrueba: (id) => esConversacionPrueba(db, id),
    notaPrueba: (id, texto) => registrarNotaPrueba(db, id, texto),
    async loadConversation(id) {
      const base = 'account_id, channel, contact_id, assigned_agent_id, status'
      const full = await db
        .from('conversations')
        .select(`${base}, derivacion_historica, derivacion_clasificacion, derivado_auto_at`)
        .eq('id', id)
        .maybeSingle()
      if (!full.error) return (full.data as ConversacionDerivacion | null) ?? null
      // Sin la migración 096 las columnas nuevas no existen: sigue sin ellas.
      const { data, error } = await db.from('conversations').select(base).eq('id', id).maybeSingle()
      if (error) throw new Error(`conversación: ${error.message}`)
      return (data as ConversacionDerivacion | null) ?? null
    },
    async loadContact(id) {
      const full = await db.from('contacts').select('phone, name, contact_phone').eq('id', id).maybeSingle()
      if (!full.error) return (full.data as ContactoDerivacion | null) ?? null
      // Sin la migración 086 no existe contact_phone (línea sin Facebook/Instagram).
      const { data, error } = await db.from('contacts').select('phone, name').eq('id', id).maybeSingle()
      if (error) throw new Error(`contacto: ${error.message}`)
      return (data as ContactoDerivacion | null) ?? null
    },
    async claim(conversationId, intento) {
      const marcar = (cambios: Record<string, string | null>) =>
        db
          .from('conversations')
          .update({ derivado_auto_at: new Date().toISOString(), ...cambios })
          .eq('id', conversationId)
          .is('derivado_auto_at', null)
          .select('id')
      // Sale de la cola y guarda el asesor que tiene: así el barrido la
      // reconoce si el intento se corta (listCortadas).
      let { data, error } = await marcar(
        intento
          ? {
              derivacion_en_curso_at: intento.turno.toISOString(),
              derivacion_pendiente_at: null,
              derivacion_pendiente_agente: intento.agente,
            }
          : {},
      )
      // Sin la migración 110 no existe la marca "en curso": reclama como antes.
      if (faltaColumna(error)) ({ data, error } = await marcar({}))
      if (error) {
        // Sin la migración 088 la columna no existe: no deriva.
        console.error(LOG, 'no se pudo marcar la conversación:', error.message)
        return false
      }
      return (data ?? []).length > 0
    },
    async finalizarReclamo(conversationId) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_en_curso_at: null })
        .eq('id', conversationId)
        .not('derivacion_en_curso_at', 'is', null)
      if (error && !faltaColumna(error)) {
        console.error(LOG, 'no se pudo cerrar el intento:', error.message, { conversationId })
      }
    },
    async marcarEnCurso(conversationId, turno) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_en_curso_at: turno.toISOString() })
        .eq('id', conversationId)
      if (error && !faltaColumna(error)) {
        console.error(LOG, 'no se pudo marcar en curso:', error.message, { conversationId })
      }
    },
    async listCortadas(desde, hasta, limit) {
      const { data, error } = await db
        .from('conversations')
        .select('id, updated_at, derivacion_en_curso_at, assigned_agent_id, derivacion_pendiente_agente, derivacion_clasificacion')
        .not('derivacion_en_curso_at', 'is', null)
        .gte('updated_at', desde.toISOString())
        .lte('updated_at', hasta.toISOString())
        .is('derivacion_pendiente_at', null)
        .in('status', [...ESTADOS_DERIVABLES])
        .order('updated_at', { ascending: true })
        .limit(limit)
      if (error) {
        if (!faltaColumna(error)) console.error(LOG, 'cortadas: no se pudo leer:', error.message)
        return []
      }
      return (
        (data ?? []) as {
          id: string
          updated_at: string
          derivacion_en_curso_at: string
          assigned_agent_id: string | null
          derivacion_pendiente_agente: string | null
          derivacion_clasificacion: unknown
        }[]
      )
        // Con un asesor distinto al que tenía en la cola: ya lo tomó alguien.
        // Un reclamo se avisa a la ATC aunque el chat ya tenga asesor.
        .filter(
          (f) =>
            !f.assigned_agent_id ||
            f.assigned_agent_id === f.derivacion_pendiente_agente ||
            esReclamoGuardado(f.derivacion_clasificacion),
        )
        .map((f) => ({
          id: f.id,
          turno: new Date(f.derivacion_en_curso_at),
          actualizadoAt: f.updated_at,
          agente: f.assigned_agent_id,
        }))
    },
    async recuperarCortada({ id, turno, actualizadoAt, agente }) {
      const base = db
        .from('conversations')
        .update({
          derivado_auto_at: null,
          derivacion_en_curso_at: null,
          derivacion_pendiente_at: turno.toISOString(),
          derivacion_pendiente_agente: agente,
        })
        .eq('id', id)
        .eq('updated_at', actualizadoAt)
        .not('derivacion_en_curso_at', 'is', null)
        .is('derivacion_pendiente_at', null)
      const { data, error } = await (
        agente ? base.eq('assigned_agent_id', agente) : base.is('assigned_agent_id', null)
      ).select('id')
      if (error) {
        console.error(LOG, 'cortadas: no se pudo volver a la cola:', error.message, { conversationId: id })
        return false
      }
      return (data ?? []).length > 0
    },
    async loadAdId(conversationId) {
      const { data } = await db
        .from('conversation_referrals')
        .select('source_id')
        .eq('conversation_id', conversationId)
        .not('source_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      return ((data as { source_id?: string | null } | null)?.source_id ?? '').trim()
    },
    async loadPrimerMensaje(conversationId) {
      const { data } = await db
        .from('messages')
        .select('content_text')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle()
      return ((data as { content_text?: string | null } | null)?.content_text ?? '').trim()
    },
    async findAgentByXlr8(accountId, xlr8UserId) {
      const { data, error } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', accountId)
        .eq('xlr8_user_id', xlr8UserId)
        .limit(1)
        .maybeSingle()
      if (error) {
        console.error(LOG, 'búsqueda de usuario XLR8 falló:', error.message)
        return null
      }
      return (data as { user_id?: string } | null)?.user_id ?? null
    },
    esPerfilSinNumero(userId) {
      return esPerfilSinNumero(db, userId)
    },
    async assign(conversationId, userId) {
      if (!(await canAssignAgentToConversation(db, userId, conversationId))) return false
      const { error } = await db
        .from('conversations')
        .update({ assigned_agent_id: userId, updated_at: new Date().toISOString() })
        .eq('id', conversationId)
      if (error) {
        console.error(LOG, 'no se pudo asignar:', error.message)
        return false
      }
      return true
    },
    async appendNote(conversationId, line) {
      const { data } = await db
        .from('conversations')
        .select('ai_handoff_summary')
        .eq('id', conversationId)
        .maybeSingle()
      const current = ((data as { ai_handoff_summary?: string | null } | null)?.ai_handoff_summary ?? '').trim()
      if (current.includes(line)) return
      const { error } = await db
        .from('conversations')
        .update({ ai_handoff_summary: current ? `${current}\n${line}` : line })
        .eq('id', conversationId)
      if (error) console.error(LOG, 'no se pudo guardar la nota:', error.message)
    },
    async enqueue(conversationId, at, agente) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivacion_pendiente_at: at.toISOString(), derivacion_pendiente_agente: agente })
        .eq('id', conversationId)
        .is('derivado_auto_at', null)
        .is('derivacion_pendiente_at', null)
        .select('id')
      if (error) {
        // Sin la migración 089 la columna no existe: no queda en cola.
        console.error(LOG, 'no se pudo poner en cola:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async requeue(conversationId, at, agente) {
      const { data, error } = await db
        .from('conversations')
        .update({
          derivado_auto_at: null,
          derivacion_pendiente_at: at.toISOString(),
          derivacion_pendiente_agente: agente,
        })
        .eq('id', conversationId)
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo volver a poner en cola:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async hasPendingQueue(excludeConversationId) {
      const { data, error } = await db
        .from('conversations')
        .select('id')
        .not('derivacion_pendiente_at', 'is', null)
        .is('derivado_auto_at', null)
        .in('status', [...ESTADOS_DERIVABLES])
        // Las que esperan cupo de su mismo asesor no frenan a las demás.
        .is('derivacion_clasificacion->>espera_asesor', null)
        .neq('id', excludeConversationId)
        .limit(1)
      if (error) {
        // Ante la duda se deriva directo, como antes.
        console.error(LOG, 'no se pudo revisar la cola:', error.message)
        return false
      }
      return (data ?? []).length > 0
    },
    async marcarEsperaAsesor(conversationId, clasificacion) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: { ...clasificacion, espera_asesor: true } })
        .eq('id', conversationId)
        .or(SIN_RECLAMO)
      if (error) console.error(LOG, 'no se pudo marcar la espera de su asesor:', error.message, { conversationId })
    },
    async marcarAtcExtranjero(conversationId, userId) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: { tipo: 'atc', motivo: 'extranjero', atc_user: userId } })
        .eq('id', conversationId)
        .or(SIN_RECLAMO)
      if (error) console.error(LOG, 'no se pudo marcar el extranjero en ATC:', error.message, { conversationId })
    },
    async reabrirAtcExtranjero(conversationId, atcUser) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivado_auto_at: null, derivacion_clasificacion: CLASIFICACION_LEAD_PERU })
        .eq('id', conversationId)
        .eq('assigned_agent_id', atcUser)
        .eq('derivacion_clasificacion->>atc_user', atcUser)
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo reabrir el extranjero en ATC:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async marcarAlertaExtranjero(conversationId) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: { tipo: 'atc', motivo: 'extranjero', alerta: true } })
        .eq('id', conversationId)
        .or(SIN_RECLAMO)
      if (error) console.error(LOG, 'no se pudo marcar la alerta del extranjero:', error.message, { conversationId })
    },
    async reabrirAlertaExtranjero(conversationId) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivado_auto_at: null, derivacion_clasificacion: CLASIFICACION_LEAD_PERU })
        .eq('id', conversationId)
        .not('derivado_auto_at', 'is', null)
        .eq('derivacion_clasificacion->>alerta', 'true')
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo reabrir la alerta del extranjero:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async reabrirAlertaExtranjeroComoAtc(conversationId) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivado_auto_at: null, derivacion_clasificacion: CLASIFICACION_ATC_EXTRANJERO })
        .eq('id', conversationId)
        .not('derivado_auto_at', 'is', null)
        .eq('derivacion_clasificacion->>alerta', 'true')
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo pasar la alerta del extranjero a ATC:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async marcarLeadSinReclamo(conversationId) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: CLASIFICACION_LEAD_PERU })
        .eq('id', conversationId)
        .is('derivado_auto_at', null)
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo marcar el extranjero como lead:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async marcarReclasificacion(conversationId, motivo) {
      const { data, error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: { tipo: 'atc', motivo, reclasificado: true } })
        .eq('id', conversationId)
        .eq('derivacion_clasificacion->>tipo', 'atc')
        .eq('derivacion_clasificacion->>motivo', motivo)
        .is('derivacion_clasificacion->>reclasificado', null)
        .select('id')
      if (error) {
        console.error(LOG, 'no se pudo marcar la reclasificación:', error.message, { conversationId })
        return false
      }
      return (data ?? []).length > 0
    },
    async marcarAlertaReclasificada(conversationId, motivo) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: { tipo: 'atc', motivo, reclasificado: true, alerta: 'reclasificado' } })
        .eq('id', conversationId)
        .eq('derivacion_clasificacion->>tipo', 'atc')
      if (error) console.error(LOG, 'no se pudo marcar la alerta de reclasificación:', error.message, { conversationId })
    },
    usuarioRespondio(conversationId, userId) {
      return assignedAdvisorHasReplied(db, conversationId, userId)
    },
    humanoRespondio(conversationId) {
      return anyHumanHasReplied(db, conversationId)
    },
    async saveClasificacion(conversationId, clasificacion) {
      const { error } = await db
        .from('conversations')
        .update({ derivacion_clasificacion: clasificacion })
        .eq('id', conversationId)
        // Nunca pisa la marca de un reclamo (lib/ai/reclamo.ts).
        .or(SIN_RECLAMO)
      // Sin la migración 096 no se guarda: se reclasifica en el reintento.
      if (error) console.error(LOG, 'no se pudo guardar la clasificación:', error.message, { conversationId })
    },
    async listSinCola(desde, limit, quietoDesde) {
      const estados = quietoDesde
        ? `status.eq.pending,and(status.eq.open,last_message_at.lt.${quietoDesde.toISOString()})`
        : 'status.eq.pending'
      const { data, error } = await db
        .from('conversations')
        .select('id, last_message_at')
        .eq('channel', 'whatsapp')
        .or(estados)
        .is('assigned_agent_id', null)
        .is('derivado_auto_at', null)
        .is('derivacion_pendiente_at', null)
        .gte('last_message_at', desde.toISOString())
        .order('last_message_at', { ascending: true })
        .limit(limit)
      if (error) {
        console.error(LOG, 'barrido: no se pudo leer:', error.message)
        return []
      }
      return ((data ?? []) as { id: string; last_message_at: string | null }[]).map((r) => ({
        id: r.id,
        at: r.last_message_at ? new Date(r.last_message_at) : new Date(),
      }))
    },
    async listQueue(limit) {
      const { data, error } = await db
        .from('conversations')
        .select('id, derivacion_pendiente_at')
        .not('derivacion_pendiente_at', 'is', null)
        .is('derivado_auto_at', null)
        .order('derivacion_pendiente_at', { ascending: true })
        .limit(limit)
      if (error) {
        console.error(LOG, 'no se pudo leer la cola:', error.message)
        return []
      }
      return ((data ?? []) as { id: string; derivacion_pendiente_at: string }[]).map((r) => ({
        id: r.id,
        at: new Date(r.derivacion_pendiente_at),
      }))
    },
    async dequeue(conversationId, turno) {
      const sacar = (cambios: Record<string, string>) =>
        db
          .from('conversations')
          // derivacion_pendiente_agente no se borra: RETURNING devuelve el
          // asesor que tenía al encolar (se sobrescribe al volver a encolar).
          .update({ derivacion_pendiente_at: null, ...cambios })
          .eq('id', conversationId)
          .not('derivacion_pendiente_at', 'is', null)
          .select('derivacion_pendiente_agente')
      let { data, error } = await sacar(turno ? { derivacion_en_curso_at: turno.toISOString() } : {})
      // Sin la migración 110 no existe la marca "en curso".
      if (faltaColumna(error)) ({ data, error } = await sacar({}))
      if (error) {
        console.error(LOG, 'no se pudo sacar de la cola:', error.message, { conversationId })
        return null
      }
      const row = ((data ?? []) as { derivacion_pendiente_agente?: string | null }[])[0]
      return row ? { agente: row.derivacion_pendiente_agente ?? null } : null
    },
  }
}

export interface ColaResultado {
  /** Pasadas a derivarAuto. */
  derivadas: number
  /** Sacadas sin derivar: ya tomadas por un asesor, cerradas o inexistentes. */
  descartadas: number
  /** Devueltas a la cola por cupo lleno (corta la pasada) o por cupo de su asesor (no la corta). */
  enEspera: number
}

/**
 * Procesa la cola de fuera de horario, la más antigua primero. Solo
 * dentro de horario y con las variables completas; si no, la cola queda
 * intacta. Cada conversación se saca de la cola al reclamarla
 * (`dequeue`): dos pasadas simultáneas no la derivan dos veces. Si el
 * asesor asignado cambió desde que se encoló (alguien la tomó en el
 * CRM) o ya no está pending/open, sale sin derivar. Si el PHP responde
 * cupo lleno, la conversación vuelve a la cola con su hora original y
 * la pasada se corta.
 * Nunca lanza.
 */
export async function procesarColaDerivacion(deps: DerivacionDeps & { limite?: number }): Promise<ColaResultado> {
  const res: ColaResultado = { derivadas: 0, descartadas: 0, enEspera: 0 }
  const env = deps.env ?? derivacionEnv()
  const now = deps.now ?? new Date()
  if (!envListo(env) || !dentroDeHorario(now, deps.horario)) return res
  const { store } = deps
  try {
    const items = await store.listQueue(deps.limite ?? COLA_LIMITE_POR_PASADA)
    if (!items.length) return res
    if (!lineaDe(env)) {
      console.error(LOG, `falta XLR8_LINEA: ${items.length} conversación(es) siguen en cola sin derivar`)
      return res
    }
    for (const { id, at } of items) {
      try {
        const sacada = await store.dequeue(id, at)
        if (!sacada) continue
        const conv = await store.loadConversation(id)
        // El traspaso puede haberla asignado ya (handoffAgentId / assignTo):
        // solo se descarta si el asesor cambió DESPUÉS de encolar.
        const asesorCambio = (conv?.assigned_agent_id ?? null) !== sacada.agente
        if (!conv || asesorCambio || !ESTADOS_DERIVABLES.includes(conv.status ?? '')) {
          res.descartadas++
          await store.finalizarReclamo?.(id).catch(() => undefined)
          continue
        }
        if (deps.antesDeDerivar) await deps.antesDeDerivar(id).catch(() => undefined)
        const r = await derivarAuto(id, { ...deps, env, now }, { desdeCola: { at } })
        if (r === 'en_espera') {
          // Cupo lleno: las siguientes también fallarían. Se reintenta en
          // la próxima pasada, la más antigua primero.
          res.enEspera++
          break
        }
        if (r === 'reintento_php') {
          // El XLR8 no responde: las siguientes también fallarían. Vuelve a
          // intentarse en la próxima pasada (quedó al final de la cola).
          res.enEspera++
          break
        }
        if (r === 'espera_atc') {
          // Sin ATC configurada: volvió al final; las demás siguen.
          res.enEspera++
          continue
        }
        if (r === 'espera_asesor') {
          // Espera cupo de su mismo asesor: las demás siguen.
          res.enEspera++
          continue
        }
        res.derivadas++
      } catch (err) {
        console.error(LOG, 'cola:', err instanceof Error ? err.message : err, { conversationId: id })
      }
    }
  } catch (err) {
    console.error(LOG, 'cola:', err instanceof Error ? err.message : err)
  }
  return res
}

let colaEnCurso = false

/** Barrido: días hacia atrás y cada cuánto corre. */
export const BARRIDO_DIAS = 7
/** Chats abiertos con la IA sin asesor: se derivan tras estas horas sin movimiento. */
export const BARRIDO_QUIETO_HORAS = 2
const BARRIDO_CADA_MS = 10 * 60_000
let ultimoBarrido = 0

/**
 * Barrido: chats sin asesor que nunca entraron a la cola se encolan con
 * su hora, para que ninguno quede sin derivar: en traspaso (p. ej.
 * llegaron antes de activar la derivación) o abiertos con la IA y sin
 * movimiento hace BARRIDO_QUIETO_HORAS (el cliente no terminó el flujo).
 * Devuelve cuántos encoló. Nunca lanza.
 */
export async function barrerSinCola(store: DerivacionStore, now: Date): Promise<number> {
  if (!store.listSinCola) return 0
  let n = 0
  try {
    const items = await store.listSinCola(
      new Date(now.getTime() - BARRIDO_DIAS * 24 * 60 * 60_000),
      100,
      new Date(now.getTime() - BARRIDO_QUIETO_HORAS * 60 * 60_000),
    )
    for (const { id, at } of items) {
      // El chat del simulador "Probar bot" nunca entra a la cola.
      if (await store.esPrueba?.(id)) continue
      if (await store.enqueue(id, at, null).catch(() => false)) n++
    }
    if (n) console.log(LOG, `barrido: ${n} chat(s) sin asesor vuelven a la cola`)
  } catch (err) {
    console.error(LOG, 'barrido:', err instanceof Error ? err.message : err)
  }
  return n
}

/** Un intento sin terminar y sin cambios en este tiempo se cortó (una derivación normal tarda segundos). */
export const CORTADA_TRAS_MS = 5 * 60_000
/** Una semana: cubre los feriados largos, en que la cola no corre. */
const CORTADA_VENTANA_MS = 7 * 24 * 60 * 60_000

/**
 * Chats sacados de la cola o reclamados cuyo intento se cortó a mitad (el servidor se reinició
 * al actualizarse): vuelven a la cola con su turno. Si el PHP alcanzó a
 * crear el lead, en el reintento reconoce el celular y no crea otro.
 * Devuelve cuántos recuperó. Nunca lanza.
 */
export async function recuperarCortadas(store: DerivacionStore, now: Date): Promise<number> {
  if (!store.listCortadas || !store.recuperarCortada) return 0
  let n = 0
  try {
    const chats = await store.listCortadas(
      new Date(now.getTime() - CORTADA_VENTANA_MS),
      new Date(now.getTime() - CORTADA_TRAS_MS),
      100,
    )
    for (const chat of chats) {
      if (await store.recuperarCortada(chat).catch(() => false)) n++
    }
    if (n) console.log(LOG, `cortadas: ${n} chat(s) vuelven a la cola`)
  } catch (err) {
    console.error(LOG, 'cortadas:', err instanceof Error ? err.message : err)
  }
  return n
}

/**
 * Enganche del cron de flujos (cada minuto): procesa la cola si hay
 * variables, es horario y no hay otra pasada en curso. Nunca lanza.
 */
export async function runColaDerivacionSiToca(
  db: SupabaseClient,
  now: Date = new Date(),
  antesDeDerivar?: (conversationId: string) => Promise<void>,
): Promise<void> {
  if (colaEnCurso || !envListo(derivacionEnv()) || !dentroDeHorario(now)) return
  colaEnCurso = true
  try {
    const store = supabaseDerivacionStore(db)
    await recuperarCortadas(store, now)
    if (now.getTime() - ultimoBarrido >= BARRIDO_CADA_MS) {
      ultimoBarrido = now.getTime()
      await barrerSinCola(store, now)
    }
    await procesarColaDerivacion({
      store,
      now,
      clasificar: clasificadorOpenAi(db),
      verificarPeru: verificadorPeruOpenAi(db),
      resumir: resumidorPedidoOpenAi(db),
      antesDeDerivar,
    })
  } catch (err) {
    console.error(LOG, err)
  } finally {
    colaEnCurso = false
  }
}

/** Nota cuando un número extranjero confirma que su pedido es para Perú. */
export const NOTA_EXTRANJERO_PERU = 'El cliente confirmó que su pedido es para Perú: se deriva a un asesor'

/** Usuario ATC al que se envió por ser extranjero (marcarAtcExtranjero), o null. */
export function atcExtranjeroDe(valor: unknown): string | null {
  if (!valor || typeof valor !== 'object') return null
  const { tipo, motivo, atc_user } = valor as { tipo?: unknown; motivo?: unknown; atc_user?: unknown }
  return tipo === 'atc' && motivo === 'extranjero' && typeof atc_user === 'string' && atc_user ? atc_user : null
}

/** True si el chat quedó como alerta para la ATC por ser extranjero sin confirmar Perú. */
export function alertaExtranjeroDe(valor: unknown): boolean {
  if (!valor || typeof valor !== 'object') return false
  const { tipo, motivo, alerta } = valor as { tipo?: unknown; motivo?: unknown; alerta?: unknown }
  return tipo === 'atc' && motivo === 'extranjero' && alerta === true
}

export type ExtranjeroResultado = DerivacionResultado | 'no_aplica' | 'sin_confirmar'

/**
 * Número extranjero (en cada mensaje del cliente): si no tiene asesor, o
 * la derivación lo envió a ATC por ser extranjero y sigue con ATC, la IA
 * revisa si ya confirmó que su pedido es para Perú. Si confirma, se
 * deriva ya como lead (sin esperar al traspaso); el de ATC se reabre y
 * pasa a un asesor. Nunca lanza.
 */
export async function derivarExtranjeroSiParaPeru(
  conversationId: string,
  deps: DerivacionDeps & { verificarPeru: VerificadorPeru },
): Promise<ExtranjeroResultado> {
  const env = deps.env ?? derivacionEnv()
  if (!envListo(env) || !lineaDe(env)) return 'no_aplica'
  const { store } = deps
  try {
    const conv = await store.loadConversation(conversationId)
    if (!conv || !canalDerivable(conv.channel)) return 'no_aplica'
    if (await store.esPrueba?.(conversationId)) {
      await store.notaPrueba?.(conversationId, NOTA_DERIVACION_EXTRANJERO)
      return 'no_aplica'
    }
    const contact = await store.loadContact(conv.contact_id)
    const telefono = telefonoDerivacion(conv.channel, contact)
    if (!esNumeroExtranjero(telefono) || !celularDerivacion(telefono)) return 'no_aplica'
    if (!debeDerivarCelular(telefono, deps.numerosPrueba)) return 'no_aplica'
    // Ya decidido como lead (va o irá a un asesor): nada que revisar.
    if (clasificacionGuardada(conv.derivacion_clasificacion)?.tipo === 'lead') return 'no_aplica'
    const atcUser = atcExtranjeroDe(conv.derivacion_clasificacion)
    const enAtc = !!conv.derivado_auto_at && !!atcUser && conv.assigned_agent_id === atcUser
    // Alerta para la ATC (sin asesor): si la ATC ya lo asignó, no aplica.
    const enAlerta =
      !enAtc &&
      !!conv.derivado_auto_at &&
      alertaExtranjeroDe(conv.derivacion_clasificacion) &&
      (!conv.assigned_agent_id || !!(await store.esPerfilSinNumero?.(conv.assigned_agent_id)))
    if ((enAtc || enAlerta) && conv.status === 'closed') return 'no_aplica'
    if (!enAtc && !enAlerta) {
      if (conv.derivado_auto_at) return 'no_aplica'
      if (conv.assigned_agent_id && !(await store.esPerfilSinNumero?.(conv.assigned_agent_id))) return 'no_aplica'
    }
    if ((await deps.verificarPeru({ accountId: conv.account_id, conversationId })) !== 'peru') return 'sin_confirmar'
    let r: DerivacionResultado
    if (enAtc && atcUser) {
      // Atómico: si dos mensajes llegan juntos, solo uno la reabre.
      if (!(await store.reabrirAtcExtranjero?.(conversationId, atcUser))) return 'no_aplica'
      r = await derivarAuto(conversationId, deps)
    } else if (enAlerta) {
      // Atómico, igual que el de ATC. La alerta de XLR8 sigue PENDIENTE:
      // la ATC la descarta (el chat ya va a un asesor).
      if (!(await store.reabrirAlertaExtranjero?.(conversationId))) return 'no_aplica'
      r = await derivarAuto(conversationId, deps, { soloSinAsesor: true })
    } else {
      // Solo si nadie la reclamó entretanto (p. ej. el traspaso del mismo
      // mensaje ya la envió a ATC): no pisa la marca atc_user.
      if (store.marcarLeadSinReclamo) {
        if (!(await store.marcarLeadSinReclamo(conversationId))) return 'no_aplica'
      } else {
        await store.saveClasificacion(conversationId, CLASIFICACION_LEAD_PERU).catch(() => undefined)
      }
      r = await derivarAuto(conversationId, deps, { soloSinAsesor: true })
    }
    if (r === 'asignada' || r === 'en_cola' || r === 'espera_asesor') {
      await store.appendNote(conversationId, NOTA_EXTRANJERO_PERU)
    }
    return r
  } catch (err) {
    console.error(LOG, 'extranjero:', err instanceof Error ? err.message : err, { conversationId })
    return 'error_php'
  }
}

/**
 * Extranjero que dijo que NO está en Perú (lib/extranjero-fuera-peru.ts):
 * va como lead ATC normal (destino ATC, sin alerta). Si ya tenía una
 * alerta 'extranjero' (OpenAI no respondió antes), se reabre como ATC; el
 * PHP cierra esa alerta pendiente al crear el lead. Un chat ya derivado de
 * otra forma no se toca (una sola derivación por conversación). Nunca lanza.
 */
export async function derivarExtranjeroFueraDePeru(
  conversationId: string,
  deps: DerivacionDeps,
): Promise<DerivacionResultado | 'no_aplica'> {
  const { store } = deps
  try {
    const conv = await store.loadConversation(conversationId)
    if (!conv) return 'no_aplica'
    if (await store.esPrueba?.(conversationId)) {
      await store.notaPrueba?.(conversationId, NOTA_DERIVACION_FUERA_PERU)
      return 'modo_prueba'
    }
    if (conv.derivado_auto_at) {
      if (!alertaExtranjeroDe(conv.derivacion_clasificacion)) return 'no_aplica'
      if (!(await store.reabrirAlertaExtranjeroComoAtc?.(conversationId))) return 'no_aplica'
    } else {
      await store.saveClasificacion(conversationId, CLASIFICACION_ATC_EXTRANJERO).catch(() => undefined)
    }
    // El verificador ya dijo 'fuera_de_peru': no se vuelve a llamar a OpenAI.
    return await derivarAuto(
      conversationId,
      { ...deps, verificarPeru: async () => 'fuera_de_peru' as const },
      { soloSinAsesor: true },
    )
  } catch (err) {
    console.error(LOG, 'extranjero fuera de Perú:', err instanceof Error ? err.message : err, { conversationId })
    return 'error_php'
  }
}

/** Enganche del webhook: deriva en segundo plano al extranjero que dijo que no está en Perú. */
export function programarDerivacionExtranjeroFueraDePeru(db: SupabaseClient, conversationId: string): void {
  if (!envListo(derivacionEnv())) return
  if (enModoPrueba()) {
    void registrarNotaPrueba(db, conversationId, NOTA_DERIVACION_FUERA_PERU)
    return
  }
  const task = () =>
    derivarExtranjeroFueraDePeru(conversationId, {
      store: supabaseDerivacionStore(db),
      clasificar: clasificadorOpenAi(db),
      resumir: resumidorPedidoOpenAi(db),
    }).then(
      () => undefined,
      (err: unknown) => console.error(LOG, err),
    )
  try {
    after(task)
  } catch {
    void task()
  }
}

/** Enganche del webhook para números extranjeros (en segundo plano, como programarDerivacionAuto). */
export function programarDerivacionExtranjero(db: SupabaseClient, conversationId: string): void {
  if (!envListo(derivacionEnv())) return
  if (enModoPrueba()) {
    void registrarNotaPrueba(db, conversationId, NOTA_DERIVACION_EXTRANJERO)
    return
  }
  const task = () =>
    derivarExtranjeroSiParaPeru(conversationId, {
      store: supabaseDerivacionStore(db),
      clasificar: clasificadorOpenAi(db),
      verificarPeru: verificadorPeruOpenAi(db),
      resumir: resumidorPedidoOpenAi(db),
    }).then(
      () => undefined,
      (err: unknown) => console.error(LOG, err),
    )
  try {
    after(task)
  } catch {
    void task()
  }
}

/** Nota si el PHP no dejó la alerta del reclamo. */
export const NOTA_RECLAMO_SIN_ALERTA = 'Reclamo: no se pudo avisar a ATC en Alertas derivación; avísale a mano'

/**
 * Reclamo (lib/ai/reclamo.ts): deja la alerta 'reclamo' para la ATC en
 * XLR8, a cualquier hora y también si el chat ya se derivó antes; no crea
 * lead ni cambia de asesor. El chat queda reclamado y fuera de la cola
 * para que no se derive como venta. Se puede repetir: el PHP actualiza la
 * alerta pendiente del mismo celular. Nunca lanza.
 */
export async function alertarReclamoAtc(
  db: SupabaseClient,
  conversationId: string,
  resumen: string,
  deps: { store?: DerivacionStore; env?: DerivacionEnv; fetchFn?: typeof fetch; now?: Date } = {},
): Promise<'alerta_atc' | 'no_aplica' | 'error_php'> {
  const env = deps.env ?? derivacionEnv()
  const linea = envListo(env) ? lineaDe(env) : null
  if (!envListo(env) || !linea) return 'no_aplica'
  const store = deps.store ?? supabaseDerivacionStore(db)
  let marcada = false
  try {
    const conv = await store.loadConversation(conversationId)
    if (!conv || !canalDerivable(conv.channel)) return 'no_aplica'
    const contact = await store.loadContact(conv.contact_id)
    const celular = celularDerivacion(telefonoDerivacion(conv.channel, contact))
    if (!celular) return 'no_aplica'
    const now = deps.now ?? new Date()
    // Si el servidor se corta antes de avisar, el barrido lo reintenta.
    await store.marcarEnCurso?.(conversationId, now)
    marcada = true
    await store.dequeue(conversationId)
    await store.claim(conversationId)
    const canalSocial = canalSocialPhp(conv.channel)
    let motivo: unknown = null
    try {
      const res = await llamarPhpDerivar(env.url, env.secret, deps.fetchFn ?? fetch, {
        linea,
        celular,
        nombre: contact?.name?.trim() ?? '',
        codigo_anuncio: '',
        conversation_id: conversationId,
        destino: 'ATC',
        motivo_atc: MOTIVO_ALERTA_TEXTO.reclamo,
        alerta: 'reclamo',
        historico: false,
        origen_google: '',
        espera_desde: now.toISOString(),
        ...(canalSocial ? { canal_social: canalSocial } : {}),
        resumen,
      })
      motivo = res.body.ok === true ? null : res.body.motivo
    } catch (err) {
      console.error(LOG, 'reclamo: falló la llamada al PHP:', err instanceof Error ? err.message : err, { conversationId })
    }
    if (motivo === 'alerta_atc') {
      await store.appendNote(conversationId, notaAlertaXlr9('reclamo'))
      return 'alerta_atc'
    }
    console.error(LOG, 'reclamo: el PHP no dejó la alerta:', motivo, { conversationId })
    // La cola lo reintenta con la clasificación guardada ('reclamo').
    if (motivo === 'sin_alerta' || !(await store.requeue(conversationId, now, conv.assigned_agent_id ?? null))) {
      await store.appendNote(conversationId, NOTA_RECLAMO_SIN_ALERTA)
    }
    return 'error_php'
  } catch (err) {
    console.error(LOG, 'reclamo:', err instanceof Error ? err.message : err, { conversationId })
    return 'error_php'
  } finally {
    if (marcada) await store.finalizarReclamo?.(conversationId).catch(() => undefined)
  }
}

/**
 * Punto de enganche del traspaso: programa la derivación en segundo
 * plano (`after()`, anidado dentro del `after()` del webhook o del
 * cron) para no retrasar al bot. Sin las variables de entorno no hace
 * nada. Fuera de un request (tests, scripts) corre suelta.
 */
export function programarDerivacionAuto(
  db: SupabaseClient,
  conversationId: string,
  opciones: DerivarOpciones = {},
): void {
  if (!envListo(derivacionEnv())) return
  if (enModoPrueba()) {
    void registrarNotaPrueba(db, conversationId, NOTA_DERIVACION_AUTO)
    return
  }
  const task = () =>
    derivarAuto(
      conversationId,
      {
        store: supabaseDerivacionStore(db),
        clasificar: clasificadorOpenAi(db),
        verificarPeru: verificadorPeruOpenAi(db),
        resumir: resumidorPedidoOpenAi(db),
      },
      opciones,
    ).then(
      () => undefined,
      (err: unknown) => console.error(LOG, err),
    )
  try {
    after(task)
  } catch {
    void task()
  }
}

// ============================================================
// Reclasificación tras ATC (spam u otro tema): si el chat se derivó
// automáticamente a ATC con motivo spam u otro_tema y, dentro de los
// siguientes RECLASIFICAR_VENTANA_MS, el cliente manda contenido real
// (texto, o un audio con transcripción válida), se vuelve a clasificar
// UNA sola vez con toda la conversación. Si ahora es lead, NO se deriva ni
// se le quita a la ATC: se le avisa como alerta 'reclasificado' en
// "Alertas derivación" de XLR8 (derivar_auto.php, igual que 'extranjero')
// y la ATC decide a qué asesor derivarlo. Sin mensajes al cliente.
//
// Guard idempotente sin migración: `derivacion_clasificacion` pasa a
// `{ tipo: 'atc', motivo, reclasificado: true }` de forma atómica antes
// de llamar a la IA (marcarReclasificacion); un segundo mensaje ya no
// entra. Con la alerta enviada se agrega `alerta: 'reclasificado'`.
// ============================================================

/** Ventana desde la derivación a ATC en la que se reclasifica. */
export const RECLASIFICAR_VENTANA_MS = 30 * 60_000

/** Motivos ATC que se pueden reclasificar (los que suelen salir de audios vacíos o mensajes sueltos). */
export const MOTIVOS_RECLASIFICABLES: readonly MotivoAtc[] = ['spam', 'otro_tema']

/** Nota interna cuando la reclasificación sale lead y se avisó a la ATC. */
export const NOTA_RECLASIFICADA = 'El cliente envió un pedido real: se avisó a ATC en Alertas derivación'

/** Nota interna si la reclasificación sale lead pero el PHP no dejó la alerta. */
export const NOTA_RECLASIFICADA_SIN_ALERTA =
  'El cliente envió un pedido real, pero no se pudo avisar a ATC en Alertas derivación: revísalo y derívalo a mano'

/** Motivo ATC reclasificable de la clasificación guardada, o null (otro motivo, lead o ya reclasificada). */
export function motivoReclasificable(valor: unknown): MotivoAtc | null {
  if (!valor || typeof valor !== 'object') return null
  const { tipo, motivo, reclasificado } = valor as { tipo?: unknown; motivo?: unknown; reclasificado?: unknown }
  if (tipo !== 'atc' || reclasificado === true) return null
  return MOTIVOS_RECLASIFICABLES.includes(motivo as MotivoAtc) ? (motivo as MotivoAtc) : null
}

export type ReclasificacionResultado = DerivacionResultado | 'no_aplica' | 'sin_contenido' | 'sigue_atc'

/** La ATC (o cualquier agente humano) ya escribió a mano: el chat queda con ella. */
async function atcYaRespondio(store: DerivacionStore, conversationId: string, atcUser: string): Promise<boolean> {
  if (await store.humanoRespondio?.(conversationId)) return true
  return (await store.usuarioRespondio?.(conversationId, atcUser)) === true
}

/**
 * En cada mensaje del cliente. `contenidoReal` dice si ESTE mensaje trae
 * contenido (se llama solo si el chat califica, así no transcribe de
 * más). Nunca lanza ni reintenta: si el PHP falla queda una nota para la ATC.
 */
export async function reclasificarAtcSiContenidoReal(
  conversationId: string,
  deps: DerivacionDeps & { contenidoReal: () => Promise<boolean> },
): Promise<ReclasificacionResultado> {
  const env = deps.env ?? derivacionEnv()
  if (!envListo(env)) return 'no_aplica'
  const linea = lineaDe(env)
  if (!linea) return 'no_aplica'
  const { store } = deps
  const now = deps.now ?? new Date()
  const fetchFn = deps.fetchFn ?? fetch
  try {
    const conv = await store.loadConversation(conversationId)
    if (!conv || !canalDerivable(conv.channel) || conv.status === 'closed') return 'no_aplica'
    if (await store.esPrueba?.(conversationId)) {
      await store.notaPrueba?.(conversationId, NOTA_RECLASIFICACION)
      return 'no_aplica'
    }
    const motivo = motivoReclasificable(conv.derivacion_clasificacion)
    if (!motivo || !conv.derivado_auto_at) return 'no_aplica'
    const derivadoAt = new Date(conv.derivado_auto_at).getTime()
    if (!Number.isFinite(derivadoAt) || now.getTime() - derivadoAt > RECLASIFICAR_VENTANA_MS) return 'no_aplica'
    const atcUser = conv.assigned_agent_id
    if (!atcUser) return 'no_aplica'
    const contact = await store.loadContact(conv.contact_id)
    const telefono = telefonoDerivacion(conv.channel, contact)
    const celular = celularDerivacion(telefono)
    if (!celular || !debeDerivarCelular(telefono, deps.numerosPrueba)) return 'no_aplica'
    // La ATC ya lo atendió a mano: queda con ella.
    if (await atcYaRespondio(store, conversationId, atcUser)) return 'no_aplica'
    if (!deps.clasificar || !store.marcarReclasificacion) return 'no_aplica'
    if (!(await deps.contenidoReal())) return 'sin_contenido'
    // Una sola vez: solo sigue quien marca `reclasificado`.
    if (!(await store.marcarReclasificacion(conversationId, motivo))) return 'no_aplica'
    const r = await clasificarSeguro(deps, {
      accountId: conv.account_id,
      conversationId,
      numeroExtranjero: esNumeroExtranjero(telefono),
    })
    if (!r || r.clasificacion.tipo !== 'lead') {
      console.log(LOG, `reclasificación: sigue en ATC (${r ? r.clasificacion.motivo : 'la IA falló'})`, { conversationId })
      return 'sigue_atc'
    }
    // La IA tarda: se vuelve a mirar justo antes de avisar.
    if (await atcYaRespondio(store, conversationId, atcUser)) {
      console.log(LOG, 'reclasificación: lead, pero la ATC ya respondió; no se avisa', { conversationId })
      return 'no_aplica'
    }
    const canalSocial = canalSocialPhp(conv.channel)
    const codigoAnuncio = canalSocial ? '' : await store.loadAdId(conversationId).catch(() => '')
    const primerMensaje = canalSocial ? '' : ((await store.loadPrimerMensaje?.(conversationId).catch(() => '')) ?? '')
    let body: RespuestaPhp
    try {
      const res = await llamarPhpDerivar(env.url, env.secret, fetchFn, {
        linea,
        celular,
        nombre: contact?.name?.trim() ?? '',
        codigo_anuncio: codigoAnuncio,
        conversation_id: conversationId,
        ...(canalSocial
          ? { canal_social: canalSocial, resumen: await resumirSeguro(deps, conv.account_id, conversationId) }
          : {}),
        destino: 'ATC',
        motivo_atc: MOTIVO_ALERTA_TEXTO.reclasificado,
        alerta: 'reclasificado',
        historico: conv.derivacion_historica === true,
        origen_google: origenGoogle(primerMensaje),
        ...(origenTiktok(primerMensaje, codigoAnuncio) ? { origen_tiktok: true as const } : {}),
        espera_desde: now.toISOString(),
      })
      body = res.body
    } catch (err) {
      console.error(LOG, 'reclasificación: falló la llamada al PHP:', err instanceof Error ? err.message : err, {
        conversationId,
      })
      await store.appendNote(conversationId, NOTA_RECLASIFICADA_SIN_ALERTA)
      return 'error_php'
    }
    // Respuesta esperada: el PHP no crea lead y deja la alerta.
    if (body.ok !== true && body.motivo === 'alerta_atc') {
      await store.marcarAlertaReclasificada?.(conversationId, motivo).catch(() => undefined)
      await store.appendNote(conversationId, NOTA_RECLASIFICADA)
      console.log(LOG, 'reclasificación: lead, alerta enviada a ATC', { conversationId })
      return 'alerta_atc'
    }
    console.error(LOG, 'reclasificación: el PHP no dejó la alerta:', typeof body.motivo === 'string' ? body.motivo : body.ok, {
      conversationId,
    })
    await store.appendNote(conversationId, NOTA_RECLASIFICADA_SIN_ALERTA)
    return 'rechazada'
  } catch (err) {
    console.error(LOG, 'reclasificación:', err instanceof Error ? err.message : err, { conversationId })
    return 'error_php'
  }
}

/**
 * True si el mensaje entrante trae contenido real: texto (que no sea una
 * alucinación de Whisper) o un audio con transcripción válida. Si el audio
 * aún no tiene transcripción, lo transcribe (solo OpenAI/Whisper, con la
 * configuración de la cuenta). Nunca lanza.
 */
export async function mensajeConContenidoReal(
  db: SupabaseClient,
  args: { accountId: string; texto: string; audio?: InboundAudioRef },
): Promise<boolean> {
  try {
    if (limpiarTranscripcion(args.texto)) return true
    if (!args.audio) return false
    const { data } = await db.from('messages').select('transcript').eq('id', args.audio.messageDbId).maybeSingle()
    const guardada = (data as { transcript?: string | null } | null)?.transcript
    if (guardada != null) return limpiarTranscripcion(guardada) !== ''
    const config = await loadAiConfig(db, args.accountId)
    if (!config?.transcribeAudioEnabled || !config.embeddingsApiKey) return false
    const t = await transcribeInboundAudio(db, {
      accountId: args.accountId,
      audio: args.audio,
      embeddingsApiKey: config.embeddingsApiKey,
    })
    return limpiarTranscripcion(t) !== ''
  } catch (err) {
    console.error(LOG, 'reclasificación: no se pudo revisar el mensaje:', err instanceof Error ? err.message : err)
    return false
  }
}

/** Enganche del webhook (en segundo plano): reclasifica el chat enviado a ATC por spam u otro tema. */
export function programarReclasificacionAtc(
  db: SupabaseClient,
  conversationId: string,
  mensaje: { accountId: string; texto: string; audio?: InboundAudioRef },
): void {
  if (!envListo(derivacionEnv())) return
  if (enModoPrueba()) return
  const task = () =>
    reclasificarAtcSiContenidoReal(conversationId, {
      store: supabaseDerivacionStore(db),
      clasificar: clasificadorOpenAi(db),
      verificarPeru: verificadorPeruOpenAi(db),
      contenidoReal: () => mensajeConContenidoReal(db, mensaje),
    }).then(
      () => undefined,
      (err: unknown) => console.error(LOG, err),
    )
  try {
    after(task)
  } catch {
    void task()
  }
}
