import type { InteractiveButtonsPayload } from '@/lib/whatsapp/interactive'

// ============================================================
// Mensajes de Año Nuevo (1, 2 y 3 de enero de 2027). Es la secuencia
// de Navidad 2026 corrida 7 días; por eso la carpeta se llama navidad.
//
// Del 31 al 3 no hay asesores. Cada mensaje lleva botones para que el
// cliente responda y WhatsApp renueve la ventana de 24 horas del chat.
// "Probar bot" la simula; el envío real (envio.ts) va del 31 al 4.
//
// Los tiempos son minutos desde el 31 de diciembre, 00:00 (hora de Lima).
// ============================================================

const HORA = 60
const DIA = 24 * HORA
/** 31/12/2026 00:00 en Lima (UTC-5). */
const INICIO_MS = Date.UTC(2026, 11, 31, 5)

export const VENTANA_MIN = 24 * HORA
/** El mensaje sale como mínimo este tiempo antes de que se cierre el chat. */
const MARGEN_MIN = 20
const HORA_MINIMA = 8 * HORA
const HORA_NOCHE = 20 * HORA
/** Separación mínima con el mensaje anterior si hay que adelantar el envío a la noche previa. */
const SEPARACION_MIN = 4 * HORA
/** Lunes 4 de enero, 08:00: vuelven los asesores. */
export const REGRESO_ASESORES = 4 * DIA + 8 * HORA

export interface PasoNavidad {
  /** Días desde el 31 de diciembre. */
  dia: number
  /** Sale enseguida, después de responder el paso anterior (sin respuesta, no sale). */
  seguimiento?: true
  /** Con el chat cerrado sale como plantilla (con costo). Máximo 2 por cliente: 1 y 3. */
  plantilla?: true
  /** Imagen que va arriba del texto. */
  imagen?: string
  mensaje: InteractiveButtonsPayload
  /** Respuesta del bot según el id del botón. */
  respuestas: Record<string, string>
}

/** Respuesta del bot a todo lo que escriba el cliente el 31, hasta saber dónde está. */
export const MENSAJE_31: InteractiveButtonsPayload = {
  kind: 'buttons',
  body:
    '🎆 ¡Gracias por escribirnos! Un asesor especializado estará disponible el lunes 4 de enero. ✨\n\nCuéntanos, ¿estás en Lima o en provincia? 🎉',
  buttons: [
    { id: 'an31_lima', title: '🎆 Lima' },
    { id: 'an31_provincia', title: '🎉 Provincia' },
  ],
}

/**
 * Castor no envía ni trabaja en provincia: el cliente recibe esta despedida
 * y ningún mensaje más, salvo que diga que su proyecto es en Lima.
 */
export const RESPUESTA_PROVINCIA =
  '🎆 ¡Gracias por escribirnos! Por ahora no realizamos envíos ni trabajos en provincia. Si tienes un proyecto en Lima, cuéntanos y con gusto te ayudaremos. 🎉'

export const RESPUESTAS_31: Record<string, string> = {
  an31_lima:
    '🎆 ¡Gracias! Anotamos que estás en Lima. Un asesor especializado estará disponible el lunes 4 de enero. ✨',
  an31_provincia: RESPUESTA_PROVINCIA,
}

/** Resto del 31, cuando el cliente ya dijo dónde está. */
const OTRA_RESPUESTA_31 =
  '🎆 ¡Gracias por escribirnos! Un asesor especializado estará disponible el lunes 4 de enero. ✨'

export const PASOS_NAVIDAD: readonly PasoNavidad[] = [
  {
    dia: 1,
    plantilla: true,
    imagen: '/branding/anio-nuevo-2027.jpg',
    mensaje: {
      kind: 'buttons',
      body:
        '🎆✨ ¡Feliz Año Nuevo 2027! ✨🎆\n\nEn Castor Ideas te deseamos un año lleno de salud, alegría y nuevos proyectos. 🎉\n\nNuestros asesores especializados regresarán el lunes 4 de enero. Mientras tanto, ¿qué te gustaría hacer?',
      buttons: [
        { id: 'an01_cotizar', title: '🎉 Quiero cotizar' },
        { id: 'an01_asesor', title: '✨ Hablar con asesor' },
        { id: 'an01_saludo', title: '🎆 ¡Feliz 2027!' },
      ],
    },
    respuestas: {
      an01_cotizar:
        '🎉 ¡Excelente! Escríbenos qué muebles necesitas y las medidas de tu espacio, si las tienes. Tu asesor lo verá apenas regrese. 🎆',
      an01_asesor:
        '✨ ¡Claro que sí! Un asesor te atenderá desde el lunes 4 de enero. Mientras tanto, puedes dejarnos aquí tu consulta. 🎆',
      an01_saludo:
        '🎆 ¡Muchas gracias! Que el 2027 te traiga muchos éxitos. Un asesor te atenderá desde el lunes 4 de enero. 🎉',
    },
  },
  {
    dia: 2,
    mensaje: {
      kind: 'buttons',
      body:
        '🎆 ¡Ya empezó el 2027! ✨\n\n¿Qué proyecto te gustaría hacer realidad este año? 🎉',
      buttons: [
        { id: 'an02_negocio', title: '🎆 Abrir un negocio' },
        { id: 'an02_renovar', title: '🎉 Renovar espacios' },
        { id: 'an02_equipo', title: '⭐ Comprar muebles' },
      ],
    },
    respuestas: {
      an02_negocio:
        '🎆 ¡Qué gran meta para el 2027! Cuéntanos qué tipo de negocio será y en qué ciudad. ✨',
      an02_renovar:
        '🎉 ¡Excelente idea para empezar el año! Cuéntanos qué te gustaría cambiar o agregar en tu espacio. 🎆',
      an02_equipo:
        '⭐ ¡Muy bien! Cuéntanos qué muebles buscas y si son para tu hogar, oficina o negocio. 🎆',
    },
  },
  {
    dia: 3,
    plantilla: true,
    mensaje: {
      kind: 'buttons',
      body:
        '✨ ¡Ya falta poco para que regresen nuestros asesores especializados! 🎆\n\n¿En cuánto tiempo deseas implementar tu proyecto? 🎉',
      buttons: [
        { id: 'an03_pronto', title: '✨ Lo antes posible' },
        { id: 'an03_enero', title: '🎆 En enero' },
        { id: 'an03_luego', title: '⭐ Más adelante' },
      ],
    },
    respuestas: {
      an03_pronto:
        '✨ ¡Perfecto! Tendremos todo listo para avanzar con tu proyecto. 🎉',
      an03_enero:
        '🎆 ¡Enero es un gran mes para empezar! Lo planificaremos contigo. ✨',
      an03_luego:
        '⭐ ¡Sin problema! Te orientaremos para cuando lo decidas. 🎆',
    },
  },
  {
    // Horarios dentro de la atención del lunes (08:00–17:00, sin el almuerzo).
    dia: 3,
    seguimiento: true,
    mensaje: {
      kind: 'buttons',
      body:
        '📞 Uno de nuestros asesores especializados te llamará el lunes 4 de enero. 🎆\n\n¿En qué horario estás disponible? 🎉',
      buttons: [
        { id: 'an03_llamar_8', title: '✨ De 8 a 10 a. m.' },
        { id: 'an03_llamar_10', title: '🎆 De 10 a 12 m.' },
        { id: 'an03_llamar_14', title: '⭐ De 2 a 5 p. m.' },
      ],
    },
    respuestas: {
      an03_llamar_8:
        '✨ ¡Listo! Te llamaremos el lunes 4 de enero, de 8 a 10 a. m. ¡Feliz 2027! 🎆',
      an03_llamar_10:
        '🎆 ¡Listo! Te llamaremos el lunes 4 de enero, de 10 a 12 m. ¡Feliz 2027! 🎉',
      an03_llamar_14:
        '⭐ ¡Listo! Te llamaremos el lunes 4 de enero, de 2 a 5 p. m. ¡Feliz 2027! 🎆',
    },
  },
]

/** Hora de envío del 1 y el 3, en minutos del día. */
export function horaPreferida(horaHabitual: number): number {
  return Math.min(Math.max(horaHabitual - 3 * HORA, 13 * HORA), 15 * HORA)
}

/** Los botones de una plantilla no llevan emojis (regla de Meta). */
export function mensajePlantilla(paso: number): InteractiveButtonsPayload {
  const { mensaje } = PASOS_NAVIDAD[paso]
  return {
    ...mensaje,
    buttons: mensaje.buttons.map((b) => ({
      ...b,
      title: b.title.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').trim(),
    })),
  }
}

/**
 * Cuándo enviar el mensaje de un paso, o null si el chat ya se habrá cerrado.
 *
 * - 1 y 3: 3 horas antes de la hora habitual del cliente, entre 1 y
 *   3 p. m., para que tenga tiempo de responder.
 * - 2: 22 horas después de su última respuesta, entre las 10 a. m. y las
 *   8 p. m.
 * - Si el chat se cierra antes de esa hora, se adelanta para alcanzarlo;
 *   si se cierra de madrugada, sale a las 8 p. m. del día anterior.
 */
export function horaEnvio(
  dia: number,
  ultimaRespuesta: number,
  horaHabitual: number,
  envioAnterior: number | null = null,
): number | null {
  const base = dia * DIA
  const ideal =
    dia === 2
      ? Math.min(Math.max(ultimaRespuesta + 22 * HORA, base + 10 * HORA), base + HORA_NOCHE)
      : base + horaPreferida(horaHabitual)
  const limite = ultimaRespuesta + VENTANA_MIN - MARGEN_MIN
  const envio = Math.min(ideal, limite)
  if (envio >= base + HORA_MINIMA) return envio

  const noche = Math.min(base - DIA + HORA_NOCHE, limite)
  const previo = Math.max(ultimaRespuesta, envioAnterior ?? ultimaRespuesta)
  return noche - previo >= SEPARACION_MIN ? noche : null
}

export type TipoLibre = 'texto' | 'imagen' | 'audio' | 'sticker'

/** Lo que el cliente manda sin tocar un botón. También renueva las 24 horas. */
export interface MensajeLibre {
  tipo: TipoLibre
  texto?: string
  /** Dirección local del archivo (solo existe en el navegador). */
  url?: string
  /** Lo identifica mientras la IA prepara su respuesta. */
  id?: number
  /** La IA todavía está preparando la respuesta. */
  pendiente?: boolean
  /** Respuesta de la IA; sin ella se usa la respuesta fija. */
  respuesta?: string
  /** El mensaje dice si está en Lima o en provincia. */
  ubicacion?: boolean
  /** Con `ubicacion`: true si está en provincia, false si está en Lima. */
  provincia?: boolean
}

/** Id del botón tocado, mensaje propio, o null: no escribe (más) y pasa el tiempo. */
export type AccionCliente = string | MensajeLibre | null

const NOMBRE_LIBRE: Record<TipoLibre, string> = {
  texto: 'un texto',
  imagen: 'una imagen',
  audio: 'un audio',
  sticker: 'un sticker',
}

/** Respuesta del bot al primer mensaje libre de cada día. */
export const RESPUESTAS_LIBRES: Record<TipoLibre, string> = {
  texto:
    '🎆 ¡Gracias por escribirnos! Tu asesor especializado leerá tu mensaje el lunes 4 de enero. 🎉',
  imagen:
    '🎉 ¡Recibimos tu imagen! Tu asesor especializado la revisará el lunes 4 de enero. 🎆',
  audio:
    '✨ ¡Recibimos tu audio! Tu asesor especializado lo escuchará el lunes 4 de enero. 🎆',
  sticker: '🎆 ¡Gracias! Estamos aquí para lo que necesites. ¡Feliz 2027! ✨',
}

/** Respuesta a los siguientes mensajes del mismo día. */
export const RESPUESTA_OTRO_MENSAJE = '🎆 ¡Anotado! Lo sumamos a tu consulta. 🎉'

export const TEXTO_RECORDATORIO =
  '🎆 ¡Hola! Seguimos aquí para ayudarte. 🎉\n\nToca una opción y dejaremos todo listo para tu asesor especializado. ✨'

export type EventoNavidad =
  /** Respuesta con botones del 31. */
  | { tipo: 'pregunta31'; minuto: number; texto: string; ia: boolean }
  | { tipo: 'mensaje'; minuto: number; paso: number }
  /** El mensaje del día como plantilla, porque el chat está cerrado. */
  | { tipo: 'plantilla'; minuto: number; paso: number }
  /** Chat cerrado en un día sin plantilla. */
  | { tipo: 'sinEnvio'; minuto: number }
  /** Repite los botones del paso a quien no respondió, antes del cierre. */
  | { tipo: 'recordatorio'; minuto: number; paso: number }
  | { tipo: 'cliente'; minuto: number; boton: { id: string; title: string } }
  | { tipo: 'libre'; minuto: number; mensaje: MensajeLibre }
  | { tipo: 'respuesta'; minuto: number; texto: string; ia?: boolean }
  | { tipo: 'silencio'; minuto: number }
  | { tipo: 'cerrado'; minuto: number }

/**
 * - inicio: el 31, el cliente todavía no escribe.
 * - pensando: la IA prepara la respuesta al último mensaje.
 * - esperando: el cliente aún no responde el último mensaje.
 * - cerrado: no se le puede escribir hasta que responda.
 * - plantilla: el chat está cerrado, pero le llegó la plantilla del día.
 * - respondio: ya respondió; puede escribir más o pasar al siguiente mensaje.
 * - provincia: no se atiende y ya no recibe más mensajes; puede escribir.
 * - fin: respondió todo o ya no quedan mensajes; todavía puede escribir más.
 */
export type FaseNavidad = 'inicio' | 'pensando' | 'esperando' | 'cerrado' | 'plantilla' | 'respondio' | 'provincia' | 'fin'

export interface SimulacionNavidad {
  eventos: EventoNavidad[]
  fase: FaseNavidad
  /** Último paso enviado (sus botones se pueden tocar), o null si aún es el 31. */
  paso: number | null
  /** Día en que está la prueba: 31, o 32 a 34 para el 1, 2 y 3 de enero. */
  dia: number
  /** El 31: ya se sabe si está en Lima o en provincia. */
  ubicacion: boolean
  /** Está en provincia: no se le atiende. */
  provincia: boolean
  /** Hasta cuándo se le puede escribir sin plantilla. */
  cierre: number
  /** True si el chat sigue abierto cuando vuelven los asesores. */
  llegaAlLunes: boolean
}

/** En la prueba, quien responde tarde lo hace 3 horas después del cierre. */
const DEMORA_TARDE_MIN = 3 * HORA
const HORA_MAXIMA_RECORDATORIO = 21 * HORA

/** Cuándo recordarle a quien no respondió, o null si no hay tiempo o no hace falta. */
export function horaRecordatorio(envio: number, cierre: number): number | null {
  if (cierre > REGRESO_ASESORES) return null
  let minuto = cierre - 30
  const dia = Math.floor(minuto / DIA) * DIA
  if (minuto < dia + HORA_MINIMA) minuto = dia - DIA + HORA_MAXIMA_RECORDATORIO
  else minuto = Math.min(minuto, dia + HORA_MAXIMA_RECORDATORIO)
  return minuto - envio >= 90 ? minuto : null
}

/**
 * Recorre la secuencia desde el 31, cuando el cliente escribe por primera
 * vez a las `horaInicio`, aplicando en orden lo que hace.
 */
export function simularNavidad(
  horaInicio: number,
  acciones: readonly AccionCliente[],
): SimulacionNavidad {
  const eventos: EventoNavidad[] = []
  const cola = [...acciones]
  let ultima = horaInicio
  let envioAnterior: number | null = null
  let respondio = false
  let pasoActual: number | null = null
  let dia = 31
  let cerrado = false
  let ubicacion = false
  let provincia = false
  // Un mensaje pendiente siempre es el último: la pantalla no deja seguir.
  const ultimaAccion = acciones.at(-1)
  const pensando = typeof ultimaAccion === 'object' && ultimaAccion?.pendiente === true

  const estado = (fase: FaseNavidad): SimulacionNavidad => {
    const cierre = ultima + VENTANA_MIN
    return {
      eventos,
      fase: pensando ? 'pensando' : fase,
      paso: pasoActual,
      dia,
      ubicacion,
      provincia,
      cierre,
      llegaAlLunes: cierre > REGRESO_ASESORES,
    }
  }
  const recibir = (accion: string | MensajeLibre, minuto: number, primero: boolean) => {
    const paso = PASOS_NAVIDAD[pasoActual ?? 0]
    if (typeof accion === 'string') {
      if (provincia) return
      const boton = paso.mensaje.buttons.find((b) => b.id === accion)
      if (!boton) return
      eventos.push({ tipo: 'cliente', minuto, boton })
      eventos.push({ tipo: 'respuesta', minuto, texto: paso.respuestas[boton.id] })
    } else {
      eventos.push({ tipo: 'libre', minuto, mensaje: accion })
      if (accion.ubicacion) {
        ubicacion = true
        provincia = accion.provincia === true
      }
      const fija = provincia
        ? RESPUESTA_PROVINCIA
        : primero
          ? RESPUESTAS_LIBRES[accion.tipo]
          : RESPUESTA_OTRO_MENSAJE
      if (!accion.pendiente) {
        eventos.push({
          tipo: 'respuesta',
          minuto,
          texto: accion.respuesta ?? fija,
          ia: accion.respuesta !== undefined,
        })
      }
    }
    ultima = minuto
    respondio = true
  }
  /** Sigue solo lo que escriba el cliente, hasta que diga que es de Lima. */
  const enProvincia = (): boolean => {
    while (provincia && cola.length > 0) {
      const accion = cola.shift() ?? null
      if (accion !== null) recibir(accion, ultima + 1, false)
    }
    return provincia
  }

  // El 31: chat abierto, el cliente escribe lo que quiera.
  let escribio = false
  while (cola.length > 0) {
    const accion = cola.shift() ?? null
    if (accion === null) {
      if (escribio) break
      continue
    }
    const minuto = escribio ? ultima + 1 : ultima
    if (typeof accion === 'string') {
      const boton = MENSAJE_31.buttons.find((b) => b.id === accion)
      if (!boton || !escribio) continue
      ubicacion = true
      provincia = boton.id === 'an31_provincia'
      eventos.push({ tipo: 'cliente', minuto, boton })
      eventos.push({ tipo: 'respuesta', minuto, texto: RESPUESTAS_31[boton.id] })
    } else {
      eventos.push({ tipo: 'libre', minuto, mensaje: accion })
      if (accion.ubicacion) {
        ubicacion = true
        provincia = accion.provincia === true
      }
      if (!accion.pendiente) {
        const ia = accion.respuesta !== undefined
        eventos.push(
          ubicacion
            ? { tipo: 'respuesta', minuto, texto: accion.respuesta ?? (provincia ? RESPUESTA_PROVINCIA : OTRA_RESPUESTA_31), ia }
            : { tipo: 'pregunta31', minuto, texto: accion.respuesta ?? MENSAJE_31.body, ia },
        )
      }
    }
    ultima = minuto
    escribio = true
  }
  if (!escribio) return estado('inicio')
  if (enProvincia()) return estado('provincia')
  if (cola.length === 0 && acciones.at(-1) !== null) return estado('respondio')
  const horaHabitual = ultima

  for (const [i, paso] of PASOS_NAVIDAD.entries()) {
    if (paso.seguimiento && !respondio) continue
    const base = paso.dia * DIA
    let reabierto = false
    if (cerrado) {
      dia = 31 + paso.dia
      if (paso.plantilla) {
        const envio = base + horaPreferida(horaHabitual)
        pasoActual = i
        respondio = false
        eventos.push({ tipo: 'plantilla', minuto: envio, paso: i })
        if (cola.length === 0) return estado('plantilla')
        let accion = cola.shift() ?? null
        let momento = envio + 5
        if (accion === null) {
          eventos.push({ tipo: 'silencio', minuto: envio })
          while (accion === null && cola.length > 0) accion = cola.shift() ?? null
          if (accion === null) return estado('cerrado')
          momento = envio + DEMORA_TARDE_MIN
        }
        cerrado = false
        recibir(accion, momento, true)
        if (pensando && cola.length === 0) return estado('respondio')
        if (enProvincia()) return estado('provincia')
        continue
      }
      eventos.push({ tipo: 'sinEnvio', minuto: base + 10 * HORA })
      if (cola.length === 0) return estado('cerrado')
      const accion = cola.shift() ?? null
      if (accion === null) continue
      // Escribió por su cuenta: el chat se abre y sale el mensaje del día.
      cerrado = false
      reabierto = true
      recibir(accion, base + 15 * HORA, true)
      if (pensando && cola.length === 0) return estado('respondio')
      if (enProvincia()) return estado('provincia')
    }
    const envio: number | null =
      paso.seguimiento || reabierto
        ? ultima
        : horaEnvio(paso.dia, ultima, horaHabitual, envioAnterior)
    if (envio === null) continue

    pasoActual = i
    dia = 31 + paso.dia
    respondio = false
    envioAnterior = envio
    let momento = envio
    eventos.push({ tipo: 'mensaje', minuto: envio, paso: i })
    const siguiente = PASOS_NAVIDAD.slice(i + 1).find((p) => !p.seguimiento)
    if (cola.length === 0) return estado('esperando')
    let accion = cola.shift() ?? null

    if (accion === null) {
      eventos.push({ tipo: 'silencio', minuto: momento })
      const recordatorio = horaRecordatorio(envio, ultima + VENTANA_MIN)
      // Si el mensaje del día siguiente sale antes o muy cerca, el recordatorio sobra.
      const proximo = siguiente ? horaEnvio(siguiente.dia, ultima, horaHabitual, envio) : null
      const sobra =
        proximo !== null &&
        siguiente !== undefined &&
        proximo >= siguiente.dia * DIA &&
        proximo - (recordatorio ?? 0) < SEPARACION_MIN
      if (recordatorio !== null && !sobra) {
        momento = recordatorio
        envioAnterior = recordatorio
        eventos.push({ tipo: 'recordatorio', minuto: momento, paso: i })
        if (cola.length === 0) return estado('esperando')
        accion = cola.shift() ?? null
        if (accion === null) eventos.push({ tipo: 'silencio', minuto: momento })
      }
    }

    if (accion === null) {
      const cierre = ultima + VENTANA_MIN
      const seCierra = siguiente
        ? horaEnvio(siguiente.dia, ultima, horaHabitual, envioAnterior) === null
        : cierre <= REGRESO_ASESORES
      if (seCierra) {
        eventos.push({ tipo: 'cerrado', minuto: cierre })
        if (cola.length === 0) return estado('cerrado')
        accion = cola.shift() ?? null
        if (accion === null && siguiente) {
          cerrado = true
          continue
        }
        while (accion === null && cola.length > 0) accion = cola.shift() ?? null
        if (accion === null) return estado('cerrado')
        momento = cierre + DEMORA_TARDE_MIN
      }
    }

    if (accion !== null) recibir(accion, momento + 5, true)
    if (pensando && cola.length === 0) return estado('respondio')
    if (enProvincia()) return estado('provincia')
    // El seguimiento sale enseguida; en los demás casos el cliente puede
    // escribir más antes de que pase el tiempo.
    if (!respondio || PASOS_NAVIDAD[i + 1]?.seguimiento) continue
    while (cola.length > 0) {
      const otra = cola.shift() ?? null
      if (otra === null) break
      recibir(otra, ultima + 1, false)
    }
    if (enProvincia()) return estado('provincia')
    if (cola.length === 0 && acciones.at(-1) !== null) {
      return estado(i === PASOS_NAVIDAD.length - 1 ? 'fin' : 'respondio')
    }
  }
  // Ya no quedan mensajes por enviar: solo sigue lo que el cliente escriba.
  for (const accion of cola) if (accion !== null) recibir(accion, ultima + 1, false)
  return estado(provincia ? 'provincia' : 'fin')
}

export interface TurnoChat {
  rol: 'cliente' | 'bot'
  texto: string
}

/** La conversación como texto, para que la IA la lea. */
export function historialChat(eventos: readonly EventoNavidad[]): TurnoChat[] {
  return eventos.flatMap((e): TurnoChat[] => {
    switch (e.tipo) {
      case 'mensaje':
      case 'plantilla':
        return [{ rol: 'bot', texto: PASOS_NAVIDAD[e.paso].mensaje.body }]
      case 'recordatorio':
        return [{ rol: 'bot', texto: TEXTO_RECORDATORIO }]
      case 'pregunta31':
      case 'respuesta':
        return [{ rol: 'bot', texto: e.texto }]
      case 'cliente':
        return [{ rol: 'cliente', texto: e.boton.title }]
      case 'libre':
        return [{ rol: 'cliente', texto: e.mensaje.texto ?? `(envió ${NOMBRE_LIBRE[e.mensaje.tipo]})` }]
      default:
        return []
    }
  })
}

/** Día en que está la prueba: 31, o 32 a 34 para el 1, 2 y 3 de enero. */
export function diaActual(acciones: readonly AccionCliente[], horaInicio: number): number {
  return simularNavidad(horaInicio, acciones).dia
}

/**
 * Acciones para llevar la prueba a otro día. Hacia adelante deja pasar el
 * tiempo, como si el cliente no respondiera; hacia atrás borra lo posterior.
 */
export function irAlDia(
  acciones: readonly AccionCliente[],
  horaInicio: number,
  dia: number,
): AccionCliente[] {
  const out = [...acciones]
  while (out.length > 0 && diaActual(out, horaInicio) > dia) out.pop()
  // Cada día usa como máximo tres silencios (mensaje, recordatorio y cierre).
  for (let n = 0; n < 10 && diaActual(out, horaInicio) < dia; n++) {
    const { fase } = simularNavidad(horaInicio, out)
    if (fase === 'inicio' || fase === 'provincia' || fase === 'fin') break
    out.push(null)
  }
  return out
}

/** Instante real (ISO) de un minuto de la secuencia. */
export function minutoAIso(minuto: number): string {
  return new Date(INICIO_MS + minuto * 60_000).toISOString()
}
