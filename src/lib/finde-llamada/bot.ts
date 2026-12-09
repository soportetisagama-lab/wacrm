import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendText } from '@/lib/flows/meta-send'
import type { DispatchInboundInput, DispatchInboundResult } from '@/lib/flows/types'
import { HORARIO_DERIVACION } from '@/lib/derivacion-auto'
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
// El estado del flujo se guarda por contacto en flow_contact_state
// (known_vars.__finde_llamada), así funciona igual en prueba y en real.
// ============================================================

export const CLAVE_ESTADO = '__finde_llamada'
/** Un estado más viejo que esto ya no es de este fin de semana. */
const VIGENCIA_MS = 3 * 24 * 60 * 60_000

type Db = SupabaseClient

export interface EstadoFinde {
  etapa: 'datos' | 'hora' | 'listo'
  /** Instante (ISO) en que empezó el flujo ("ahora" simulado en prueba). */
  inicio: string
  pidioDatos: boolean
  repreguntoHora: boolean
  datos: DatosFinde
  /** Día de la llamada, "AAAA-MM-DD" (Lima). */
  fecha: string | null
  /** Minutos desde las 00:00 de la hora acordada. */
  minutos: number | null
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

export function estadoDe(raw: unknown): EstadoFinde | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (r.etapa !== 'datos' && r.etapa !== 'hora' && r.etapa !== 'listo') return null
  if (typeof r.inicio !== 'string') return null
  return {
    etapa: r.etapa,
    inicio: r.inicio,
    pidioDatos: r.pidioDatos === true,
    repreguntoHora: r.repreguntoHora === true,
    datos: unirDatos(DATOS_VACIOS, datosDe(r.datos)),
    fecha: typeof r.fecha === 'string' ? r.fecha : null,
    minutos: typeof r.minutos === 'number' ? r.minutos : null,
  }
}

export function estadoVigente(estado: EstadoFinde | null, ahora: Date): estado is EstadoFinde {
  if (!estado) return false
  const inicio = new Date(estado.inicio).getTime()
  return !Number.isNaN(inicio) && Math.abs(ahora.getTime() - inicio) < VIGENCIA_MS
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

const CONSUMIDO: DispatchInboundResult = { consumed: true, outcome: 'finde_llamada' }

/**
 * Reemplaza la bienvenida (first_inbound_message / returning_message)
 * cuando el flujo de fin de semana está activo. Devuelve null si no toca
 * (el motor sigue con la bienvenida normal). Si el flujo ya se hizo este
 * fin de semana, no repite el saludo ni muestra el menú: la IA responde.
 */
export async function iniciarFindeSiToca(db: Db, input: DispatchInboundInput): Promise<DispatchInboundResult | null> {
  const ahora = ahoraFinde()
  if (!ahora || input.message.kind !== 'text') return null
  const previo = await cargarEstado(db, input.accountId, input.contactId)
  if (estadoVigente(previo, ahora)) return { consumed: false, outcome: 'no_match' }

  const texto = input.message.text.trim()
  const datos = texto.length >= 8
    ? unirDatos(DATOS_VACIOS, await extraerDatosFinde(db, input.accountId, input.conversationId, texto))
    : { ...DATOS_VACIOS }

  const estado: EstadoFinde = {
    etapa: 'datos',
    inicio: ahora.toISOString(),
    pidioDatos: false,
    repreguntoHora: false,
    datos,
    fecha: null,
    minutos: null,
  }
  await enviar(input, TEXTO_SALUDO)
  if (enModoPrueba()) {
    await registrarNotaPrueba(
      db,
      input.conversationId,
      `Fin de semana (${nombreDia(fechaDe(ahora))} ${horaLegible(minutosDe(ahora))}): en vez de la bienvenida con menú se envía el saludo corto.`,
    )
  }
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
 * Respuesta del cliente mientras el flujo espera sus datos o la hora.
 * Devuelve null si no hay un flujo de fin de semana en curso.
 */
export async function responderFindeSiToca(
  db: Db,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  const ahora = ahoraFinde()
  if (!ahora || input.message.kind !== 'text') return null
  const estado = await cargarEstado(db, input.accountId, input.contactId)
  if (!estadoVigente(estado, ahora) || estado.etapa === 'listo') return null
  const texto = input.message.text.trim()
  if (!texto) return null

  if (estado.etapa === 'datos') {
    estado.datos = unirDatos(
      estado.datos,
      await extraerDatosFinde(db, input.accountId, input.conversationId, texto),
    )
    const faltan = datosFaltantes(estado.datos)
    if (faltan.length > 0 && !estado.pidioDatos) {
      estado.pidioDatos = true
      await enviar(input, textoPedirFaltantes(faltan))
      await guardarEstado(db, input.accountId, input.contactId, estado)
      return CONSUMIDO
    }
    await guardarDatosContacto(db, input, estado.datos)
    estado.fecha = diaLlamada(ahora, HORARIO_DERIVACION.esFeriado)
    estado.etapa = 'hora'
    await enviar(input, textoPreguntaHora(estado.fecha))
    await guardarEstado(db, input.accountId, input.contactId, estado, varsDeDatos(estado.datos))
    return CONSUMIDO
  }

  // etapa 'hora'
  const fecha = estado.fecha ?? diaLlamada(ahora, HORARIO_DERIVACION.esFeriado)
  let hora = interpretarHora(texto)
  if (hora.tipo === 'nada') hora = await interpretarHoraIa(db, input.accountId, input.conversationId, texto)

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
