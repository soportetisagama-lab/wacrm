import { describe, expect, it } from 'vitest'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { PASOS_NAVIDAD, REGRESO_ASESORES, horaEnvio, simularNavidad, VENTANA_MIN } from './secuencia'

const H = 60
const D = 24 * H
const primeros = PASOS_NAVIDAD.map((p) => p.mensaje.buttons[0].id)

describe('mensajes de Navidad', () => {
  it('cumplen los límites de WhatsApp y cada botón tiene emoji y respuesta', () => {
    for (const p of PASOS_NAVIDAD) {
      expect(validateInteractivePayload(p.mensaje)).toEqual({ ok: true })
      for (const b of p.mensaje.buttons) {
        expect(b.title).toMatch(/^\p{Extended_Pictographic}/u)
        expect(p.respuestas[b.id]).toBeTruthy()
      }
    }
  })
})

describe('horaEnvio', () => {
  it('el 25 usa la hora habitual del cliente entre 1 y 3 p. m.', () => {
    expect(horaEnvio(1, 14 * H + 30, 14 * H + 30)).toBe(D + 14 * H + 10)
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
  it('si escribió el 24 desde las 9 a. m. y responde siempre, el chat llega abierto al lunes', () => {
    for (let hora = 9 * H; hora < D; hora++) {
      const s = simularNavidad(hora, primeros)
      expect(s.eventos.filter((e) => e.tipo === 'mensaje')).toHaveLength(4)
      expect(s.cierre).toBeGreaterThan(REGRESO_ASESORES)
      let ultima = hora
      for (const e of s.eventos) {
        if (e.tipo === 'mensaje') expect(e.minuto).toBeLessThan(ultima + VENTANA_MIN)
        if (e.tipo === 'cliente') ultima = e.minuto
      }
    }
  })
  it('el domingo pregunta el horario de llamada apenas responde el plazo', () => {
    const s = simularNavidad(16 * H, primeros.slice(0, 3))
    expect(s.pasoActivo).toBe(3)
    expect(s.eventos.at(-1)).toMatchObject({ tipo: 'mensaje', paso: 3, minuto: s.eventos.at(-2)?.minuto })
  })
  it('si no responde el plazo, no pregunta el horario', () => {
    const s = simularNavidad(16 * H, [primeros[0], primeros[1], null])
    expect(s.pasoActivo).toBeNull()
    expect(s.eventos.at(-1)?.tipo).toBe('silencio')
  })
  it('si no responde el 25, el chat se cierra', () => {
    const s = simularNavidad(16 * H, [null])
    expect(s.eventos.at(-1)?.tipo).toBe('cerrado')
    expect(s.pasoActivo).toBeNull()
  })
})
