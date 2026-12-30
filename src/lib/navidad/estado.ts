import { DESPEDIDA_PROVINCIA } from './linea'
import {
  horaEnvio,
  horaPreferida,
  horaRecordatorio,
  MENSAJE_31,
  PASOS_NAVIDAD,
  REGRESO_ASESORES,
  RESPUESTAS_31,
  TEXTO_RECORDATORIO,
  VENTANA_MIN,
} from './secuencia'
import { detectarUbicacion } from './ubicacion'

// ============================================================
// Envío real de Año Nuevo: qué toca enviar en un chat según los mensajes
// que ya tiene guardados. Sin marcas aparte: lo enviado se reconoce por
// su texto o por el nombre de la plantilla. Funciones puras.
// ============================================================

const HORA = 60
const DIA = 24 * HORA
/** 31/12/2026 00:00 en Lima. */
export const INICIO_MS = Date.UTC(2026, 11, 31, 5)

export const PLANTILLAS: Readonly<Record<number, string>> = {
  0: 'anio_nuevo_2027_saludo',
  2: 'anio_nuevo_2027_proyecto',
}
export const PASO_PROYECTO = 2
export const PASO_LLAMADA = 3
const PRINCIPALES = PASOS_NAVIDAD.flatMap((p, i) => (p.seguimiento ? [] : [i]))

const SEPARACION_MIN = 4 * HORA
const DESDE = 8 * HORA
const HASTA_MENSAJE = 21 * HORA
const HASTA_RECORDATORIO = 21 * HORA + 30
const HASTA_PLANTILLA = 20 * HORA
/** No se interrumpe a quien acaba de escribir. */
const PAUSA_MIN = 10
/** Con menos que esto, el chat podría cerrarse antes de que llegue. */
const COLCHON_MIN = 3

export function minutoNavidad(fecha: Date): number {
  return Math.floor((fecha.getTime() - INICIO_MS) / 60_000)
}

/** Encendido por fecha (ANIO_NUEVO_ENVIO=0 lo apaga): entre el 31 (00:00) y el lunes 4 (08:00). */
export function navidadEnCurso(
  ahora: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.ANIO_NUEVO_ENVIO?.trim() === '0') return false
  const minuto = minutoNavidad(ahora)
  return minuto >= 0 && minuto < REGRESO_ASESORES
}

/** Fila de `messages`, solo lo que hace falta. */
export interface FilaMensaje {
  sender_type: string
  content_type: string | null
  content_text: string | null
  template_name?: string | null
  interactive_reply_id?: string | null
  ai_generated?: boolean | null
  created_at: string
}

export interface EstadoNavidad {
  /** Último mensaje del cliente, o null si no escribió desde el 31. */
  ultima: number | null
  /** Hora del día en que suele escribir. */
  habitual: number
  /** Paso => minuto en que se envió. */
  enviados: Map<number, number>
  ultimoEnvio: { paso: number; minuto: number; recordatorio: boolean } | null
  ultimoHumano: number | null
  /** Ya se sabe si está en Lima o en provincia (o ya se le preguntó dos veces). */
  ubicacion: boolean
  /** Está en provincia y la línea no la atiende. */
  provincia: boolean
}

function pasoDe(m: FilaMensaje): number | null {
  for (const [paso, nombre] of Object.entries(PLANTILLAS)) if (m.template_name === nombre) return Number(paso)
  const i = PASOS_NAVIDAD.findIndex((p) => p.mensaje.body === m.content_text)
  return i >= 0 ? i : null
}

/** `filas` en orden, de la más antigua a la más reciente. */
export function leerEstado(filas: readonly FilaMensaje[]): EstadoNavidad {
  const e: EstadoNavidad = {
    ultima: null,
    habitual: 0,
    enviados: new Map(),
    ultimoEnvio: null,
    ultimoHumano: null,
    ubicacion: false,
    provincia: false,
  }
  let preguntas = 0
  let primerDia: number | null = null
  for (const m of filas) {
    const minuto = minutoNavidad(new Date(m.created_at))
    if (minuto < 0) continue
    if (m.sender_type === 'customer') {
      e.ultima = minuto
      const dia = Math.floor(minuto / DIA)
      primerDia ??= dia
      if (dia === primerDia) e.habitual = minuto % DIA
      const id = m.interactive_reply_id
      if (id === 'an31_lima') {
        e.ubicacion = true
        e.provincia = false
      } else if (id === 'an31_provincia') {
        e.ubicacion = true
        e.provincia = DESPEDIDA_PROVINCIA !== null
      } else if (m.content_text && detectarUbicacion(m.content_text)) {
        e.ubicacion = true
      }
      continue
    }
    if (m.sender_type === 'agent') {
      e.ultimoHumano = minuto
      continue
    }
    const paso = pasoDe(m)
    if (paso !== null) {
      if (!e.enviados.has(paso)) e.enviados.set(paso, minuto)
      e.ultimoEnvio = { paso, minuto, recordatorio: false }
    } else if (m.content_text === TEXTO_RECORDATORIO) {
      e.ultimoEnvio = { paso: e.ultimoEnvio?.paso ?? 0, minuto, recordatorio: true }
    } else if (m.content_text === RESPUESTAS_31.an31_lima) {
      e.ubicacion = true
      e.provincia = false
    } else if (DESPEDIDA_PROVINCIA !== null && m.content_text === DESPEDIDA_PROVINCIA) {
      e.ubicacion = true
      e.provincia = true
    } else if (m.content_type === 'interactive' && /lima.*provincia/i.test(m.content_text ?? '')) {
      if (++preguntas >= 2) e.ubicacion = true
    } else if (m.ai_generated) {
      // La IA solo responde sin botones cuando ya sabe dónde está.
      e.ubicacion = true
    }
  }
  return e
}

export interface EnvioPendiente {
  tipo: 'mensaje' | 'recordatorio' | 'plantilla'
  paso: number
}

/** Qué enviar ahora mismo, o null. Mismas reglas que la prueba (secuencia.ts). */
export function decidirEnvio(e: EstadoNavidad, ahora: number): EnvioPendiente | null {
  if (e.ultima === null || e.provincia || ahora < 0 || ahora >= REGRESO_ASESORES) return null
  if (ahora - e.ultima < PAUSA_MIN) return null
  const hora = ahora % DIA
  if (hora < DESDE) return null
  const cierre = e.ultima + VENTANA_MIN

  if (ahora >= cierre) {
    if (hora >= HASTA_PLANTILLA) return null
    for (const nombre of Object.keys(PLANTILLAS)) {
      const paso = Number(nombre)
      const base = PASOS_NAVIDAD[paso].dia * DIA
      if (e.enviados.has(paso) || ahora < base + horaPreferida(e.habitual) || ahora >= base + DIA) continue
      return { tipo: 'plantilla', paso }
    }
    return null
  }
  if (ahora >= cierre - COLCHON_MIN) return null

  let proximo: { minuto: number; dia: number } | null = null
  for (const paso of PRINCIPALES) {
    const { dia } = PASOS_NAVIDAD[paso]
    if (e.enviados.has(paso) || ahora >= (dia + 1) * DIA) continue
    const minuto = horaEnvio(dia, e.ultima, e.habitual, e.ultimoEnvio?.minuto ?? null)
    if (minuto === null) continue
    if (ahora >= minuto) return hora < HASTA_MENSAJE ? { tipo: 'mensaje', paso } : null
    proximo = { minuto, dia }
    break
  }

  const envio = e.ultimoEnvio
  if (!envio || hora >= HASTA_RECORDATORIO) return null
  if (envio.minuto < e.ultima) {
    // Ya respondió todo, pero el chat se cerraría antes del lunes.
    if (proximo || !e.enviados.has(PASO_PROYECTO)) return null
    const ultimoToque = horaRecordatorio(e.ultima, cierre)
    return ultimoToque !== null && ahora >= ultimoToque ? { tipo: 'recordatorio', paso: PASO_LLAMADA } : null
  }
  if (envio.recordatorio) return null
  const recordatorio = horaRecordatorio(envio.minuto, cierre)
  if (recordatorio === null || ahora < recordatorio) return null
  const sobra =
    proximo !== null && proximo.minuto >= proximo.dia * DIA && proximo.minuto - recordatorio < SEPARACION_MIN
  return sobra ? null : { tipo: 'recordatorio', paso: envio.paso }
}

/** Todos los botones de Año Nuevo: siguen funcionando aunque se toquen otro día. */
const RESPUESTA_POR_BOTON = new Map<string, { paso: number | null; texto: string }>([
  ...MENSAJE_31.buttons.map((b) => [b.id, { paso: null, texto: RESPUESTAS_31[b.id] }] as const),
  ...PASOS_NAVIDAD.flatMap((p, paso) =>
    p.mensaje.buttons.map((b) => [b.id, { paso, texto: p.respuestas[b.id] }] as const),
  ),
])

export function respuestaBoton(id: string): { paso: number | null; texto: string } | null {
  return RESPUESTA_POR_BOTON.get(id) ?? null
}

const sinAdornos = (t: string) =>
  t
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .trim()
    .toLowerCase()

/** Plantilla de Año Nuevo si es lo último que se le envió, o null. */
export function ultimaPlantilla(filas: readonly FilaMensaje[]): string | null {
  const nombre = filas.findLast((m) => m.sender_type !== 'customer')?.template_name ?? ''
  return Object.values(PLANTILLAS).includes(nombre) ? nombre : null
}

/** Id del botón de una de las dos plantillas, según su nombre y el texto tocado. */
export function botonDePlantilla(plantilla: string | null, texto: string): string | null {
  const paso = Object.entries(PLANTILLAS).find(([, nombre]) => nombre === plantilla)?.[0]
  if (paso === undefined) return null
  const boton = PASOS_NAVIDAD[Number(paso)].mensaje.buttons.find((b) => sinAdornos(b.title) === sinAdornos(texto))
  return boton?.id ?? null
}

/** Botón de plantilla que dice eso, sin saber a cuál contesta. */
const botonPorTitulo = (texto: string): string | null =>
  Object.values(PLANTILLAS).reduce<string | null>((id, p) => id ?? botonDePlantilla(p, texto), null)

/** La hora del cliente la pone Meta: su mensaje puede quedar guardado justo antes de una respuesta anterior. */
const DESFASE_MS = 10_000
/** Un turno que no se sabe cuándo empezó: se mira hasta este tiempo antes de la última respuesta. */
const TURNO_MS = 90_000

/**
 * Lo que mandó el cliente y falta contestar. Los botones no cuentan: se
 * contestan aparte, y su respuesta no contesta lo que escribió además.
 * - `desde` (ms): el turno anterior empezó ahí; lo que llegó después sigue
 *   pendiente aunque el bot haya escrito en medio.
 * - `huerfano`: recuperación del cron, no se sabe cuándo empezó el turno.
 */
export function pendientes<T extends FilaMensaje>(
  filas: readonly T[],
  opciones: { desde?: number; huerfano?: boolean } = {},
): T[] {
  /** El mensaje `i` del bot contesta a un botón (y no a un texto con la misma respuesta). */
  const esDeBoton = (i: number) => {
    const { content_text } = filas[i]
    for (let j = i - 1; j >= 0; j--) {
      const m = filas[j]
      if (m.sender_type !== 'customer' && m.content_text === content_text) return false
      if (m.interactive_reply_id && respuestaBoton(m.interactive_reply_id)?.texto === content_text) return true
    }
    return false
  }
  const ultima = filas.findLastIndex((m, i) => m.sender_type !== 'customer' && !esDeBoton(i))
  /** Botón de una plantilla (llega como texto) que ya recibió su respuesta. */
  const botonContestado = (m: T) => {
    const id = botonPorTitulo(m.content_text ?? '')
    const respuesta = id && respuestaBoton(id)?.texto
    return Boolean(respuesta) && filas.slice(filas.indexOf(m)).some((r) => r.content_text === respuesta)
  }
  const libre = (m: T) =>
    m.sender_type === 'customer' && !respuestaBoton(m.interactive_reply_id ?? '') && !botonContestado(m)
  const at = (m: T) => new Date(m.created_at).getTime()
  const { desde } = opciones
  if (desde !== undefined) return filas.filter((m) => libre(m) && at(m) >= desde)
  const nuevos = filas.slice(ultima + 1).filter(libre)
  if (nuevos.length > 0 || ultima < 0) return nuevos
  const limite = at(filas[ultima]) - (opciones.huerfano ? TURNO_MS : DESFASE_MS)
  const recientes = filas.filter((m) => libre(m) && at(m) >= limite)
  return opciones.huerfano ? recientes : recientes.slice(-1)
}

/** "NO" (o parecido) como respuesta a una plantilla: no quiere promociones. */
export function pideBaja(texto: string): boolean {
  const t = texto
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, '')
    .trim()
  return /^(?:no|no gracias|baja|no me interesa|no deseo|no quiero|stop)$/.test(t)
}
