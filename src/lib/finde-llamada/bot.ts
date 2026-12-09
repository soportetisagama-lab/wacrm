import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendInteractiveButtons, engineSendText } from '@/lib/flows/meta-send'
import type { DispatchInboundInput, DispatchInboundResult } from '@/lib/flows/types'
import { HORARIO_DERIVACION, esNumeroExtranjero } from '@/lib/derivacion-auto'
import {
  MOTIVO_ATC_TEXTO,
  type Clasificacion,
  type ClasificadorDerivacion,
  type MotivoAtc,
  type ResultadoPeru,
  type VerificadorPeru,
} from '@/lib/derivacion-clasificar'
import { ASK_PHONE_TEXT, PHONE_REQUEST_LOG_TEXT, noPhoneGiveUpTextFor, phoneStateOf } from '@/lib/ai/awaiting-phone'
import { lastBusinessMessageIs } from '@/lib/ai/debounce'
import { PHONE_INCOMPLETE_TEXT } from '@/lib/ai/phone-ask'
import { classifyTypedPhone } from '@/lib/whatsapp/phone-utils'
import { contextoPrueba, enModoPrueba } from '@/lib/modo-prueba/estado'
import { registrarNotaPrueba } from '@/lib/modo-prueba/servidor'
import {
  DATOS_VACIOS,
  TEXTO_REPREGUNTA_HORA,
  TEXTO_SALUDO,
  datosDe,
  datosFaltantes,
  resumenDatos,
  textoConfirmacion,
  textoConfirmacionAjustada,
  textoConfirmacionPorDefecto,
  textoPedirFaltantes,
  textoPreguntaHora,
  unirDatos,
  type DatosFinde,
} from './datos'
import {
  LLAMADA_POR_DEFECTO,
  ESCALAR_TRAS_MIN,
  ajustarHora,
  diaLlamada,
  enVentanaFinde,
  findeLlamadaHabilitada,
  horaLegible,
  instanteLima,
  interpretarHora,
  nombreDia,
} from './horario'
import { extraerDatosFinde, interpretarHoraIa } from './ia'
import { cargarLideres, lideresConfig } from './lideres'
import { contenidoMensaje, type ContenidoFinde } from './contenido'

// ============================================================
// Flujo de fin de semana en el bot de WhatsApp.
//
// Del sábado 12:30 al lunes 08:00 (lib/finde-llamada/horario.ts), en vez
// de la bienvenida con menú: saludo corto que pide nombre, producto o
// proyecto, rubro y Lima/provincia → la IA (solo OpenAI) extrae los datos
// (repregunta una vez lo que falte) → pregunta a qué hora llamarlo el
// lunes → programa la llamada en `llamadas_programadas` (migración 102).
//
// Activación: FINDE_LLAMADA=1 en el WhatsApp real (apagado por defecto).
// En "Probar bot" se prueba con "Simular fin de semana" (contexto de
// prueba `findeSimulado`): allí no se escribe en llamadas_programadas ni
// se avisa a nadie; solo se dejan notas "[Prueba] …".
//
// En cada mensaje (texto, audio transcrito o foto, ./contenido.ts) se
// clasifica la conversación completa con el clasificador de la derivación
// (lib/derivacion-clasificar.ts): si es un caso ATC (trabajo, spam,
// proveedor, otro tema, extranjero fuera de Perú) sale del flujo y hace lo
// mismo que el bot fuera del fin de semana. Número extranjero: primero el
// aviso "solo atendemos Perú" de la bienvenida. Contacto sin celular: se
// pide antes de la hora (sin celular no hay llamada).
//
// El estado del flujo se guarda por contacto en flow_contact_state
// (known_vars.__finde_llamada), así funciona igual en prueba y en real.
// ============================================================

export const CLAVE_ESTADO = '__finde_llamada'
/** Un estado más viejo que esto ya no es de este fin de semana. */
const VIGENCIA_MS = 3 * 24 * 60 * 60_000
/** Veces que se pide el celular antes de rendirse (se pide y se repite una vez). */
export const MAX_PEDIDOS_CELULAR = 2

type Db = SupabaseClient

/** Aviso "solo atendemos Perú" de la bienvenida (nodo isPeruNoticeNode del motor). */
export interface AvisoPeru {
  texto: string
  header?: string
  footer?: string
  boton: { reply_id: string; title: string }
}

export interface EstadoFinde {
  /**
   * 'peru' = espera que el extranjero confirme que es para Perú;
   * 'datos' = espera sus datos; 'celular' = espera su número (contacto sin
   * celular); 'hora' = espera la hora; 'listo' = terminó (llamada
   * programada, caso ATC o sin celular).
   */
  etapa: 'peru' | 'datos' | 'celular' | 'hora' | 'listo'
  /** Instante (ISO) en que empezó el flujo ("ahora" simulado en prueba). */
  inicio: string
  pidioDatos: boolean
  repreguntoHora: boolean
  datos: DatosFinde
  /** Día de la llamada, "AAAA-MM-DD" (Lima). */
  fecha: string | null
  /** Minutos desde las 00:00 de la hora acordada. */
  minutos: number | null
  /** El saludo corto ya se envió (al extranjero, después de confirmar Perú). */
  saludoEnviado: boolean
  /** Número extranjero que ya confirmó que su pedido es para Perú. */
  peruConfirmado: boolean
  repreguntoPeru: boolean
  aviso: AvisoPeru | null
  /** Veces que se pidió el celular. */
  pidioCelular: number
  /** Terminó sin celular: no hay llamada programada. */
  sinCelular: boolean
  /** Terminó como caso ATC (lib/derivacion-clasificar). */
  atc: MotivoAtc | null
  /** Etapa en la que estaba cuando salió como caso ATC (para retomarla). */
  etapaPrevia: Exclude<EstadoFinde['etapa'], 'listo'> | null
  /** Ya se volvió a clasificar tras salir como no cliente (una sola vez). */
  reclasificado: boolean
}

/**
 * Lo que el flujo necesita del motor (lib/flows/engine.ts arma la versión
 * real). Sin deps (p. ej. tests viejos) el flujo no clasifica ni pregunta
 * por Perú ni por el celular: funciona como antes.
 */
export interface FindeDeps {
  /** El mismo clasificador de la derivación (solo OpenAI). Lanza si la IA falla. */
  clasificar: ClasificadorDerivacion
  /** El mismo verificador de Perú de lib/extranjero-fuera-peru.ts. */
  verificarPeru: VerificadorPeru
  /** Aviso "solo atendemos Perú" de la bienvenida, o null si no existe. */
  avisoPeru: () => Promise<AvisoPeru | null>
  /** No es cliente (trabajo, spam, proveedor, otro tema): lo mismo que collect_ai con not_lead. */
  noCliente: () => Promise<void>
  /** Extranjero fuera de Perú: despedida, bot en pausa y lead ATC (lib/extranjero-fuera-peru.ts). */
  fueraDePeru: (phone: string | null) => Promise<void>
  /** Guarda el celular dictado en el contacto, como la IA general (saveHeldPhone). */
  guardarCelular: (phone: string) => Promise<boolean>
}

/**
 * "Ahora" para el flujo si está activo en este momento, o null.
 * En el simulador con "Simular fin de semana", el instante simulado.
 */
export function ahoraFinde(real: Date = new Date()): Date | null {
  const ctx = contextoPrueba()
  if (ctx?.findeSimulado) {
    const sim = new Date(ctx.findeSimulado)
    if (!Number.isNaN(sim.getTime())) return sim
  }
  if (!findeLlamadaHabilitada()) return null
  return enVentanaFinde(real) ? real : null
}

const ETAPAS: readonly EstadoFinde['etapa'][] = ['peru', 'datos', 'celular', 'hora', 'listo']
const MOTIVOS_ATC: readonly MotivoAtc[] = ['trabajo', 'spam', 'proveedor', 'otro_tema', 'extranjero']

function avisoDe(raw: unknown): AvisoPeru | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const b = r.boton as Record<string, unknown> | undefined
  if (typeof r.texto !== 'string' || typeof b?.reply_id !== 'string' || typeof b?.title !== 'string') return null
  return {
    texto: r.texto,
    ...(typeof r.header === 'string' ? { header: r.header } : {}),
    ...(typeof r.footer === 'string' ? { footer: r.footer } : {}),
    boton: { reply_id: b.reply_id, title: b.title },
  }
}

export function estadoDe(raw: unknown): EstadoFinde | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (!ETAPAS.includes(r.etapa as EstadoFinde['etapa'])) return null
  if (typeof r.inicio !== 'string') return null
  return {
    etapa: r.etapa as EstadoFinde['etapa'],
    inicio: r.inicio,
    pidioDatos: r.pidioDatos === true,
    repreguntoHora: r.repreguntoHora === true,
    datos: unirDatos(DATOS_VACIOS, datosDe(r.datos)),
    fecha: typeof r.fecha === 'string' ? r.fecha : null,
    minutos: typeof r.minutos === 'number' ? r.minutos : null,
    // Estados de antes de este cambio: el saludo ya se había enviado.
    saludoEnviado: r.saludoEnviado !== false,
    peruConfirmado: r.peruConfirmado === true,
    repreguntoPeru: r.repreguntoPeru === true,
    aviso: avisoDe(r.aviso),
    pidioCelular: typeof r.pidioCelular === 'number' ? r.pidioCelular : 0,
    sinCelular: r.sinCelular === true,
    atc: MOTIVOS_ATC.includes(r.atc as MotivoAtc) ? (r.atc as MotivoAtc) : null,
    etapaPrevia:
      r.etapaPrevia !== 'listo' && ETAPAS.includes(r.etapaPrevia as EstadoFinde['etapa'])
        ? (r.etapaPrevia as Exclude<EstadoFinde['etapa'], 'listo'>)
        : null,
    reclasificado: r.reclasificado === true,
  }
}

export function estadoVigente(estado: EstadoFinde | null, ahora: Date): estado is EstadoFinde {
  if (!estado) return false
  const inicio = new Date(estado.inicio).getTime()
  return !Number.isNaN(inicio) && Math.abs(ahora.getTime() - inicio) < VIGENCIA_MS
}

function estadoNuevo(ahora: Date, datos: DatosFinde = { ...DATOS_VACIOS }): EstadoFinde {
  return {
    etapa: 'datos',
    inicio: ahora.toISOString(),
    pidioDatos: false,
    repreguntoHora: false,
    datos,
    fecha: null,
    minutos: null,
    saludoEnviado: false,
    peruConfirmado: false,
    repreguntoPeru: false,
    aviso: null,
    pidioCelular: 0,
    sinCelular: false,
    atc: null,
    etapaPrevia: null,
    reclasificado: false,
  }
}

async function cargarEstado(db: Db, accountId: string, contactId: string): Promise<EstadoFinde | null> {
  const { data, error } = await db
    .from('flow_contact_state')
    .select('known_vars')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .maybeSingle()
  if (error || !data) return null
  const vars = (data as { known_vars: Record<string, unknown> | null }).known_vars ?? {}
  return estadoDe(vars[CLAVE_ESTADO])
}

/**
 * True si el contacto tiene un flujo de fin de semana en curso. Lo usa
 * restartWelcomeAfterPhoneKnown (lib/flows/welcome.ts): cuando llega el
 * celular de un contacto sin número, el flujo sigue (pregunta la hora) en
 * vez de reiniciar la bienvenida con menú.
 */
export async function findeEnCurso(db: Db, accountId: string, contactId: string): Promise<boolean> {
  try {
    const estado = await cargarEstado(db, accountId, contactId)
    return estadoVigente(estado, new Date()) && estado.etapa !== 'listo'
  } catch {
    return false
  }
}

/**
 * Motivo ATC con el que salió del flujo de fin de semana este contacto, o
 * null. Lo usa el simulador para no anunciar "asesor el lunes" a un caso ATC.
 */
export async function motivoAtcFinde(db: Db, accountId: string, contactId: string): Promise<MotivoAtc | null> {
  try {
    const estado = await cargarEstado(db, accountId, contactId)
    if (!estadoVigente(estado, ahoraFinde() ?? new Date())) return null
    return estado.etapa === 'listo' ? estado.atc : null
  } catch {
    return null
  }
}

async function guardarEstado(
  db: Db,
  accountId: string,
  contactId: string,
  estado: EstadoFinde,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await db.rpc('merge_flow_known_vars', {
    p_account_id: accountId,
    p_contact_id: contactId,
    p_vars: { ...extra, [CLAVE_ESTADO]: estado },
  })
  if (error) console.error('[finde-llamada] no se pudo guardar el estado:', error.message)
}

async function enviar(input: DispatchInboundInput, text: string): Promise<void> {
  await engineSendText({
    accountId: input.accountId,
    userId: input.userId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    text,
  })
}

async function enviarAviso(input: DispatchInboundInput, aviso: AvisoPeru): Promise<void> {
  await engineSendInteractiveButtons({
    accountId: input.accountId,
    userId: input.userId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    bodyText: aviso.texto,
    headerText: aviso.header,
    footerText: aviso.footer,
    buttons: [{ id: aviso.boton.reply_id, title: aviso.boton.title }],
  })
}

async function nota(db: Db, input: DispatchInboundInput, texto: string): Promise<void> {
  if (enModoPrueba()) await registrarNotaPrueba(db, input.conversationId, texto)
}

const CONSUMIDO: DispatchInboundResult = { consumed: true, outcome: 'finde_llamada' }

interface ContactoFinde {
  /** Celular (WhatsApp) o número escrito (Instagram/Messenger), o null. */
  phone: string | null
  /** No tiene celular: hay que pedirlo antes de la hora. */
  necesitaCelular: boolean
  social: boolean
}

/** Si no se puede leer el contacto, no se pide celular (como el resto del bot). */
async function cargarContacto(db: Db, contactId: string): Promise<ContactoFinde> {
  try {
    const { data } = await db.from('contacts').select('*').eq('id', contactId).maybeSingle()
    if (!data) return { phone: null, necesitaCelular: false, social: false }
    const row = data as { phone?: string | null; channel?: string | null; contact_phone?: string | null }
    const st = phoneStateOf(row)
    return {
      phone: st.social ? st.socialPhone : (row.phone ?? '').trim() || null,
      necesitaCelular: st.needsPhone,
      social: st.social,
    }
  } catch {
    return { phone: null, necesitaCelular: false, social: false }
  }
}

/** Lo que haría el bot en cada caso ATC, para la nota del simulador. */
export function notaAtcFinde(motivo: MotivoAtc): string {
  const base = `Detectado como ${MOTIVO_ATC_TEXTO[motivo]}: sale del flujo de fin de semana`
  return motivo === 'extranjero'
    ? `${base}, se despide (solo atendemos pedidos dentro de Perú), el bot queda en pausa y no se programa llamada. El chat iría a ATC como lead.`
    : `${base} y responde que este WhatsApp es solo para consultas comerciales; no pregunta la hora ni programa llamada. El bot queda en pausa y el lunes a las 8:00 la derivación lo enviaría a ATC.`
}

export const NOTA_FUERA_DE_PERU =
  'Dijo que no está en Perú: sale del flujo de fin de semana, se despide, el bot queda en pausa y no se programa llamada. El chat iría a ATC como lead.'

/**
 * Clasifica la conversación completa con el clasificador de la derivación.
 * Si es un caso ATC, sale del flujo (sin hora ni llamada) y hace lo mismo
 * que el bot fuera del fin de semana. True si lo manejó. Si la IA falla,
 * false: el flujo sigue normal.
 */
async function salirSiEsAtc(
  db: Db,
  input: DispatchInboundInput,
  deps: FindeDeps,
  estado: EstadoFinde,
  contacto: ContactoFinde,
): Promise<boolean> {
  const extranjero = esNumeroExtranjero(contacto.phone)
  let clasificacion: Clasificacion
  try {
    clasificacion = await deps.clasificar({
      accountId: input.accountId,
      conversationId: input.conversationId,
      numeroExtranjero: extranjero,
    })
  } catch (err) {
    console.error('[finde-llamada] clasificación falló, sigue el flujo:', err instanceof Error ? err.message : err)
    return false
  }
  if (clasificacion.tipo !== 'atc') return false
  const motivo = clasificacion.motivo
  // "extranjero" solo vale para un número extranjero que no confirmó Perú.
  if (motivo === 'extranjero' && (!extranjero || estado.peruConfirmado)) return false

  await nota(db, input, notaAtcFinde(motivo))
  if (motivo === 'extranjero') await deps.fueraDePeru(contacto.phone)
  else await deps.noCliente()
  if (estado.etapa !== 'listo') estado.etapaPrevia = estado.etapa
  estado.etapa = 'listo'
  estado.atc = motivo
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return true
}

/**
 * Reemplaza la bienvenida (first_inbound_message / returning_message)
 * cuando el flujo de fin de semana está activo. Devuelve null si no toca
 * (el motor sigue con la bienvenida normal). Si el flujo ya se hizo este
 * fin de semana, no repite el saludo ni muestra el menú: la IA responde.
 *
 * `noCliente`: el clasificador del primer mensaje (lib/ai/classify-first-inbound)
 * ya dijo que no es un posible cliente ("quiero un trabajo") y el motor no
 * eligió bienvenida. Entonces solo se sale como caso ATC (línea de
 * cortesía y nota "Detectado como …"); si el clasificador de la derivación
 * no lo confirma, null: responde la IA general, igual que entre semana.
 */
export async function iniciarFindeSiToca(
  db: Db,
  input: DispatchInboundInput,
  deps?: FindeDeps,
  opciones: { noCliente?: boolean } = {},
): Promise<DispatchInboundResult | null> {
  const ahora = ahoraFinde()
  if (!ahora || input.message.kind !== 'text') return null
  const previo = await cargarEstado(db, input.accountId, input.contactId)
  if (estadoVigente(previo, ahora)) return { consumed: false, outcome: 'no_match' }

  const contenido = (await contenidoMensaje(db, input.accountId, input.conversationId, input.message)) ?? {
    texto: '',
    imagen: null,
    esImagen: false,
  }
  const estado = estadoNuevo(ahora)
  const contacto = deps ? await cargarContacto(db, input.contactId) : null
  if (deps && contacto && contenido.texto && (await salirSiEsAtc(db, input, deps, estado, contacto))) {
    return CONSUMIDO
  }
  if (opciones.noCliente) return null

  const texto = contenido.texto
  if (texto.length >= 8 || contenido.imagen) {
    estado.datos = unirDatos(
      DATOS_VACIOS,
      await extraerDatosFinde(db, input.accountId, input.conversationId, texto, contenido.imagen),
    )
  }
  if (contenido.esImagen && !estado.datos.tipo) estado.datos.tipo = 'producto'

  const cuando = `${nombreDia(fechaDe(ahora))} ${horaLegible(minutosDe(ahora))}`
  // Número extranjero: primero el aviso "solo atendemos Perú", como la bienvenida.
  if (deps && contacto && esNumeroExtranjero(contacto.phone)) {
    const aviso = await deps.avisoPeru()
    if (aviso) {
      estado.aviso = aviso
      estado.etapa = 'peru'
      await enviarAviso(input, aviso)
      await nota(
        db,
        input,
        `Fin de semana (${cuando}), número extranjero: antes del saludo corto se envía el aviso "solo atendemos Perú" de la bienvenida.`,
      )
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
  }

  await enviar(input, TEXTO_SALUDO)
  estado.saludoEnviado = true
  await nota(db, input, `Fin de semana (${cuando}): en vez de la bienvenida con menú se envía el saludo corto.`)
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return CONSUMIDO
}

function fechaDe(d: Date): string {
  return new Date(d.getTime() - 5 * 60 * 60_000).toISOString().slice(0, 10)
}

function minutosDe(d: Date): number {
  const l = new Date(d.getTime() - 5 * 60 * 60_000)
  return l.getUTCHours() * 60 + l.getUTCMinutes()
}

/**
 * Con los datos completos: pide el celular si el contacto no tiene, luego
 * el aviso de Perú si el número es extranjero, y recién entonces la hora.
 */
async function siguientePaso(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contacto: ContactoFinde | null,
  deps: FindeDeps | undefined,
): Promise<DispatchInboundResult> {
  if (deps && contacto?.necesitaCelular) {
    estado.etapa = 'celular'
    estado.pidioCelular = Math.max(estado.pidioCelular, 1)
    // El webhook ya pudo mandar el botón nativo "compartir contacto" con el mismo texto.
    if (!(await lastBusinessMessageIs(db, input.conversationId, PHONE_REQUEST_LOG_TEXT))) {
      await enviar(input, ASK_PHONE_TEXT)
    }
    await nota(db, input, 'El contacto no tiene celular: se pide antes de preguntar la hora (sin celular no hay llamada).')
    await guardarEstado(db, input.accountId, input.contactId, estado, varsDeDatos(estado.datos))
    return CONSUMIDO
  }
  if (deps && contacto && esNumeroExtranjero(contacto.phone) && !estado.peruConfirmado) {
    const aviso = estado.aviso ?? (await deps.avisoPeru())
    if (aviso) {
      estado.aviso = aviso
      estado.etapa = 'peru'
      await enviarAviso(input, aviso)
      await nota(db, input, 'Número extranjero: antes de la hora se envía el aviso "solo atendemos Perú" de la bienvenida.')
      await guardarEstado(db, input.accountId, input.contactId, estado, varsDeDatos(estado.datos))
      return CONSUMIDO
    }
  }
  estado.fecha = diaLlamada(ahora, HORARIO_DERIVACION.esFeriado)
  estado.etapa = 'hora'
  await enviar(input, textoPreguntaHora(estado.fecha))
  await guardarEstado(db, input.accountId, input.contactId, estado, varsDeDatos(estado.datos))
  return CONSUMIDO
}

/** El extranjero confirmó Perú: saludo corto si faltaba, o el paso siguiente. */
async function trasConfirmarPeru(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contacto: ContactoFinde | null,
  deps: FindeDeps | undefined,
  notaTexto: string,
): Promise<DispatchInboundResult> {
  estado.peruConfirmado = true
  await nota(db, input, notaTexto)
  if (!estado.saludoEnviado) {
    estado.saludoEnviado = true
    estado.etapa = 'datos'
    await enviar(input, TEXTO_SALUDO)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  return siguientePaso(db, input, estado, ahora, contacto, deps)
}

/**
 * Respuesta del cliente mientras el flujo espera el aviso de Perú, sus
 * datos, su celular o la hora. Devuelve null si no hay un flujo de fin de
 * semana en curso.
 */
export async function responderFindeSiToca(
  db: Db,
  input: DispatchInboundInput,
  deps?: FindeDeps,
): Promise<DispatchInboundResult | null> {
  const ahora = ahoraFinde()
  if (!ahora) return null
  const estado = await cargarEstado(db, input.accountId, input.contactId)
  if (!estadoVigente(estado, ahora)) return null
  if (estado.etapa === 'listo') {
    if (!estado.atc) return null
    const contenidoListo = deps && puedeReclasificar(estado)
      ? await contenidoMensaje(db, input.accountId, input.conversationId, input.message)
      : null
    if (deps && contenidoListo?.texto) return reclasificarYRetomar(db, input, estado, ahora, deps, contenidoListo)
    // Caso ATC ya cerrado (o ya reclasificado): el bot sigue en pausa y no
    // responde. En Probar bot queda dicho, para no esperar en vano.
    await nota(db, input, notaSigueAtc(estado.atc))
    return null
  }

  // Toque del botón "Sí, estoy en Perú" del aviso.
  if (input.message.kind === 'interactive_reply') {
    if (estado.etapa !== 'peru' || !estado.aviso || input.message.reply_id !== estado.aviso.boton.reply_id) return null
    const contacto = deps ? await cargarContacto(db, input.contactId) : null
    return trasConfirmarPeru(db, input, estado, ahora, contacto, deps, 'Confirmó con el botón que su pedido es para Perú: sigue el flujo de fin de semana.')
  }

  const contenido = await contenidoMensaje(db, input.accountId, input.conversationId, input.message)
  if (!contenido) return null
  const texto = contenido.texto
  const contacto = deps ? await cargarContacto(db, input.contactId) : null
  // Sin nada legible solo sigue la etapa del celular (el número pudo llegar
  // con el botón nativo "compartir contacto", ya guardado por el webhook).
  const legible = Boolean(texto || contenido.imagen || contenido.esImagen)
  if (!legible && !(estado.etapa === 'celular' && contacto && !contacto.necesitaCelular)) {
    // Audio vacío, ruido o alucinación de Whisper: no es spam ni avanza el
    // flujo; se repregunta lo que se esperaba.
    if (contenido.esAudio) return repreguntar(db, input, estado)
    return null
  }

  if (deps && contacto && texto && (await salirSiEsAtc(db, input, deps, estado, contacto))) return CONSUMIDO
  return avanzar(db, input, estado, ahora, contacto, deps, contenido)
}

/**
 * Motivos con los que el flujo de fin de semana vuelve a clasificar una vez
 * si el cliente escribe de nuevo (todos menos el extranjero fuera de Perú,
 * que ya se despidió). Más amplio que MOTIVOS_RECLASIFICABLES de la
 * derivación: aquí el chat aún no pasó a ATC, espera en la cola del lunes.
 */
export const MOTIVOS_RECLASIFICABLES_FINDE: readonly MotivoAtc[] = ['trabajo', 'spam', 'proveedor', 'otro_tema']

/** El que salió como no cliente puede volver a clasificarse una vez. */
function puedeReclasificar(estado: EstadoFinde): boolean {
  return (
    !!estado.atc && MOTIVOS_RECLASIFICABLES_FINDE.includes(estado.atc) && !estado.reclasificado && !!estado.etapaPrevia
  )
}

/** Nota del simulador: sigue como caso ATC, el bot no responde. */
export function notaSigueAtc(motivo: MotivoAtc): string {
  return `Sigue como caso ATC (${MOTIVO_ATC_TEXTO[motivo]}): el bot está en pausa y no responde; el lunes a las 8:00 el chat iría a ATC.`
}

/** Nota del simulador: la reclasificación no lo confirmó como cliente. */
export function notaReclasificadoSigueAtc(motivo: MotivoAtc): string {
  return `Se volvió a clasificar con toda la conversación y sigue como caso ATC (${MOTIVO_ATC_TEXTO[motivo]}): el bot no responde y no se vuelve a clasificar; el lunes a las 8:00 el chat iría a ATC.`
}

export const NOTA_RECLASIFICACION_FALLO =
  'No se pudo volver a clasificar (la IA no respondió): el bot sigue en pausa y no responde; el lunes a las 8:00 la derivación lo clasifica con toda la conversación.'

export const NOTA_AUDIO_SIN_CONTENIDO =
  'Audio sin contenido (silencio, ruido o alucinación de Whisper): no cuenta como spam; el flujo no avanza y se repregunta.'

export const NOTA_RECLASIFICADO_FINDE =
  'Reclasificado como cliente con toda la conversación: retoma el flujo de fin de semana donde quedó. ' +
  'Si el chat ya hubiera pasado a ATC, se avisaría a ATC como alerta "reclasificado" (sin un segundo lead); ' +
  'si sigue en la cola del lunes, la derivación lo clasifica con toda la conversación.'

/** Repite lo que el flujo esperaba (sin repetir si ya es lo último que dijo el bot). */
async function repreguntar(db: Db, input: DispatchInboundInput, estado: EstadoFinde): Promise<DispatchInboundResult> {
  await nota(db, input, NOTA_AUDIO_SIN_CONTENIDO)
  if (estado.etapa === 'peru') {
    if (estado.aviso) await enviarAviso(input, estado.aviso)
    return CONSUMIDO
  }
  const faltan = datosFaltantes(estado.datos)
  const texto =
    estado.etapa === 'celular'
      ? ASK_PHONE_TEXT
      : estado.etapa === 'hora'
        ? TEXTO_REPREGUNTA_HORA
        : estado.pidioDatos && faltan.length > 0
          ? textoPedirFaltantes(faltan)
          : TEXTO_SALUDO
  if (!(await lastBusinessMessageIs(db, input.conversationId, texto))) await enviar(input, texto)
  return CONSUMIDO
}

/**
 * Salió como no cliente (trabajo, spam, proveedor, otro tema) y vuelve a
 * escribir: se clasifica UNA vez más con toda la conversación (como
 * reclasificarAtcSiContenidoReal, que el webhook ya corre en cada mensaje
 * para el chat que ya pasó a ATC). Si ahora es cliente, el bot vuelve a
 * atender y el flujo sigue donde quedó con este mismo mensaje (también si
 * salió con el primer mensaje: pide los datos y luego la hora).
 */
async function reclasificarYRetomar(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  deps: FindeDeps,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult> {
  estado.reclasificado = true
  await guardarEstado(db, input.accountId, input.contactId, estado)
  const contacto = await cargarContacto(db, input.contactId)
  let clasificacion: Clasificacion
  try {
    clasificacion = await deps.clasificar({
      accountId: input.accountId,
      conversationId: input.conversationId,
      numeroExtranjero: esNumeroExtranjero(contacto.phone),
      reclasificacion: true,
    })
  } catch (err) {
    console.error('[finde-llamada] reclasificación falló:', err instanceof Error ? err.message : err)
    await nota(db, input, NOTA_RECLASIFICACION_FALLO)
    return CONSUMIDO
  }
  if (clasificacion.tipo !== 'lead') {
    await nota(db, input, notaReclasificadoSigueAtc(clasificacion.motivo))
    return CONSUMIDO
  }
  await nota(db, input, NOTA_RECLASIFICADO_FINDE)
  const { error } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: false, updated_at: new Date().toISOString() })
    .eq('id', input.conversationId)
  if (error) console.error('[finde-llamada] no se pudo reactivar el bot:', error.message)
  estado.etapa = estado.etapaPrevia ?? 'datos'
  estado.atc = null
  return avanzar(db, input, estado, ahora, contacto, deps, contenido)
}

/** Procesa el mensaje según la etapa (ya clasificado como cliente). */
async function avanzar(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contacto: ContactoFinde | null,
  deps: FindeDeps | undefined,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult> {
  const texto = contenido.texto
  if (estado.etapa === 'peru') {
    const r: ResultadoPeru = deps
      ? await deps
          .verificarPeru({ accountId: input.accountId, conversationId: input.conversationId })
          .catch(() => 'error' as const)
      : 'error'
    if (r === 'fuera_de_peru') {
      await nota(db, input, NOTA_FUERA_DE_PERU)
      await deps?.fueraDePeru(contacto?.phone ?? null)
      estado.etapa = 'listo'
      estado.atc = 'extranjero'
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    if (r === 'no_claro' && !estado.repreguntoPeru && estado.aviso) {
      estado.repreguntoPeru = true
      await enviarAviso(input, estado.aviso)
      await nota(db, input, 'No quedó claro si su pedido es para Perú: se repite el aviso.')
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    // Lo que dijo al confirmar también puede traer sus datos.
    if (texto.length >= 8 || contenido.imagen) {
      estado.datos = unirDatos(
        estado.datos,
        await extraerDatosFinde(db, input.accountId, input.conversationId, texto, contenido.imagen),
      )
    }
    return trasConfirmarPeru(
      db,
      input,
      estado,
      ahora,
      contacto,
      deps,
      r === 'peru'
        ? 'Confirmó que su pedido es para Perú: sigue el flujo de fin de semana.'
        : r === 'no_claro'
          ? 'Sigue sin quedar claro si su pedido es para Perú: continúa el flujo de fin de semana.'
          : 'La IA no pudo verificar si su pedido es para Perú: continúa el flujo de fin de semana.',
    )
  }

  if (estado.etapa === 'datos') {
    if (texto || contenido.imagen) {
      estado.datos = unirDatos(
        estado.datos,
        await extraerDatosFinde(db, input.accountId, input.conversationId, texto, contenido.imagen),
      )
    }
    if (contenido.esImagen && !estado.datos.tipo) estado.datos.tipo = 'producto'
    const faltan = datosFaltantes(estado.datos)
    if (faltan.length > 0 && !estado.pidioDatos) {
      estado.pidioDatos = true
      await enviar(input, textoPedirFaltantes(faltan))
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    await guardarDatosContacto(db, input, estado.datos)
    return siguientePaso(db, input, estado, ahora, contacto, deps)
  }

  if (estado.etapa === 'celular') {
    let tiene = !!contacto && !contacto.necesitaCelular
    const typed = classifyTypedPhone(texto)
    if (!tiene && typed.kind === 'phone' && deps && (await deps.guardarCelular(typed.phone))) {
      tiene = true
      if (contacto) {
        contacto.phone = typed.phone
        contacto.necesitaCelular = false
      }
    }
    if (tiene) {
      await nota(db, input, 'Celular recibido y guardado en el contacto.')
      return siguientePaso(db, input, estado, ahora, contacto, deps)
    }
    if (estado.pidioCelular < MAX_PEDIDOS_CELULAR) {
      estado.pidioCelular += 1
      if (!(await lastBusinessMessageIs(db, input.conversationId, PHONE_REQUEST_LOG_TEXT))) {
        await enviar(input, typed.kind === 'incomplete' ? PHONE_INCOMPLETE_TEXT : ASK_PHONE_TEXT)
      }
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    estado.etapa = 'listo'
    estado.sinCelular = true
    await enviar(input, noPhoneGiveUpTextFor(contacto ? { social: contacto.social } : null))
    await nota(
      db,
      input,
      'No dio su celular tras pedirlo dos veces: no se programa llamada; el chat queda en la cola normal del lunes.',
    )
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }

  // etapa 'hora'
  const fecha = estado.fecha ?? diaLlamada(ahora, HORARIO_DERIVACION.esFeriado)
  let hora = interpretarHora(texto)
  if (hora.tipo === 'nada' && texto) hora = await interpretarHoraIa(db, input.accountId, input.conversationId, texto)

  let minutos: number
  let mensaje: string
  if (hora.tipo === 'hora') {
    const aj = ajustarHora(hora.minutos)
    minutos = aj.minutos
    mensaje = aj.ajustada ? textoConfirmacionAjustada(fecha, minutos) : textoConfirmacion(fecha, minutos)
  } else if (!estado.repreguntoHora) {
    estado.repreguntoHora = true
    await enviar(input, TEXTO_REPREGUNTA_HORA)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  } else {
    minutos = LLAMADA_POR_DEFECTO
    mensaje = textoConfirmacionPorDefecto(fecha, minutos)
  }

  estado.fecha = fecha
  estado.minutos = minutos
  estado.etapa = 'listo'
  await enviar(input, mensaje)
  await programarLlamada(db, input, fecha, minutos, estado.datos)
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return CONSUMIDO
}

/** Datos del cliente como variables conocidas del contacto (las usan los flujos). */
function varsDeDatos(d: DatosFinde): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (d.nombre) out.nombre = d.nombre
  if (d.rubro) out.rubro = d.rubro
  if (d.ubicacion) out.lima_provincia = d.ubicacion === 'lima' ? 'Lima' : 'Provincia'
  if (d.ciudad) out.ciudad = d.ciudad
  else if (d.ubicacion === 'lima') out.ciudad = 'Lima'
  if (d.tipo) out.producto_proyecto = d.tipo
  if (d.detalle) out.tipo_consulta = d.detalle
  return out
}

/**
 * Guarda los datos en el contacto: el nombre solo si el contacto no
 * tiene uno; el resto como variables conocidas (flow_contact_state).
 */
async function guardarDatosContacto(db: Db, input: DispatchInboundInput, d: DatosFinde): Promise<void> {
  if (d.nombre) {
    const { data } = await db.from('contacts').select('name').eq('id', input.contactId).maybeSingle()
    const actual = (data as { name: string | null } | null)?.name?.trim()
    if (!actual) {
      const { error } = await db.from('contacts').update({ name: d.nombre }).eq('id', input.contactId)
      if (error) console.error('[finde-llamada] no se pudo guardar el nombre:', error.message)
    }
  }
  if (enModoPrueba()) {
    await registrarNotaPrueba(db, input.conversationId, `Datos guardados en el contacto: ${resumenDatos(d)}.`)
  }
}

async function nombreAsesor(db: Db, conversationId: string): Promise<string | null> {
  const { data } = await db.from('conversations').select('assigned_agent_id').eq('id', conversationId).maybeSingle()
  const id = (data as { assigned_agent_id: string | null } | null)?.assigned_agent_id
  if (!id) return null
  const { data: p } = await db.from('profiles').select('full_name').eq('user_id', id).maybeSingle()
  return (p as { full_name: string | null } | null)?.full_name ?? null
}

/**
 * Programa la llamada. En modo prueba solo deja la nota del simulador.
 * Una sola llamada pendiente por conversación: si ya había, se actualiza.
 */
async function programarLlamada(
  db: Db,
  input: DispatchInboundInput,
  fecha: string,
  minutos: number,
  datos: DatosFinde,
): Promise<void> {
  const horaProgramada = instanteLima(fecha, minutos)

  if (enModoPrueba()) {
    const asesor = await nombreAsesor(db, input.conversationId)
    const lideres = (await cargarLideres(db, input.accountId))
      .map((l) => l.full_name)
      .filter((n): n is string => Boolean(n))
    const nombresLideres = (lideres.length ? lideres : lideresConfig()).join(' y ')
    await registrarNotaPrueba(
      db,
      input.conversationId,
      `Se programaría llamada ${nombreDia(fecha)} ${horaLegible(minutos)} · se avisaría a ${
        asesor ?? 'el asesor que reciba el chat en la derivación de las 8:00'
      } y, si no marca "Ya llamé" en ${ESCALAR_TRAS_MIN} min, a ${nombresLideres}.`,
    )
    return
  }

  const fila = {
    account_id: input.accountId,
    contact_id: input.contactId,
    conversation_id: input.conversationId,
    hora_programada: horaProgramada.toISOString(),
    datos,
  }
  const { data: previa, error: errPrevia } = await db
    .from('llamadas_programadas')
    .select('id')
    .eq('conversation_id', input.conversationId)
    .eq('estado', 'pendiente')
    .limit(1)
  if (errPrevia) {
    console.error('[finde-llamada] llamadas_programadas (¿falta la migración 102?):', errPrevia.message)
    return
  }
  const id = (previa?.[0] as { id: string } | undefined)?.id
  const { error } = id
    ? await db.from('llamadas_programadas').update({ hora_programada: fila.hora_programada, datos }).eq('id', id)
    : await db.from('llamadas_programadas').insert({ ...fila, estado: 'pendiente' })
  if (error) console.error('[finde-llamada] no se pudo programar la llamada:', error.message)
}
