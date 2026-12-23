import { describe, expect, it } from 'vitest'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import {
  PASOS_NAVIDAD,
  REGRESO_ASESORES,
  RESPUESTAS_LIBRES,
  TEXTO_RECORDATORIO,
  VENTANA_MIN,
  horaEnvio,
  simularNavidad,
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
  it('avisa si el chat no llega abierto al lunes', () => {
    expect(simularNavidad(0, primeros)).toMatchObject({ pasoActivo: null, llegaAlLunes: false })
    expect(simularNavidad(16 * H, primeros)).toMatchObject({ pasoActivo: null, llegaAlLunes: true })
  })
  it('un texto, imagen, audio o sticker también mantiene el chat abierto', () => {
    for (const l of RESPUESTAS_LIBRES) {
      const s = simularNavidad(16 * H, [l.id, l.id, l.id, l.id])
      expect(s.eventos.filter((e) => e.tipo === 'mensaje')).toHaveLength(4)
      expect(s.cierre).toBeGreaterThan(REGRESO_ASESORES)
    }
  })
  it('si no responde, recibe un recordatorio antes del cierre', () => {
    const s = simularNavidad(16 * H, [null])
    expect(s.eventos.at(-1)).toMatchObject({ tipo: 'recordatorio', minuto: D + 15 * H + 30 })
    expect(s).toMatchObject({ cerrado: false, pasoActivo: 0 })
    expect(simularNavidad(16 * H, [null, primeros[0]]).pasoActivo).toBe(1)
  })
  it('si tampoco responde el recordatorio, se cierra; si responde tarde, se vuelve a abrir', () => {
    expect(simularNavidad(16 * H, [null, null])).toMatchObject({ cerrado: true, pasoActivo: 0 })
    expect(simularNavidad(16 * H, [null, null, 'texto'])).toMatchObject({
      cerrado: false,
      pasoActivo: 1,
    })
  })
  it('si no responde el plazo, no pregunta el horario hasta que responda', () => {
    const s = simularNavidad(16 * H, [primeros[0], primeros[1], null])
    expect(s).toMatchObject({ cerrado: true, pasoActivo: 2 })
    expect(simularNavidad(16 * H, [primeros[0], primeros[1], null, 'audio']).pasoActivo).toBe(3)
  })
  it('en ningún recorrido el bot escribe con el chat cerrado ni retrocede en el tiempo', () => {
    for (let hora = 0; hora < D; hora += 10) {
      for (let patron = 0; patron < 256; patron++) {
        const s = simularNavidad(
          hora,
          Array.from({ length: 8 }, (_, b) => (patron & (1 << b) ? 'texto' : null)),
        )
        let ultima = hora
        let previo = hora
        for (const e of s.eventos) {
          expect(e.minuto).toBeGreaterThanOrEqual(previo)
          previo = e.minuto
          if (e.tipo === 'cliente') ultima = e.minuto
          if (e.tipo === 'mensaje' || e.tipo === 'recordatorio') {
            expect(e.minuto).toBeLessThan(ultima + VENTANA_MIN)
          }
        }
      }
    }
  })
})
