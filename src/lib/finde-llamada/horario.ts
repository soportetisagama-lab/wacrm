// ============================================================
// Flujo de fin de semana ("finde llamada"): reglas puras de horario.
//
// Del sábado 12:30 (fin de la derivación del sábado, ver
// HORARIO_DERIVACION en lib/derivacion-auto.ts) al lunes 08:00, hora de
// Lima, el bot no muestra la bienvenida: pide los datos del cliente y la
// hora a la que prefiere que lo llamen el lunes. Los feriados NO abren
// la ventana (de lunes a viernes no cambia nada).
//
// Sin I/O: todo lo de aquí se prueba en horario.test.ts.
// ============================================================

/** Perú no tiene horario de verano: Lima es siempre UTC-5. */
const LIMA_OFFSET_MS = -5 * 60 * 60_000

/** Inicio de la ventana del sábado (minutos desde las 00:00). */
export const FINDE_INICIO_SABADO = 12 * 60 + 30
/** Fin de la ventana del lunes. */
export const FINDE_FIN_LUNES = 8 * 60

/** Horario en que se programan las llamadas (días hábiles, hora de Lima). */
export const LLAMADA_DESDE = 8 * 60
export const LLAMADA_HASTA = 17 * 60
/** Almuerzo excluido: 12:45–14:00. */
export const ALMUERZO_DESDE = 12 * 60 + 45
export const ALMUERZO_HASTA = 14 * 60
/** Hora que se propone si la pedida es después del cierre. */
export const LLAMADA_ULTIMA = 16 * 60 + 30
/** Hora por defecto si el cliente no da ninguna concreta tras repreguntar. */
export const LLAMADA_POR_DEFECTO = 9 * 60

/** Minutos que tiene el asesor para marcar "Ya llamé" antes de escalar. */
export const ESCALAR_TRAS_MIN = 15

/** Interruptor general del flujo en el WhatsApp real (apagado por defecto). */
export function findeLlamadaHabilitada(env: Record<string, string | undefined> = process.env): boolean {
  return (env.FINDE_LLAMADA ?? '').trim() === '1'
}

export interface PartesLima {
  /** "AAAA-MM-DD" */
  fecha: string
  /** 0 = domingo … 6 = sábado */
  diaSemana: number
  /** Minutos desde las 00:00 */
  minutos: number
}

export function partesLima(date: Date): PartesLima {
  const d = new Date(date.getTime() + LIMA_OFFSET_MS)
  return {
    fecha: d.toISOString().slice(0, 10),
    diaSemana: d.getUTCDay(),
    minutos: d.getUTCHours() * 60 + d.getUTCMinutes(),
  }
}

/** True del sábado 12:30 al lunes 08:00 (hora de Lima). */
export function enVentanaFinde(date: Date): boolean {
  const { diaSemana, minutos } = partesLima(date)
  if (diaSemana === 6) return minutos >= FINDE_INICIO_SABADO
  if (diaSemana === 0) return true
  if (diaSemana === 1) return minutos < FINDE_FIN_LUNES
  return false
}

function sumarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + dias)
  return d.toISOString().slice(0, 10)
}

function diaSemanaDe(fecha: string): number {
  return new Date(`${fecha}T12:00:00Z`).getUTCDay()
}

/**
 * Día de la llamada: el lunes siguiente (o el siguiente día hábil si ese
 * lunes es feriado y los feriados pausan la derivación). Si ya es lunes
 * antes de las 08:00, es ese mismo día.
 */
export function diaLlamada(ahora: Date, esFeriado: (fecha: string) => boolean = () => false): string {
  const { fecha, diaSemana, minutos } = partesLima(ahora)
  let dia = diaSemana >= 1 && diaSemana <= 5 && minutos < LLAMADA_DESDE ? fecha : sumarDias(fecha, 1)
  for (let i = 0; i < 14; i++) {
    const ds = diaSemanaDe(dia)
    if (ds >= 1 && ds <= 5 && !esFeriado(dia)) return dia
    dia = sumarDias(dia, 1)
  }
  return dia
}

/** Instante UTC de una fecha y hora de Lima. */
export function instanteLima(fecha: string, minutos: number): Date {
  const hh = String(Math.floor(minutos / 60)).padStart(2, '0')
  const mm = String(minutos % 60).padStart(2, '0')
  return new Date(`${fecha}T${hh}:${mm}:00-05:00`)
}

/**
 * "Ahora" del simulador con "Simular fin de semana": si el instante real
 * ya está en la ventana, se usa tal cual; si no, el próximo sábado a las
 * 15:00 de Lima.
 */
export function ahoraFindeSimulado(real: Date): Date {
  if (enVentanaFinde(real)) return real
  const { fecha, diaSemana } = partesLima(real)
  const faltan = (6 - diaSemana + 7) % 7
  return instanteLima(sumarDias(fecha, faltan), 15 * 60)
}

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']

/** "lunes", "martes"… de una fecha "AAAA-MM-DD". */
export function nombreDia(fecha: string): string {
  return DIAS[diaSemanaDe(fecha)]
}

/** "10:00 a. m.", "4:30 p. m.", "12:00 m." */
export function horaLegible(minutos: number): string {
  const h = Math.floor(minutos / 60)
  const m = String(minutos % 60).padStart(2, '0')
  if (h === 12 && minutos % 60 === 0) return '12:00 m.'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${m} ${h < 12 ? 'a. m.' : 'p. m.'}`
}

/** "10:00", "16:30" (etiqueta de la Bandeja). */
export function horaCorta(minutos: number): string {
  return `${String(Math.floor(minutos / 60)).padStart(2, '0')}:${String(minutos % 60).padStart(2, '0')}`
}

/** "10:00" de un instante (hora de Lima). */
export function horaCortaDe(date: Date): string {
  return horaCorta(partesLima(date).minutos)
}

// ---- Interpretación de la hora ------------------------------------------

export type HoraInterpretada =
  | { tipo: 'hora'; minutos: number }
  | { tipo: 'vaga' }
  | { tipo: 'nada' }

function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Franjas habladas → hora concreta. El orden importa (la más específica primero). */
const FRANJAS: readonly [RegExp, number][] = [
  [/\b(primera hora|apenas abran|temprano|a primera)\b/, 8 * 60],
  [/\bmedia manana\b/, 10 * 60 + 30],
  [/\b(despues del almuerzo|despues de almuerzo|despues de comer|luego del almuerzo)\b/, 14 * 60 + 30],
  [/\b(antes del almuerzo|antes de almorzar)\b/, 11 * 60 + 30],
  [/\b(mediodia|medio dia)\b/, 12 * 60],
  [/\b(media tarde)\b/, 15 * 60 + 30],
  [/\b(en la tarde|por la tarde|de tarde|la tarde|tardecita)\b/, 15 * 60],
  [/\b(en la manana|por la manana|de manana|la manana|mananita)\b/, 10 * 60],
]

const VAGAS =
  /\b(cualquier hora|a cualquier|cuando (sea|puedan|gusten|quieran)|no se|da igual|me da igual|lo que sea|todo el dia|cuando tengan tiempo|a la hora que)\b/

/**
 * Interpreta, sin IA, la hora que pide el cliente ("a las 10", "10:30",
 * "3 pm", "después del almuerzo", "en la tarde"). Las horas sin "a. m." /
 * "p. m." de 1 a 7 se toman de la tarde (horario de oficina). Devuelve
 * `vaga` para "cuando puedan", "cualquier hora"…, y `nada` si no
 * reconoce ninguna hora (entonces se consulta a la IA).
 */
export function interpretarHora(texto: string, opciones: { esperaHora?: boolean } = {}): HoraInterpretada {
  const t = normalizar(texto)
  if (!t) return { tipo: 'nada' }
  // Respuesta a "¿a qué hora…?" con solo el número: "10", "3".
  if (opciones.esperaHora) {
    const solo = t.match(/^(?:a las |las )?(\d{1,2})[.!]?$/)
    if (solo) {
      const h = Number(solo[1])
      if (h >= 1 && h <= 23) return { tipo: 'hora', minutos: (h >= 1 && h <= 7 ? h + 12 : h) * 60 }
    }
  }
  // "miércoles 11": el número pegado al día es la hora (no "viernes 12 de diciembre").
  const conDia = t.match(/\b(?:lunes|martes|miercoles|jueves|viernes)\s+(\d{1,2})(?![\d:./])(?!\s*(?:de\b|del\b))/)
  if (conDia && !/\d\s*(?::|\.|h\b|am|pm|a\.? ?m|p\.? ?m)/.test(t.slice((conDia.index ?? 0) + conDia[0].length - 2))) {
    const h = Number(conDia[1])
    if (h >= 1 && h <= 23) return { tipo: 'hora', minutos: (h >= 1 && h <= 7 ? h + 12 : h) * 60 }
  }

  // "a las 10", "10:30", "10 y media", "3 pm", "4 de la tarde". Un número
  // suelto sin "a las", minutos ni sufijo no es una hora ("tengo 2 locales").
  const re =
    /(\b(?:a las|a la|las|tipo|como a las|a eso de las|desde las|para las|despues de las|antes de las)\s+)?\b(\d{1,2})(?:\s*(?::|\.|h)\s*(\d{2})|\s+y\s+(media|cuarto|\d{1,2}))?\s*(a\.?\s?m\b\.?|p\.?\s?m\b\.?|hrs?\b|horas\b|de la manana|de la tarde|de la noche)?(?![\d/])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(t)) !== null) {
    const conPrefijo = Boolean(m[1])
    const h = Number(m[2])
    const min = m[3] ? Number(m[3]) : m[4] === 'media' ? 30 : m[4] === 'cuarto' ? 15 : m[4] ? Number(m[4]) : 0
    const sufijo = (m[5] ?? '').replace(/[\s.]/g, '')
    if (!conPrefijo && !m[3] && !m[4] && !sufijo) continue
    if (h > 23 || min > 59) continue
    let horas = h
    if (sufijo.startsWith('pm') || sufijo === 'delatarde' || sufijo === 'delanoche') {
      if (horas < 12) horas += 12
    } else if (sufijo.startsWith('am') || sufijo === 'delamanana') {
      if (horas === 12) horas = 0
    } else if (horas >= 1 && horas <= 7) {
      horas += 12
    }
    // "después de las 4" → 4:30; "antes de las 10" → 9:30.
    const antes = t.slice(0, m.index + (m[1]?.length ?? 0))
    const ajuste = /despues de (las? )?$/.test(antes) ? 30 : /antes de (las? )?$/.test(antes) ? -30 : 0
    return { tipo: 'hora', minutos: horas * 60 + min + ajuste }
  }

  for (const [patron, minutos] of FRANJAS) {
    if (patron.test(t)) return { tipo: 'hora', minutos }
  }
  if (VAGAS.test(t)) return { tipo: 'vaga' }
  return { tipo: 'nada' }
}

const DIAS_HABILES: readonly [RegExp, number][] = [
  [/\blunes\b/g, 1],
  [/\bmartes\b/g, 2],
  [/\bmiercoles\b/g, 3],
  [/\bjueves\b/g, 4],
  [/\bviernes\b/g, 5],
]

/**
 * Día hábil que pide el cliente (1 = lunes … 5 = viernes), o null.
 * "el lunes no puedo, el martes" → martes: se descarta el día seguido de
 * "no puedo" / "no"; si quedan varios, el último que dijo. "mañana"
 * dicho un domingo es el lunes.
 */
export function diaPedido(texto: string, ahora: Date): number | null {
  const t = normalizar(texto)
  const menciones: { dia: number; pos: number; negado: boolean }[] = []
  for (const [re, dia] of DIAS_HABILES) {
    for (const m of t.matchAll(re)) {
      const pos = m.index ?? 0
      const despues = t.slice(pos + m[0].length, pos + m[0].length + 20)
      const antes = t.slice(Math.max(0, pos - 12), pos)
      const negado = /^\s*(no\b|tampoco|imposible|estoy ocupad|no puedo)/.test(despues) || /\bno (puedo )?(el )?$/.test(antes)
      menciones.push({ dia, pos, negado })
    }
  }
  const validas = menciones.filter((x) => !x.negado).sort((a, b) => a.pos - b.pos)
  if (validas.length) return validas[validas.length - 1].dia
  if (/\bmanana\b/.test(t) && !/\b(de|en|por|la) manana\b/.test(t) && partesLima(ahora).diaSemana === 0) return 1
  return null
}

/**
 * Fecha ("AAAA-MM-DD") del día hábil pedido: el primero que cae ese día
 * desde el día normal de la llamada (diaLlamada). Si es feriado, el
 * siguiente hábil.
 */
export function fechaDelDiaPedido(
  ahora: Date,
  dia: number,
  esFeriado: (fecha: string) => boolean = () => false,
): string {
  let fecha = diaLlamada(ahora, esFeriado)
  for (let i = 0; i < 7 && diaSemanaDe(fecha) !== dia; i++) fecha = sumarDias(fecha, 1)
  for (let i = 0; i < 14; i++) {
    const ds = diaSemanaDe(fecha)
    if (ds >= 1 && ds <= 5 && !esFeriado(fecha)) return fecha
    fecha = sumarDias(fecha, 1)
  }
  return fecha
}

/**
 * Lleva una hora pedida al horario de llamadas: antes de las 08:00 →
 * 08:00; en el almuerzo (12:45–14:00) → 14:00; desde las 17:00 → 16:30.
 * `ajustada` indica que se propone otra hora distinta a la pedida.
 */
export function ajustarHora(minutos: number): { minutos: number; ajustada: boolean } {
  if (minutos < LLAMADA_DESDE) return { minutos: LLAMADA_DESDE, ajustada: true }
  if (minutos >= LLAMADA_HASTA) return { minutos: LLAMADA_ULTIMA, ajustada: true }
  if (minutos >= ALMUERZO_DESDE && minutos < ALMUERZO_HASTA) return { minutos: ALMUERZO_HASTA, ajustada: true }
  return { minutos, ajustada: false }
}

// ---- Avisos y escalado ----------------------------------------------------

export type EstadoLlamada = 'pendiente' | 'llamado' | 'escalado'

export interface LlamadaParaAviso {
  estado: EstadoLlamada
  hora_programada: string
  avisado_at: string | null
  asignado_a: string | null
}

/**
 * Qué toca hacer con una llamada en esta pasada del cron:
 *   - `avisar`: llegó la hora y aún no se avisó al asesor.
 *   - `escalar`: pasaron 15 min desde el aviso sin "Ya llamé", o llegó la
 *     hora y el chat no tiene asesor (se avisa directo a los líderes).
 *   - null: nada.
 */
export function accionLlamada(
  ll: LlamadaParaAviso,
  ahora: Date,
  asesorActual: string | null,
): 'avisar' | 'escalar' | null {
  if (ll.estado !== 'pendiente') return null
  const hora = new Date(ll.hora_programada).getTime()
  if (Number.isNaN(hora) || ahora.getTime() < hora) return null
  if (!ll.avisado_at) return asesorActual ? 'avisar' : 'escalar'
  const avisado = new Date(ll.avisado_at).getTime()
  if (ahora.getTime() - avisado >= ESCALAR_TRAS_MIN * 60_000) return 'escalar'
  return null
}
