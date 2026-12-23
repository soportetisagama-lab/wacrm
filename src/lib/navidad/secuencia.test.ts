import { describe, expect, it } from 'vitest'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import {
  PASOS_NAVIDAD,
  TEXTO_RECORDATORIO,
  VENTANA_MIN,
  horaEnvio,
  simularNavidad,
  type AccionCliente,
  type TipoLibre,
} from './secuencia'

const H = 60
const D = 24 * H
const primeros = PASOS_NAVIDAD.map((p) => p.mensaje.buttons[0].id)

describe('mensajes de Navidad', () => {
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
  it('el 26 sale 15 horas después, nunca antes de las 10 a. m.', () => {
    expect(horaEnvio(2, D + 14 * H, 14 * H)).toBe(2 * D + 10 * H)
    expect(horaEnvio(2, D + 21 * H, 14 * H)).toBe(2 * D + 12 * H)
  })
})

describe('simularNavidad', () => {
  /** Toca el primer botón de cada mensaje y deja pasar el tiempo entre días. */
  const todo: AccionCliente[] = [primeros[0], null, primeros[1], null, primeros[2], primeros[3]]
  const texto: AccionCliente = { tipo: 'texto', texto: 'Hola' }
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
    expect(s.eventos.filter((e) => e.tipo === 'libre')).toHaveLength(2)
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
        }
        const enviados = acciones.filter(Boolean).length
        if (eventos.filter((e) => e.tipo === 'libre').length !== enviados) {
          fallas.push(`${hora}/${patron} pierde mensajes`)
        }
      }
    }
    expect(fallas.slice(0, 5)).toEqual([])
  })
})
