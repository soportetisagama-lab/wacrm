import { describe, expect, it } from 'vitest'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import {
  PASOS_NAVIDAD,
  TEXTO_RECORDATORIO,
  VENTANA_MIN,
  horaEnvio,
  diaActual,
  historialChat,
  irAlDia,
  mensajePlantilla,
  MENSAJE_24,
  RESPUESTA_PROVINCIA,
  simularNavidad as simularDesde24,
  type AccionCliente,
  type TipoLibre,
} from './secuencia'

const H = 60
const D = 24 * H
const primeros = PASOS_NAVIDAD.map((p) => p.mensaje.buttons[0].id)

const HOLA: AccionCliente = { tipo: 'texto', texto: 'Hola' }
/** Cliente que escribe una vez el 24 a `hora` y luego pasa el tiempo. */
const simularNavidad = (hora: number, acciones: AccionCliente[]) =>
  simularDesde24(hora, [HOLA, null, ...acciones])

describe('mensajes de Navidad', () => {
  it('el del 24 cumple los límites de WhatsApp', () => {
    expect(validateInteractivePayload(MENSAJE_24)).toEqual({ ok: true })
  })
  it('cumplen los límites de WhatsApp y cada botón tiene emoji y respuesta', () => {
    for (const p of PASOS_NAVIDAD) {
      expect(validateInteractivePayload(p.mensaje)).toEqual({ ok: true })
      expect(validateInteractivePayload({ ...p.mensaje, body: TEXTO_RECORDATORIO }).ok).toBe(true)
      for (const b of p.mensaje.buttons) {
        expect(b.title).toMatch(/^\p{Extended_Pictographic}/u)
        expect(p.respuestas[b.id]).toBeTruthy()
      }
    }
  })
})

describe('horaEnvio', () => {
  it('el 25 sale entre 1 y 3 p. m., con 3 horas de margen si se puede', () => {
    expect(horaEnvio(1, 14 * H + 30, 14 * H + 30)).toBe(D + 13 * H)
    expect(horaEnvio(1, 17 * H, 17 * H)).toBe(D + 14 * H)
    expect(horaEnvio(1, 20 * H, 20 * H)).toBe(D + 15 * H)
  })
  it('se adelanta si el chat se cierra antes', () => {
    expect(horaEnvio(1, 10 * H, 10 * H)).toBe(D + 9 * H + 40)
  })
  it('sale la noche anterior si el chat se cierra de madrugada', () => {
    expect(horaEnvio(1, 6 * H, 6 * H)).toBe(20 * H)
  })
  it('el 26 sale 22 horas después, entre las 10 a. m. y las 8 p. m.', () => {
    expect(horaEnvio(2, D + 14 * H, 14 * H)).toBe(2 * D + 12 * H)
    expect(horaEnvio(2, D + 11 * H, 14 * H)).toBe(2 * D + 10 * H)
    expect(horaEnvio(2, D + 23 * H, 14 * H)).toBe(2 * D + 20 * H)
  })
})

describe('simularNavidad', () => {
  /** Toca el primer botón de cada mensaje y deja pasar el tiempo entre días. */
  const todo: AccionCliente[] = [primeros[0], null, primeros[1], null, primeros[2], primeros[3]]
  const texto = HOLA
  const mensajes = (acciones: AccionCliente[], hora = 16 * H) =>
    simularNavidad(hora, acciones).eventos.filter((e) => e.tipo === 'mensaje')

  it('si escribió el 24 desde las 9 a. m. y responde siempre, llega abierto al lunes', () => {
    for (let hora = 9 * H; hora < D; hora++) {
      expect(mensajes(todo, hora)).toHaveLength(4)
      expect(simularNavidad(hora, todo)).toMatchObject({ fase: 'fin', llegaAlLunes: true })
    }
    expect(simularNavidad(0, todo)).toMatchObject({ fase: 'fin', llegaAlLunes: false })
  })
  it('después de responder espera: puede escribir más antes de pasar al día siguiente', () => {
    expect(simularNavidad(16 * H, [primeros[0]])).toMatchObject({ fase: 'respondio', paso: 0 })
    const s = simularNavidad(16 * H, [primeros[0], texto, { tipo: 'audio', url: 'blob:x' }])
    expect(s).toMatchObject({ fase: 'respondio', paso: 0 })
    expect(s.eventos.filter((e) => e.tipo === 'libre')).toHaveLength(3)
    expect(mensajes([primeros[0], texto, null])).toHaveLength(2)
  })
  it('un texto, imagen, audio o sticker también mantiene el chat abierto', () => {
    for (const tipo of ['texto', 'imagen', 'audio', 'sticker'] satisfies TipoLibre[]) {
      const m = { tipo }
      const s = simularNavidad(16 * H, [m, null, m, null, m, m])
      expect(s.eventos.filter((e) => e.tipo === 'mensaje')).toHaveLength(4)
      expect(s).toMatchObject({ fase: 'fin', llegaAlLunes: true })
    }
  })
  it('el domingo pregunta el horario de llamada apenas responde el plazo', () => {
    const s = simularNavidad(16 * H, todo.slice(0, 5))
    expect(s).toMatchObject({ fase: 'esperando', paso: 3 })
    expect(s.eventos.at(-1)).toMatchObject({ tipo: 'mensaje', paso: 3, minuto: s.eventos.at(-2)?.minuto })
  })
  it('al terminar todavía puede escribir más', () => {
    const s = simularNavidad(16 * H, [...todo, texto])
    expect(s.fase).toBe('fin')
    expect(s.eventos.at(-2)).toMatchObject({ tipo: 'libre' })
  })
  it('si no responde, recibe un recordatorio antes del cierre', () => {
    const s = simularNavidad(16 * H, [null])
    expect(s.eventos.at(-1)).toMatchObject({ tipo: 'recordatorio', minuto: D + 15 * H + 30 })
    expect(s).toMatchObject({ fase: 'esperando', paso: 0 })
    expect(simularNavidad(16 * H, [null, primeros[0]]).fase).toBe('respondio')
  })
  it('si tampoco responde el recordatorio, se cierra; si responde tarde, se vuelve a abrir', () => {
    expect(simularNavidad(16 * H, [null, null])).toMatchObject({ fase: 'cerrado', paso: 0 })
    expect(simularNavidad(16 * H, [null, null, texto])).toMatchObject({ fase: 'respondio', paso: 0 })
    expect(simularNavidad(16 * H, [null, null, texto, null])).toMatchObject({ fase: 'esperando', paso: 1 })
  })
  it('si no responde el plazo, no pregunta el horario hasta que responda', () => {
    const s = simularNavidad(16 * H, [...todo.slice(0, 4), null])
    expect(s).toMatchObject({ fase: 'cerrado', paso: 2 })
    expect(simularNavidad(16 * H, [...todo.slice(0, 4), null, texto]).paso).toBe(3)
  })
  it('en ningún recorrido el bot escribe con el chat cerrado, retrocede o pierde un mensaje', () => {
    const fallas: string[] = []
    for (let hora = 0; hora < D; hora += 20) {
      for (let patron = 0; patron < 1024; patron++) {
        const acciones = Array.from({ length: 10 }, (_, b) => (patron & (1 << b) ? texto : null))
        const { eventos } = simularNavidad(hora, acciones)
        let ultima = hora
        let previo = hora
        for (const e of eventos) {
          if (e.minuto < previo) fallas.push(`${hora}/${patron} retrocede`)
          previo = e.minuto
          if (e.tipo === 'libre') ultima = e.minuto
          if ((e.tipo === 'mensaje' || e.tipo === 'recordatorio') && e.minuto >= ultima + VENTANA_MIN) {
            fallas.push(`${hora}/${patron} cerrado`)
          }
          if (e.tipo === 'plantilla' && e.minuto < ultima + VENTANA_MIN) {
            fallas.push(`${hora}/${patron} plantilla con chat abierto`)
          }
        }
        const enviados = acciones.filter(Boolean).length + 1
        if (eventos.filter((e) => e.tipo === 'libre').length !== enviados) {
          fallas.push(`${hora}/${patron} pierde mensajes`)
        }
      }
    }
    expect(fallas.slice(0, 5)).toEqual([])
  })
})

describe('24 de diciembre y cambio de día', () => {
  it('empieza vacío y espera a que escriba el cliente', () => {
    expect(simularDesde24(16 * H, [])).toMatchObject({ fase: 'inicio', paso: null, eventos: [] })
    expect(irAlDia([], 16 * H, 25)).toEqual([])
  })
  it('responde todo preguntando Lima o provincia, hasta que lo diga', () => {
    const tipos = (a: AccionCliente[]) => simularDesde24(16 * H, a).eventos.map((e) => e.tipo)
    expect(tipos([HOLA, HOLA])).toEqual(['libre', 'pregunta24', 'libre', 'pregunta24'])
    expect(tipos([HOLA, 'nav24_lima', HOLA])).toEqual([
      'libre', 'pregunta24', 'cliente', 'respuesta', 'libre', 'respuesta',
    ])
  })
  it('avanza y retrocede de día', () => {
    let a = irAlDia([HOLA], 16 * H, 25)
    expect(diaActual(a, 16 * H)).toBe(25)
    a = irAlDia([...a, primeros[0], HOLA], 16 * H, 26)
    expect(diaActual(a, 16 * H)).toBe(26)
    a = irAlDia([...a, primeros[1]], 16 * H, 27)
    expect(diaActual(a, 16 * H)).toBe(27)
    const atras = irAlDia(a, 16 * H, 25)
    expect(diaActual(atras, 16 * H)).toBe(25)
    expect(atras).toContain(primeros[0])
    expect(atras).not.toContain(primeros[1])
    expect(irAlDia(a, 16 * H, 24)).toEqual([HOLA])
  })
  it('si nunca responde: el 26 no se envía nada y el 27 llega la plantilla', () => {
    const el26 = irAlDia([HOLA], 16 * H, 26)
    const s26 = simularDesde24(16 * H, el26)
    expect(s26).toMatchObject({ fase: 'cerrado', dia: 26, paso: 0 })
    expect(s26.eventos.at(-1)?.tipo).toBe('sinEnvio')
    const el27 = irAlDia(el26, 16 * H, 27)
    const s27 = simularDesde24(16 * H, el27)
    expect(s27).toMatchObject({ fase: 'plantilla', dia: 27, paso: 2 })
    expect(s27.eventos.at(-1)).toMatchObject({ tipo: 'plantilla', minuto: 3 * D + 13 * H })
    expect(simularDesde24(16 * H, [...el27, null])).toMatchObject({ fase: 'cerrado', llegaAlLunes: false })
    // Toca un botón de la plantilla: se abre y pregunta el horario de llamada.
    expect(simularDesde24(16 * H, [...el27, primeros[2]])).toMatchObject({
      fase: 'esperando',
      paso: 3,
      llegaAlLunes: true,
    })
  })
  it('si escribe el 26 con el chat cerrado, se abre y recibe el mensaje del día', () => {
    const s = simularDesde24(16 * H, [...irAlDia([HOLA], 16 * H, 26), HOLA])
    expect(s).toMatchObject({ fase: 'esperando', dia: 26, paso: 1 })
    expect(s.eventos.slice(-3).map((e) => e.tipo)).toEqual(['libre', 'respuesta', 'mensaje'])
  })
  it('llega a cualquier día desde cualquier hora sin que responda', () => {
    for (let hora = 0; hora < D; hora += 10) {
      for (const dia of [25, 26, 27]) expect(diaActual(irAlDia([HOLA], hora, dia), hora)).toBe(dia)
    }
  })
  it('los botones de la plantilla no llevan emojis y respetan el límite', () => {
    for (const i of [0, 2]) {
      for (const b of mensajePlantilla(i).buttons) {
        expect(b.title).not.toMatch(/\p{Extended_Pictographic}/u)
        expect(b.title.length).toBeGreaterThan(0)
        expect(b.title.length).toBeLessThanOrEqual(25)
      }
    }
  })
})

describe('respuestas de la IA', () => {
  it('mientras responde no contesta ni avanza, ni el 24 ni el domingo', () => {
    const espera: AccionCliente = { tipo: 'texto', texto: 'Hola', id: 1, pendiente: true }
    const s24 = simularDesde24(16 * H, [espera])
    expect(s24.fase).toBe('pensando')
    expect(s24.eventos.map((e) => e.tipo)).toEqual(['libre'])
    const domingo = simularNavidad(16 * H, [primeros[0], null, primeros[1], null, espera])
    expect(domingo).toMatchObject({ fase: 'pensando', paso: 2 })
    expect(domingo.eventos.at(-1)?.tipo).toBe('libre')
  })
  it('usa el texto de la IA y deja de preguntar cuando ya sabe dónde está', () => {
    const s = simularDesde24(16 * H, [
      { tipo: 'texto', texto: 'Hola', respuesta: '¡Hola! ¿Lima o provincia?' },
      { tipo: 'texto', texto: 'Soy de Arequipa', respuesta: '¡Gracias!', ubicacion: true },
      HOLA,
    ])
    expect(s.ubicacion).toBe(true)
    expect(s.eventos.filter((e) => e.tipo === 'pregunta24')).toHaveLength(1)
    expect(historialChat(s.eventos).slice(0, 4)).toEqual([
      { rol: 'cliente', texto: 'Hola' },
      { rol: 'bot', texto: '¡Hola! ¿Lima o provincia?' },
      { rol: 'cliente', texto: 'Soy de Arequipa' },
      { rol: 'bot', texto: '¡Gracias!' },
    ])
  })
})

describe('Castor no atiende provincia', () => {
  const deProvincia: AccionCliente = { tipo: 'texto', texto: 'Soy de Arequipa', ubicacion: true, provincia: true }
  const esLima: AccionCliente = { tipo: 'texto', texto: 'La obra es en Lima', ubicacion: true, provincia: false }
  const envios = (acciones: AccionCliente[], hora = 16 * H) =>
    simularDesde24(hora, acciones).eventos.filter((e) =>
      ['mensaje', 'plantilla', 'recordatorio'].includes(e.tipo),
    ).length

  it('tocar Provincia despide y no llega nada más', () => {
    const a: AccionCliente[] = [HOLA, 'nav24_provincia']
    const s = simularDesde24(16 * H, a)
    expect(s).toMatchObject({ fase: 'provincia', dia: 24, provincia: true })
    expect(s.eventos.at(-1)).toMatchObject({ tipo: 'respuesta', texto: RESPUESTA_PROVINCIA })
    expect(irAlDia(a, 16 * H, 27)).toEqual(a)
    expect(envios([...a, null, null, null, null, HOLA, null])).toBe(0)
  })

  it('si aclara que el proyecto es en Lima, la secuencia continúa', () => {
    for (const lima of ['nav24_lima', esLima]) {
      const a = irAlDia([HOLA, 'nav24_provincia', lima], 16 * H, 25)
      expect(simularDesde24(16 * H, a)).toMatchObject({ fase: 'esperando', dia: 25, provincia: false })
    }
  })

  it('desde que dice que es de provincia, ningún día le llega otro mensaje', () => {
    const fallas: string[] = []
    for (let hora = 0; hora < D; hora += 20) {
      for (let patron = 0; patron < 64; patron++) {
        const antes: AccionCliente[] = [
          HOLA,
          null,
          ...Array.from({ length: 6 }, (_, b) => (patron & (1 << b) ? HOLA : null)),
        ]
        for (let n = 2; n <= antes.length; n++) {
          const previas = envios(antes.slice(0, n), hora)
          const a = [...antes.slice(0, n), deProvincia]
          const s = simularDesde24(hora, a)
          const fijo = envios(a, hora)
          const luego = [...a, null, HOLA, null, primeros[3], null, HOLA]
          if (s.fase !== 'provincia') fallas.push(`${hora}/${patron}/${n} fase ${s.fase}`)
          if (fijo > previas + 1 || envios(luego, hora) !== fijo) fallas.push(`${hora}/${patron}/${n} envía`)
          const textos = simularDesde24(hora, luego).eventos.slice(s.eventos.length)
          if (textos.some((e) => e.tipo === 'respuesta' && e.texto !== RESPUESTA_PROVINCIA)) {
            fallas.push(`${hora}/${patron}/${n} ofrece asesor`)
          }
        }
      }
    }
    expect(fallas.slice(0, 5)).toEqual([])
  })
})
