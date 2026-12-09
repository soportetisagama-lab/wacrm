import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendInteractiveButtons, engineSendText } from '@/lib/flows/meta-send'
import type { DispatchInboundInput, DispatchInboundResult } from '@/lib/flows/types'
import { HORARIO_DERIVACION, NOTA_FINDE_PREFIJO, esNumeroExtranjero } from '@/lib/derivacion-auto'
import {
  MOTIVO_ATC_TEXTO,
  type Clasificacion,
  type ClasificadorDerivacion,
  type MotivoAtc,
  type ResultadoPeru,
  type VerificadorPeru,
} from '@/lib/derivacion-clasificar'
import { ASK_PHONE_TEXT, PHONE_REQUEST_LOG_TEXT, noPhoneGiveUpTextFor, phoneStateOf } from '@/lib/ai/awaiting-phone'
import { lastBusinessMessageIs, runDebounced } from '@/lib/ai/debounce'
import { PHONE_INCOMPLETE_TEXT } from '@/lib/ai/phone-ask'
import { classifyTypedPhone } from '@/lib/whatsapp/phone-utils'
import { contextoPrueba, enModoPrueba } from '@/lib/modo-prueba/estado'
import { registrarNotaPrueba } from '@/lib/modo-prueba/servidor'
import { asesorReal } from '@/lib/conversations/perfil-sin-numero'
import {
  DATOS_PEDIDOS,
  DATOS_VACIOS,
  TEXTO_CANCELADO,
  TEXTO_INSULTO,
  TEXTO_OTRO_IDIOMA,
  TEXTO_REPREGUNTA_HORA,
  TEXTO_SALUDO,
  datosDe,
  datosFaltantes,
  nombreSuelto,
  respuestaCortaSinSenal,
  resumenDatos,
  senalNoCliente,
  textoConfirmacion,
  textoConfirmacionAjustada,
  textoConfirmacionPorDefecto,
  textoLlamarYa,
  textoNoLlamada,
  textoPedirFaltantes,
  textoPrecio,
  textoPreguntaHora,
  textoPreguntaParaAsesor,
  textoRecordatorio,
  textoReprogramada,
  textoSaludoFaltantes,
  unirDatos,
  type DatoPedido,
  type DatosFinde,
} from './datos'
import {
  LLAMADA_POR_DEFECTO,
  ESCALAR_TRAS_MIN,
  ajustarHora,
  diaLlamada,
  diaPedido,
  enVentanaFinde,
  fechaDelDiaPedido,
  findeLlamadaHabilitada,
  horaLegible,
  instanteLima,
  interpretarHora,
  nombreDia,
  type HoraInterpretada,
} from './horario'
import { interpretacionSinIa, interpretarMensajeFinde, responderPreguntaFinde, type InterpretacionFinde } from './ia'
import { datosQueNoDa, intencionPorReglas, type IntencionFinde } from './intencion'
import { cargarLideres, lideresConfig } from './lideres'
import { contenidoMensaje, contenidoRafaga, type ContenidoFinde } from './contenido'

// ============================================================
// Flujo de fin de semana en el bot de WhatsApp.
//
// Del sábado 12:30 al lunes 08:00 (lib/finde-llamada/horario.ts), en vez
// de la bienvenida con menú: saludo corto que pide nombre, producto o
// proyecto, rubro y Lima/provincia → la IA (solo OpenAI) interpreta cada
// mensaje (./ia.ts: datos, hora, día, intención) → pregunta a qué hora
// llamarlo → programa la llamada en `llamadas_programadas` (migración 102).
//
// El cliente puede escribir de muchas formas y el flujo no se rompe:
//   - todos los datos juntos, repartidos o en desorden (no se vuelve a
//     pedir lo ya dado; lo que falta se pide como mucho dos veces más);
//   - solo "hola", "ok", 👍: repregunta sin bucle;
//   - pregunta el precio: nunca se da ("te lo cotiza un asesor") y retoma;
//   - pregunta otra cosa: respuesta breve de la IA (sin precios) y retoma;
//   - no quiere dar un dato: sigue sin él;
//   - da la hora o el día junto con los datos: se usa directamente;
//   - quiere que lo llamen ya / hoy: se explica el horario y sigue;
//   - no quiere llamada: sin llamada, nota "prefiere WhatsApp" al asesor;
//   - da otro número: se llama a ese número (se muestra al asesor);
//   - cambia la hora después de confirmada: se reprograma;
//   - cancela: se cancela la llamada pendiente;
//   - varios mensajes seguidos: una sola respuesta (debounce del bot).
//
// Activación: FINDE_LLAMADA=1 en el WhatsApp real (apagado por defecto).
// En "Probar bot" se prueba con "Simular fin de semana" (contexto de
// prueba `findeSimulado`): allí no se escribe en llamadas_programadas ni
// se avisa a nadie; solo se dejan notas "[Prueba] …".
//
// Casos ATC: se clasifica con el clasificador de la derivación
// (lib/derivacion-clasificar.ts) solo cuando el mensaje puede cambiar la
// decisión: una respuesta corta a lo que el bot preguntó ("jimmy",
// "bodega", "a las 10") nunca saca al cliente como ATC; solo un mensaje
// con señal de no cliente o uno largo. Si sale como ATC hace lo mismo que
// el bot fuera del fin de semana. Reclasificado como cliente, queda como
// cliente: lo de antes de la reclasificación ya no lo saca.
//
// El estado del flujo se guarda por contacto en flow_contact_state
// (known_vars.__finde_llamada), así funciona igual en prueba y en real.
// ============================================================

export const CLAVE_ESTADO = '__finde_llamada'
/** Un estado más viejo que esto ya no es de este fin de semana. */
const VIGENCIA_MS = 3 * 24 * 60 * 60_000
/** Veces que se pide el celular antes de rendirse (se pide y se repite una vez). */
export const MAX_PEDIDOS_CELULAR = 2
/** Veces que se vuelve a pedir lo que falta después del primer pedido. */
export const MAX_REPREGUNTAS_DATOS = 2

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
   * programada, caso ATC, sin celular, sin llamada o cancelado).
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
  /**
   * Reclasificado como cliente: el resto del flujo ya no lo saca como ATC
   * por lo que dijo antes (solo un mensaje nuevo con señal de no cliente).
   */
  clienteConfirmado: boolean
  /** Veces que se volvió a pedir lo que falta (después del primer pedido). */
  repreguntasDatos: number
  /** Datos que dijo que no quiere dar: no se vuelven a pedir. */
  noDa: DatoPedido[]
  /** Hora que ya pidió (minutos), p. ej. junto con sus datos. */
  horaPedida: number | null
  /** Otro número para la llamada ("llámenme al 987…"), "51XXXXXXXXX". */
  telefonoLlamada: string | null
  /** No quiere llamada: prefiere que le escriban. */
  preferenciaWhatsapp: boolean
  /** Canceló ("ya no, gracias", "ya compré"). */
  cancelado: boolean
  /** Pidió un producto de otra línea (según la IA). */
  otraLinea: string | null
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
    clienteConfirmado: r.clienteConfirmado === true,
    repreguntasDatos: typeof r.repreguntasDatos === 'number' ? r.repreguntasDatos : 0,
    noDa: Array.isArray(r.noDa) ? (r.noDa.filter((k) => DATOS_PEDIDOS.includes(k as DatoPedido)) as DatoPedido[]) : [],
    horaPedida: typeof r.horaPedida === 'number' ? r.horaPedida : null,
    telefonoLlamada: typeof r.telefonoLlamada === 'string' ? r.telefonoLlamada : null,
    preferenciaWhatsapp: r.preferenciaWhatsapp === true,
    cancelado: r.cancelado === true,
    otraLinea: typeof r.otraLinea === 'string' ? r.otraLinea : null,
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
    clienteConfirmado: false,
    repreguntasDatos: 0,
    noDa: [],
    horaPedida: null,
    telefonoLlamada: null,
    preferenciaWhatsapp: false,
    cancelado: false,
    otraLinea: null,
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
 * True si el contacto tiene un flujo de fin de semana en curso (y la
 * ventana sigue abierta). Lo usan restartWelcomeAfterPhoneKnown
 * (lib/flows/welcome.ts): cuando llega el celular de un contacto sin
 * número, el flujo sigue (pregunta la hora) en vez de reiniciar la
 * bienvenida con menú; y routeAcknowledgement: un "ok" o "gracias" a mitad
 * del flujo lo responde el flujo (repregunta), no la despedida.
 */
export async function findeEnCurso(db: Db, accountId: string, contactId: string): Promise<boolean> {
  try {
    const ahora = ahoraFinde()
    if (!ahora) return false
    const estado = await cargarEstado(db, accountId, contactId)
    return estadoVigente(estado, ahora) && estado.etapa !== 'listo'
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

/** Guarda el estado y, siempre, los datos ya sabidos como variables del contacto. */
async function guardarEstado(db: Db, accountId: string, contactId: string, estado: EstadoFinde): Promise<void> {
  const { error } = await db.rpc('merge_flow_known_vars', {
    p_account_id: accountId,
    p_contact_id: contactId,
    p_vars: { ...varsDeDatos(estado.datos), [CLAVE_ESTADO]: estado },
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

/**
 * Nota para el asesor en la nota interna del chat (ai_handoff_summary,
 * la conservan los traspasos: NOTA_FINDE_PREFIJO). En prueba, nota del
 * simulador.
 */
async function notaAsesor(db: Db, input: DispatchInboundInput, texto: string): Promise<void> {
  const linea = `${NOTA_FINDE_PREFIJO} ${texto}`
  if (enModoPrueba()) {
    await registrarNotaPrueba(db, input.conversationId, `Nota para el asesor: ${linea}`)
    return
  }
  try {
    const { data } = await db
      .from('conversations')
      .select('ai_handoff_summary')
      .eq('id', input.conversationId)
      .maybeSingle()
    const actual = ((data as { ai_handoff_summary?: string | null } | null)?.ai_handoff_summary ?? '').trim()
    if (actual.includes(linea)) return
    const { error } = await db
      .from('conversations')
      .update({ ai_handoff_summary: actual ? `${actual}\n${linea}` : linea })
      .eq('id', input.conversationId)
    if (error) console.error('[finde-llamada] no se pudo guardar la nota del asesor:', error.message)
  } catch (err) {
    console.error('[finde-llamada] nota del asesor:', err instanceof Error ? err.message : err)
  }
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

export const NOTA_RESPUESTA_CORTA =
  'Respuesta corta a lo que preguntó el bot, sin señal de no cliente: no se vuelve a clasificar.'

/**
 * ¿Vale la pena clasificar este mensaje para sacarlo como ATC? Solo si el
 * mensaje mismo puede cambiar la decisión:
 *   - con señal de no cliente ("busco trabajo", "les ofrezco…"): sí;
 *   - cliente ya confirmado (reclasificado): no, por nada más;
 *   - respuesta corta a lo que el bot preguntó ("jimmy", "bodega",
 *     "lima", "a las 10"): no (la conversación anterior no la saca).
 */
export function debeClasificar(
  estado: Pick<EstadoFinde, 'clienteConfirmado' | 'peruConfirmado'>,
  texto: string,
  numeroExtranjero = false,
): boolean {
  if (senalNoCliente(texto)) return true
  if (estado.clienteConfirmado) return false
  // Número extranjero sin confirmar Perú: "es para Madrid" decide.
  if (numeroExtranjero && !estado.peruConfirmado) return true
  return !respuestaCortaSinSenal(texto)
}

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
      // Ya confirmado como cliente: pesa lo que dice ahora, no lo de antes.
      ...(estado.clienteConfirmado ? { reclasificacion: true } : {}),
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
 * Varios mensajes seguidos (ráfaga): una sola respuesta. Usa el mismo
 * debounce que la IA general y collect_ai (lib/ai/debounce.ts): el primer
 * mensaje espera unos segundos y procesa el texto de todos; los demás no
 * responden. Si llegan más mientras responde, se procesan en otra vuelta.
 */
async function conRafaga(
  db: Db,
  input: DispatchInboundInput,
  propio: ContenidoFinde,
  procesar: (contenido: ContenidoFinde) => Promise<DispatchInboundResult | null>,
  deps: FindeDeps | undefined,
): Promise<DispatchInboundResult | null> {
  let resultado: DispatchInboundResult | null = CONSUMIDO
  const metaId = input.message.kind === 'text' ? input.message.meta_message_id : ''
  const rol = await runDebounced(db, input.conversationId, async ({ rerunSince }) => {
    if (rerunSince === null) {
      resultado = await procesar(await contenidoRafaga(db, input.conversationId, propio, metaId))
      return
    }
    const extra = await contenidoRafaga(
      db,
      input.conversationId,
      { texto: '', imagen: null, esImagen: false },
      metaId,
      rerunSince,
    )
    if (!extra.texto) return
    const ahora = ahoraFinde()
    if (ahora) await procesarRespuesta(db, input, deps, ahora, extra)
  })
  return rol === 'follower' ? CONSUMIDO : resultado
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

  const propio = (await contenidoMensaje(db, input.accountId, input.conversationId, input.message)) ?? {
    texto: '',
    imagen: null,
    esImagen: false,
  }
  return conRafaga(db, input, propio, (contenido) => iniciarCon(db, input, deps, ahora, contenido, opciones), deps)
}

async function iniciarCon(
  db: Db,
  input: DispatchInboundInput,
  deps: FindeDeps | undefined,
  ahora: Date,
  contenido: ContenidoFinde,
  opciones: { noCliente?: boolean },
): Promise<DispatchInboundResult | null> {
  const estado = estadoNuevo(ahora)
  const contacto = deps ? await cargarContacto(db, input.contactId) : null
  // Primer mensaje: se clasifica si el primer clasificador ya dudó
  // (noCliente) o si el mensaje puede decir algo ("hola" o "info" no).
  const clasificar =
    opciones.noCliente || debeClasificar(estado, contenido.texto, esNumeroExtranjero(contacto?.phone))
  if (deps && contacto && contenido.texto && clasificar && (await salirSiEsAtc(db, input, deps, estado, contacto))) {
    return CONSUMIDO
  }
  if (opciones.noCliente) return null

  const cuando = `${nombreDia(fechaDe(ahora))} ${horaLegible(minutosDe(ahora))}`
  // Número extranjero: primero el aviso "solo atendemos Perú", como la bienvenida.
  if (deps && contacto && esNumeroExtranjero(contacto.phone)) {
    const aviso = await deps.avisoPeru()
    if (aviso) {
      const interp = await interpretar(db, input, estado, contenido)
      if (interp) aplicar(estado, interp, contenido, ahora)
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

  await nota(db, input, `Fin de semana (${cuando}): en vez de la bienvenida con menú se envía el saludo corto.`)
  return procesarEtapa(db, input, estado, ahora, contacto, deps, contenido)
}

function fechaDe(d: Date): string {
  return new Date(d.getTime() - 5 * 60 * 60_000).toISOString().slice(0, 10)
}

function minutosDe(d: Date): number {
  const l = new Date(d.getTime() - 5 * 60 * 60_000)
  return l.getUTCHours() * 60 + l.getUTCMinutes()
}

/** Día de la llamada: el que pidió o el siguiente hábil. */
function fechaLlamada(estado: EstadoFinde, ahora: Date): string {
  return estado.fecha ?? diaLlamada(ahora, HORARIO_DERIVACION.esFeriado)
}

/** Datos que faltan, sin los que dijo que no quiere dar. */
function pendientes(estado: EstadoFinde): DatoPedido[] {
  return datosFaltantes(estado.datos).filter((k) => !estado.noDa.includes(k))
}

/** Lo último que el bot le preguntó (contexto para la IA). */
function preguntaActual(estado: EstadoFinde): string | null {
  if (estado.etapa === 'datos') {
    if (!estado.saludoEnviado) return null
    const faltan = pendientes(estado)
    return estado.pidioDatos && faltan.length ? textoPedirFaltantes(faltan) : TEXTO_SALUDO
  }
  if (estado.etapa === 'celular') return ASK_PHONE_TEXT
  if (estado.etapa === 'hora') return TEXTO_REPREGUNTA_HORA
  return null
}

/**
 * Con los datos completos: pide el celular si el contacto no tiene, luego
 * el aviso de Perú si el número es extranjero, y recién entonces la hora
 * (o confirma directo si ya la dio).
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
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  if (deps && contacto && esNumeroExtranjero(contacto.phone) && !estado.peruConfirmado) {
    const aviso = estado.aviso ?? (await deps.avisoPeru())
    if (aviso) {
      estado.aviso = aviso
      estado.etapa = 'peru'
      await enviarAviso(input, aviso)
      await nota(db, input, 'Número extranjero: antes de la hora se envía el aviso "solo atendemos Perú" de la bienvenida.')
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
  }
  estado.fecha = fechaLlamada(estado, ahora)
  // Ya dijo la hora (junto con sus datos): se usa directamente.
  if (estado.horaPedida !== null) return confirmarLlamada(db, input, estado, estado.horaPedida)
  estado.etapa = 'hora'
  await enviar(input, textoPreguntaHora(estado.fecha))
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return CONSUMIDO
}

/** Confirma y programa la llamada. `minutos` null = hora por defecto (9:00). */
async function confirmarLlamada(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  minutos: number | null,
): Promise<DispatchInboundResult> {
  const fecha = estado.fecha ?? diaLlamada(new Date(estado.inicio), HORARIO_DERIVACION.esFeriado)
  const aj = minutos === null ? { minutos: LLAMADA_POR_DEFECTO, ajustada: false } : ajustarHora(minutos)
  const mensaje =
    minutos === null
      ? textoConfirmacionPorDefecto(fecha, aj.minutos, estado.telefonoLlamada)
      : aj.ajustada
        ? textoConfirmacionAjustada(fecha, aj.minutos, estado.telefonoLlamada)
        : textoConfirmacion(fecha, aj.minutos, estado.telefonoLlamada)
  estado.fecha = fecha
  estado.minutos = aj.minutos
  estado.etapa = 'listo'
  await enviar(input, mensaje)
  await guardarDatosContacto(db, input, estado.datos)
  await programarLlamada(db, input, fecha, aj.minutos, estado)
  await guardarEstado(db, input.accountId, input.contactId, estado)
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
    const faltan = pendientes(estado)
    if (faltan.length === 0) return siguientePaso(db, input, estado, ahora, contacto, deps)
    if (faltan.length < DATOS_PEDIDOS.length) {
      estado.pidioDatos = true
      await enviar(input, textoSaludoFaltantes(faltan))
    } else {
      await enviar(input, TEXTO_SALUDO)
    }
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  return siguientePaso(db, input, estado, ahora, contacto, deps)
}

/**
 * Respuesta del cliente mientras el flujo espera el aviso de Perú, sus
 * datos, su celular o la hora, o después de confirmada la llamada.
 * Devuelve null si no hay un flujo de fin de semana en curso (o si lo
 * que escribe lo responde la IA general).
 */
export async function responderFindeSiToca(
  db: Db,
  input: DispatchInboundInput,
  deps?: FindeDeps,
): Promise<DispatchInboundResult | null> {
  const ahora = ahoraFinde()
  if (!ahora) {
    // Con FINDE_LLAMADA apagado no se lee nada (el WhatsApp real sigue igual).
    if (findeLlamadaHabilitada()) await cerrarSiQuedoAMedias(db, input)
    return null
  }
  const estado = await cargarEstado(db, input.accountId, input.contactId)
  if (!estadoVigente(estado, ahora)) return null
  if (estado.etapa === 'listo') {
    if (!estado.atc) {
      const contenido = await contenidoMensaje(db, input.accountId, input.conversationId, input.message)
      return contenido ? trasConfirmada(db, input, estado, ahora, contenido) : null
    }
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

  const propio = await contenidoMensaje(db, input.accountId, input.conversationId, input.message)
  if (!propio) return null
  return conRafaga(db, input, propio, (contenido) => procesarRespuesta(db, input, deps, ahora, contenido), deps)
}

/** Procesa lo que escribió (o la ráfaga) con el estado recién leído. */
async function procesarRespuesta(
  db: Db,
  input: DispatchInboundInput,
  deps: FindeDeps | undefined,
  ahora: Date,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult | null> {
  const estado = await cargarEstado(db, input.accountId, input.contactId)
  if (!estadoVigente(estado, ahora)) return null
  if (estado.etapa === 'listo') return estado.atc ? null : trasConfirmada(db, input, estado, ahora, contenido)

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

  if (deps && contacto && texto) {
    if (debeClasificar(estado, texto, esNumeroExtranjero(contacto.phone))) {
      if (await salirSiEsAtc(db, input, deps, estado, contacto)) return CONSUMIDO
    } else {
      await nota(db, input, NOTA_RESPUESTA_CORTA)
    }
  }
  return procesarEtapa(db, input, estado, ahora, contacto, deps, contenido)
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
  'Reclasificado como cliente con toda la conversación: retoma el flujo de fin de semana donde quedó y queda como cliente ' +
  '(lo que dijo antes ya no lo saca como ATC). ' +
  'Si el chat ya hubiera pasado a ATC, se avisaría a ATC como alerta "reclasificado" (sin un segundo lead); ' +
  'si sigue en la cola del lunes, la derivación lo clasifica con toda la conversación.'

/** Repite lo que el flujo esperaba (sin repetir si ya es lo último que dijo el bot). */
async function repreguntar(db: Db, input: DispatchInboundInput, estado: EstadoFinde): Promise<DispatchInboundResult> {
  await nota(db, input, NOTA_AUDIO_SIN_CONTENIDO)
  if (estado.etapa === 'peru') {
    if (estado.aviso) await enviarAviso(input, estado.aviso)
    return CONSUMIDO
  }
  const faltan = pendientes(estado)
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
 * atender, queda marcado como cliente confirmado y el flujo sigue donde
 * quedó con este mismo mensaje (también si salió con el primer mensaje:
 * pide los datos y luego la hora).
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
  estado.clienteConfirmado = true
  // Salió con el primer mensaje: el saludo no se envió; se pide lo que falta.
  estado.saludoEnviado = true
  return procesarEtapa(db, input, estado, ahora, contacto, deps, contenido)
}

/** Una sola llamada a la IA por mensaje (sin IA para un simple "hola" u "ok"). */
async function interpretar(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  contenido: ContenidoFinde,
): Promise<InterpretacionFinde | null> {
  if (!contenido.texto && !contenido.imagen) return null
  if (!contenido.imagen && intencionPorReglas(contenido.texto) === 'saludo') return interpretacionSinIa(contenido.texto)
  // Respuesta corta que las reglas ya entienden ("a las 10", "987654321"): sin IA.
  if (!contenido.imagen && respuestaCortaSinSenal(contenido.texto)) {
    const t = contenido.texto
    const horaClara =
      estado.etapa === 'hora' && interpretarHora(sinTelefono(t), { esperaHora: true }).tipo !== 'nada'
    const celularClaro = estado.etapa === 'celular' && classifyTypedPhone(t).kind === 'phone'
    if (horaClara || celularClaro) return interpretacionSinIa(t)
  }
  return interpretarMensajeFinde(db, input.accountId, input.conversationId, {
    texto: contenido.texto,
    imagen: contenido.imagen,
    pregunta: preguntaActual(estado),
  })
}

interface Aplicado {
  /** El mensaje trajo algún dato nuevo (o dijo qué dato no da). */
  aporto: boolean
  hora: HoraInterpretada
  diaCambiado: boolean
  telefono: boolean
}

/** Aplica al estado lo que trajo el mensaje: datos, datos que no da, teléfono, día y hora. */
function aplicar(estado: EstadoFinde, interp: InterpretacionFinde, contenido: ContenidoFinde, ahora: Date): Aplicado {
  const texto = contenido.texto
  const antes = JSON.stringify(estado.datos)
  const faltabaNombre = estado.datos.nombre === null && !estado.noDa.includes('nombre')
  estado.datos = unirDatos(estado.datos, interp.datos)
  if (contenido.esImagen && !estado.datos.tipo) estado.datos.tipo = 'producto'
  let aporto = JSON.stringify(estado.datos) !== antes

  const noDa = [...new Set([...interp.noDa, ...datosQueNoDa(texto)])].filter((k) => !estado.noDa.includes(k))
  if (noDa.length) {
    estado.noDa = [...estado.noDa, ...noDa]
    aporto = true
  }

  // Teléfono para la llamada (en la etapa del celular lo maneja esa etapa).
  let telefono = false
  if (estado.etapa !== 'celular' && texto) {
    const tp = telefonoEnTexto(texto)
    if (tp) {
      estado.telefonoLlamada = tp
      telefono = true
      aporto = true
    }
  }

  // Día hábil pedido ("el martes", "el lunes no puedo, el martes").
  let diaCambiado = false
  const dia = diaPedido(texto, ahora) ?? interp.dia
  if (dia) {
    const fecha = fechaDelDiaPedido(ahora, dia, HORARIO_DERIVACION.esFeriado)
    diaCambiado = fecha !== estado.fecha
    estado.fecha = fecha
  }

  // Hora: primero las reglas (sin el número de teléfono), luego la IA.
  let hora = interpretarHora(sinTelefono(texto), { esperaHora: estado.etapa === 'hora' && !telefono })
  if (hora.tipo === 'nada') hora = interp.hora
  if (hora.tipo === 'hora') estado.horaPedida = hora.minutos

  // "jimmy" a "tu nombre": nombre suelto si la IA no reconoció nada.
  if (!aporto && faltabaNombre && hora.tipo === 'nada' && !dia && estado.etapa === 'datos' && estado.saludoEnviado) {
    const nombre = nombreSuelto(texto)
    if (nombre) {
      estado.datos = { ...estado.datos, nombre }
      aporto = true
    }
  }
  return { aporto, hora, diaCambiado, telefono }
}

/** Intención final: lo que reconocen las reglas manda; si no, la IA. */
function intencionDe(texto: string, interp: InterpretacionFinde | null): IntencionFinde | null {
  return intencionPorReglas(texto) ?? interp?.intencion ?? null
}

/**
 * Mensajes previos a la pregunta pendiente: idioma, insulto, "llámenme
 * ya", precio (nunca se da), pregunta (respuesta breve de la IA).
 */
async function respuestasPrevias(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  intencion: IntencionFinde | null,
  interp: InterpretacionFinde | null,
  texto: string,
): Promise<string[]> {
  const fecha = fechaLlamada(estado, ahora)
  const out: string[] = []
  if (interp?.otroIdioma) out.push(TEXTO_OTRO_IDIOMA)
  if (intencion === 'insulto') out.push(TEXTO_INSULTO)
  if (intencion === 'llamar_ya') out.push(textoLlamarYa(fecha))
  if (intencion === 'precio') out.push(textoPrecio(fecha))
  if (intencion === 'pregunta') {
    out.push((await responderPreguntaFinde(db, input.accountId, input.conversationId, texto)) ?? textoPreguntaParaAsesor(fecha))
  }
  return out
}

/** Cancela: sin llamada, despedida corta. */
async function terminarCancelado(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
): Promise<DispatchInboundResult> {
  estado.etapa = 'listo'
  estado.cancelado = true
  await cancelarLlamada(db, input)
  await enviar(input, TEXTO_CANCELADO)
  await notaAsesor(db, input, 'el cliente canceló (ya no lo necesita); no hay llamada programada.')
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return CONSUMIDO
}

/** No quiere llamada: sin llamada, nota "prefiere WhatsApp", cola normal del lunes. */
async function terminarSinLlamada(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
): Promise<DispatchInboundResult> {
  const fecha = fechaLlamada(estado, ahora)
  estado.etapa = 'listo'
  estado.preferenciaWhatsapp = true
  await cancelarLlamada(db, input)
  await enviar(input, textoNoLlamada(fecha))
  await guardarDatosContacto(db, input, estado.datos)
  await notaAsesor(db, input, `prefiere WhatsApp, no quiere llamada. Escríbele por este chat. Datos: ${resumenDatos(estado.datos)}.`)
  await guardarEstado(db, input.accountId, input.contactId, estado)
  return CONSUMIDO
}

/** Procesa el mensaje según la etapa (ya clasificado como cliente). */
async function procesarEtapa(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contacto: ContactoFinde | null,
  deps: FindeDeps | undefined,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult> {
  const texto = contenido.texto
  if (estado.etapa === 'peru') return etapaPeru(db, input, estado, ahora, contacto, deps, contenido)

  const interp = await interpretar(db, input, estado, contenido)
  const intencion = intencionDe(texto, interp)
  if (intencion === 'cancelar') return terminarCancelado(db, input, estado)
  if (intencion === 'no_llamada') return terminarSinLlamada(db, input, estado, ahora)

  const ap = interp
    ? aplicar(estado, interp, contenido, ahora)
    : { aporto: false, hora: { tipo: 'nada' } as HoraInterpretada, diaCambiado: false, telefono: false }
  if (!interp && contenido.esImagen && !estado.datos.tipo) {
    estado.datos.tipo = 'producto'
    ap.aporto = true
  }
  if (ap.telefono) await nota(db, input, `Dio otro número para la llamada: ${estado.telefonoLlamada}. Se muestra al asesor.`)
  if (interp?.otraLinea && !estado.otraLinea) {
    estado.otraLinea = interp.otraLinea
    await notaAsesor(db, input, `pide un producto de otra línea (${interp.otraLinea}); evalúa derivarlo a esa línea.`)
  }

  const previas = await respuestasPrevias(db, input, estado, ahora, intencion, interp, texto)
  // Primer mensaje con saludo pendiente: primero el saludo, luego la respuesta.
  const saludoPrimero = estado.etapa === 'datos' && !estado.saludoEnviado && pendientes(estado).length > 0
  if (!saludoPrimero) for (const p of previas) await enviar(input, p)
  const desvio = previas.length > 0

  if (estado.etapa === 'datos') {
    const faltan = pendientes(estado)
    // Primer mensaje (o retomado tras reclasificar sin saludo).
    if (!estado.saludoEnviado) {
      estado.saludoEnviado = true
      if (faltan.length === 0) return siguientePaso(db, input, estado, ahora, contacto, deps)
      if (ap.aporto) {
        estado.pidioDatos = true
        await enviar(input, textoSaludoFaltantes(faltan))
      } else {
        await enviar(input, TEXTO_SALUDO)
      }
      for (const p of previas) await enviar(input, p)
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    if (faltan.length > 0) {
      if (!estado.pidioDatos) {
        estado.pidioDatos = true
        await enviar(input, textoPedirFaltantes(faltan))
        await guardarEstado(db, input.accountId, input.contactId, estado)
        return CONSUMIDO
      }
      const sigueHablando = ap.aporto || desvio || intencion === 'saludo'
      if (sigueHablando && estado.repreguntasDatos < MAX_REPREGUNTAS_DATOS) {
        estado.repreguntasDatos += 1
        await enviar(input, textoPedirFaltantes(faltan))
        await guardarEstado(db, input.accountId, input.contactId, estado)
        return CONSUMIDO
      }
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
    // Preguntó otra cosa: se responde y se vuelve a pedir, sin contar.
    if (desvio) {
      await enviar(input, ASK_PHONE_TEXT)
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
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
  estado.fecha = fechaLlamada(estado, ahora)
  if (ap.hora.tipo === 'hora') return confirmarLlamada(db, input, estado, ap.hora.minutos)
  if (estado.horaPedida !== null) return confirmarLlamada(db, input, estado, estado.horaPedida)
  // "cualquier hora", "cuando puedan": a primera hora (9:00).
  if (ap.hora.tipo === 'vaga') return confirmarLlamada(db, input, estado, null)
  // Cambió el día o preguntó otra cosa: se vuelve a pedir la hora, sin contar.
  if (ap.diaCambiado) {
    await enviar(input, `Perfecto, el ${nombreDia(estado.fecha)}. ${TEXTO_REPREGUNTA_HORA}`)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  if (desvio || ap.telefono) {
    await enviar(input, TEXTO_REPREGUNTA_HORA)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  if (!estado.repreguntoHora) {
    estado.repreguntoHora = true
    await enviar(input, TEXTO_REPREGUNTA_HORA)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  return confirmarLlamada(db, input, estado, null)
}

/** Etapa del aviso de Perú (número extranjero). */
async function etapaPeru(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contacto: ContactoFinde | null,
  deps: FindeDeps | undefined,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult> {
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
  if (contenido.texto.length >= 8 || contenido.imagen) {
    const interp = await interpretar(db, input, estado, contenido)
    if (interp) aplicar(estado, interp, contenido, ahora)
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

const QUIERE_CAMBIAR = /\b(mejor|cambi\w*|otra hora|otro dia|reprogram\w*|puede ser|podria ser|mover|muev\w*|adelant\w*|atras\w*|en vez)\b/

/**
 * Escribe después de confirmada la llamada (o de terminar el flujo):
 *   - cancela → se cancela la llamada pendiente y despedida;
 *   - no quiere llamada → se cancela, nota "prefiere WhatsApp";
 *   - cambia la hora o el día → se reprograma y confirma;
 *   - da otro número → se guarda para la llamada y confirma;
 *   - "¿a qué hora me llaman?" → recuerda la hora;
 *   - precio → nunca se da; "llámenme ya" → horario del equipo.
 * Lo demás (preguntas, "ok gracias") → null: la despedida corta o la IA
 * general, sin reiniciar el flujo.
 */
async function trasConfirmada(
  db: Db,
  input: DispatchInboundInput,
  estado: EstadoFinde,
  ahora: Date,
  contenido: ContenidoFinde,
): Promise<DispatchInboundResult | null> {
  const texto = contenido.texto
  if (!texto || estado.cancelado || estado.sinCelular) return null
  const fecha = fechaLlamada(estado, ahora)
  const regla = intencionPorReglas(texto)
  const programada = estado.minutos !== null && !estado.preferenciaWhatsapp

  if (regla === 'cancelar') return terminarCancelado(db, input, estado)
  if (estado.preferenciaWhatsapp) {
    if (regla === 'precio') {
      await enviar(input, textoPrecio(fecha))
      return CONSUMIDO
    }
    return null
  }
  if (!programada || estado.minutos === null) return null
  if (regla === 'no_llamada') return terminarSinLlamada(db, input, estado, ahora)
  if (regla === 'precio') {
    await enviar(input, textoPrecio(fecha))
    return CONSUMIDO
  }
  if (regla === 'llamar_ya') {
    await enviar(input, `${textoLlamarYa(fecha)} ${textoRecordatorio(fecha, estado.minutos, estado.telefonoLlamada)}`)
    return CONSUMIDO
  }

  // Otro número para la llamada.
  const nuevoTelefono = telefonoEnTexto(texto)
  // Cambio de hora o de día: reglas; la IA solo si dice que quiere cambiar.
  let hora = interpretarHora(sinTelefono(texto))
  let dia = diaPedido(texto, ahora)
  if (hora.tipo === 'nada' && !dia && !nuevoTelefono && QUIERE_CAMBIAR.test(normalizarSimple(texto))) {
    const interp = await interpretarMensajeFinde(db, input.accountId, input.conversationId, {
      texto,
      imagen: null,
      pregunta: textoRecordatorio(fecha, estado.minutos, estado.telefonoLlamada),
    })
    hora = interp.hora
    dia = interp.dia
  }
  if (hora.tipo === 'hora' || dia || nuevoTelefono) {
    if (nuevoTelefono) estado.telefonoLlamada = nuevoTelefono
    if (dia) estado.fecha = fechaDelDiaPedido(ahora, dia, HORARIO_DERIVACION.esFeriado)
    const nuevaFecha = estado.fecha ?? fecha
    const aj = hora.tipo === 'hora' ? ajustarHora(hora.minutos) : { minutos: estado.minutos, ajustada: false }
    estado.fecha = nuevaFecha
    estado.minutos = aj.minutos
    if (hora.tipo === 'hora') estado.horaPedida = hora.minutos
    await enviar(
      input,
      aj.ajustada
        ? textoConfirmacionAjustada(nuevaFecha, aj.minutos, estado.telefonoLlamada)
        : textoReprogramada(nuevaFecha, aj.minutos, estado.telefonoLlamada),
    )
    await nota(db, input, `Llamada reprogramada: ${nombreDia(nuevaFecha)} ${horaLegible(aj.minutos)}${estado.telefonoLlamada ? ` al ${estado.telefonoLlamada}` : ''}.`)
    await programarLlamada(db, input, nuevaFecha, aj.minutos, estado)
    await guardarEstado(db, input.accountId, input.contactId, estado)
    return CONSUMIDO
  }
  if (regla === 'consulta_llamada') {
    await enviar(input, textoRecordatorio(fecha, estado.minutos, estado.telefonoLlamada))
    return CONSUMIDO
  }
  return null
}

/**
 * Celular peruano escrito en el mensaje (9 dígitos que empiezan con 9,
 * con o sin 51, con espacios o guiones), como "51XXXXXXXXX"; o null.
 * Acepta texto alrededor ("llámenme al 912 345 678 a las 10").
 */
export function telefonoEnTexto(texto: string): string | null {
  const m = texto.match(/(?<!\d)(?:\+?51[\s.-]?)?(9\d{2})[\s.-]?(\d{3})[\s.-]?(\d{3})(?![\d])/)
  return m ? `51${m[1]}${m[2]}${m[3]}` : null
}

/** El texto sin números de teléfono (para no leer "987 654 321" como hora). */
function sinTelefono(texto: string): string {
  return texto.replace(/\+?\d[\d\s\-().]{6,}\d/g, ' ')
}

function normalizarSimple(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
}

export const NOTA_CIERRE_LUNES =
  'Llegó el lunes 8:00 con el flujo de fin de semana a medias: se cierra con los datos que dio y sigue la derivación normal.'

/**
 * Lunes 8:00 (o cualquier momento fuera de la ventana) con el flujo a
 * medias: se cierra con lo que haya (los datos ya están en las variables
 * del contacto) y el motor sigue con la derivación y la bienvenida normales.
 */
async function cerrarSiQuedoAMedias(db: Db, input: DispatchInboundInput): Promise<void> {
  try {
    const estado = await cargarEstado(db, input.accountId, input.contactId)
    if (!estado || estado.etapa === 'listo' || !estadoVigente(estado, new Date())) return
    estado.etapa = 'listo'
    await guardarEstado(db, input.accountId, input.contactId, estado)
    if (resumenDatos(estado.datos) !== 'sin nombre') {
      await notaAsesor(db, input, `datos que dio el fin de semana: ${resumenDatos(estado.datos)}.`)
    }
    console.log('[finde-llamada]', NOTA_CIERRE_LUNES, { conversationId: input.conversationId })
  } catch (err) {
    console.error('[finde-llamada] cierre del lunes:', err instanceof Error ? err.message : err)
  }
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

async function asesorDelChat(db: Db, conversationId: string): Promise<{ id: string; nombre: string | null } | null> {
  const { data } = await db.from('conversations').select('assigned_agent_id').eq('id', conversationId).maybeSingle()
  // El perfil "@" de los chats sin número no cuenta como asesor.
  const id = await asesorReal(db, (data as { assigned_agent_id: string | null } | null)?.assigned_agent_id)
  if (!id) return null
  const { data: p } = await db.from('profiles').select('full_name').eq('user_id', id).maybeSingle()
  return { id, nombre: (p as { full_name: string | null } | null)?.full_name ?? null }
}

/** Lo que se guarda en llamadas_programadas.datos (JSONB): datos + número y línea. */
function datosLlamada(estado: EstadoFinde): Record<string, unknown> {
  return {
    ...estado.datos,
    ...(estado.telefonoLlamada ? { telefono_llamada: estado.telefonoLlamada } : {}),
    ...(estado.otraLinea ? { otra_linea: estado.otraLinea } : {}),
  }
}

/**
 * Programa la llamada. En modo prueba solo deja la nota del simulador.
 * Una sola llamada pendiente por conversación: si ya había, se actualiza
 * (así se reprograma). Si el chat ya tiene asesor (cliente que vuelve),
 * la llamada queda asignada a él.
 */
async function programarLlamada(
  db: Db,
  input: DispatchInboundInput,
  fecha: string,
  minutos: number,
  estado: EstadoFinde,
): Promise<void> {
  const horaProgramada = instanteLima(fecha, minutos)
  const asesor = await asesorDelChat(db, input.conversationId).catch(() => null)

  if (enModoPrueba()) {
    const lideres = (await cargarLideres(db, input.accountId))
      .map((l) => l.full_name)
      .filter((n): n is string => Boolean(n))
    const nombresLideres = (lideres.length ? lideres : lideresConfig()).join(' y ')
    await registrarNotaPrueba(
      db,
      input.conversationId,
      `Se programaría llamada ${nombreDia(fecha)} ${horaLegible(minutos)}${
        estado.telefonoLlamada ? ` al ${estado.telefonoLlamada}` : ''
      } · se avisaría a ${
        asesor ? (asesor.nombre ?? 'su asesor') : 'el asesor que reciba el chat en la derivación de las 8:00'
      } y, si no marca "Ya llamé" en ${ESCALAR_TRAS_MIN} min, a ${nombresLideres}.`,
    )
    return
  }

  const datos = datosLlamada(estado)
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
    ? await db
        .from('llamadas_programadas')
        .update({ hora_programada: horaProgramada.toISOString(), datos, avisado_at: null, updated_at: new Date().toISOString() })
        .eq('id', id)
    : await db.from('llamadas_programadas').insert({
        account_id: input.accountId,
        contact_id: input.contactId,
        conversation_id: input.conversationId,
        hora_programada: horaProgramada.toISOString(),
        datos,
        estado: 'pendiente',
        ...(asesor ? { asignado_a: asesor.id } : {}),
      })
  if (error) console.error('[finde-llamada] no se pudo programar la llamada:', error.message)
}

/** Cancela (borra) la llamada pendiente de la conversación, si la hay. */
async function cancelarLlamada(db: Db, input: DispatchInboundInput): Promise<void> {
  if (enModoPrueba()) {
    await registrarNotaPrueba(db, input.conversationId, 'Se cancelaría la llamada pendiente (si la había): no se avisa a nadie.')
    return
  }
  const { error } = await db
    .from('llamadas_programadas')
    .delete()
    .eq('conversation_id', input.conversationId)
    .eq('estado', 'pendiente')
  if (error) console.error('[finde-llamada] no se pudo cancelar la llamada:', error.message)
}
