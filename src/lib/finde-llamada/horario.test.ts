import { describe, expect, it } from 'vitest'
import {
  accionLlamada,
  ahoraFindeSimulado,
  ajustarHora,
  diaLlamada,
  enVentanaFinde,
  findeLlamadaHabilitada,
  horaLegible,
  instanteLima,
  interpretarHora,
  nombreDia,
} from './horario'

// 2026-12-12 es sábado; 2026-12-14 lunes; 2026-12-11 viernes.
const lima = (fecha: string, hhmm: string) => new Date(`${fecha}T${hhmm}:00-05:00`)

describe('enVentanaFinde', () => {
  it('sábado: desde las 12:30', () => {
    expect(enVentanaFinde(lima('2026-12-12', '12:29'))).toBe(false)
    expect(enVentanaFinde(lima('2026-12-12', '12:30'))).toBe(true)
    expect(enVentanaFinde(lima('2026-12-12', '23:59'))).toBe(true)
  })
  it('domingo completo', () => {
    expect(enVentanaFinde(lima('2026-12-13', '00:00'))).toBe(true)
    expect(enVentanaFinde(lima('2026-12-13', '19:00'))).toBe(true)
  })
  it('lunes hasta las 08:00', () => {
    expect(enVentanaFinde(lima('2026-12-14', '07:59'))).toBe(true)
    expect(enVentanaFinde(lima('2026-12-14', '08:00'))).toBe(false)
  })
  it('de lunes a viernes no cambia nada (ni de noche)', () => {
    expect(enVentanaFinde(lima('2026-12-11', '20:00'))).toBe(false)
    expect(enVentanaFinde(lima('2026-12-09', '03:00'))).toBe(false)
  })
  it('usa la hora de Lima, no la UTC', () => {
    // Sábado 12:00 Lima = 17:00 UTC: fuera de la ventana.
    expect(enVentanaFinde(new Date('2026-12-12T17:00:00Z'))).toBe(false)
    // Lunes 02:00 UTC = domingo 21:00 Lima: dentro.
    expect(enVentanaFinde(new Date('2026-12-14T02:00:00Z'))).toBe(true)
  })
})

describe('findeLlamadaHabilitada', () => {
  it('apagado por defecto', () => {
    expect(findeLlamadaHabilitada({})).toBe(false)
    expect(findeLlamadaHabilitada({ FINDE_LLAMADA: '0' })).toBe(false)
    expect(findeLlamadaHabilitada({ FINDE_LLAMADA: '1' })).toBe(true)
  })
})

describe('diaLlamada', () => {
  it('del sábado o domingo, el lunes siguiente', () => {
    expect(diaLlamada(lima('2026-12-12', '15:00'))).toBe('2026-12-14')
    expect(diaLlamada(lima('2026-12-13', '22:00'))).toBe('2026-12-14')
  })
  it('lunes antes de las 08:00: ese mismo lunes', () => {
    expect(diaLlamada(lima('2026-12-14', '06:00'))).toBe('2026-12-14')
  })
  it('lunes feriado: el siguiente día hábil', () => {
    expect(diaLlamada(lima('2026-12-12', '15:00'), (f) => f === '2026-12-14')).toBe('2026-12-15')
  })
  it('nombreDia', () => {
    expect(nombreDia('2026-12-14')).toBe('lunes')
  })
})

describe('ahoraFindeSimulado', () => {
  it('fuera de la ventana: el próximo sábado a las 15:00 de Lima', () => {
    const sim = ahoraFindeSimulado(lima('2026-12-09', '10:00'))
    expect(sim.toISOString()).toBe(lima('2026-12-12', '15:00').toISOString())
    expect(enVentanaFinde(sim)).toBe(true)
  })
  it('dentro de la ventana: el instante real', () => {
    const real = lima('2026-12-13', '11:00')
    expect(ahoraFindeSimulado(real)).toBe(real)
  })
  it('sábado por la mañana: ese mismo sábado 15:00', () => {
    expect(ahoraFindeSimulado(lima('2026-12-12', '09:00')).toISOString()).toBe(
      lima('2026-12-12', '15:00').toISOString(),
    )
  })
})

describe('interpretarHora', () => {
  const h = (t: string) => interpretarHora(t)
  it('horas concretas', () => {
    expect(h('a las 10')).toEqual({ tipo: 'hora', minutos: 600 })
    expect(h('A las 10:30 por favor')).toEqual({ tipo: 'hora', minutos: 630 })
    expect(h('10 y media')).toEqual({ tipo: 'hora', minutos: 630 })
    expect(h('3 pm')).toEqual({ tipo: 'hora', minutos: 900 })
    expect(h('a las 3')).toEqual({ tipo: 'hora', minutos: 900 })
    expect(h('4 de la tarde')).toEqual({ tipo: 'hora', minutos: 960 })
    expect(h('9 am')).toEqual({ tipo: 'hora', minutos: 540 })
    expect(h('tipo 11')).toEqual({ tipo: 'hora', minutos: 660 })
  })
  it('franjas habladas', () => {
    expect(h('después del almuerzo')).toEqual({ tipo: 'hora', minutos: 870 })
    expect(h('en la tarde')).toEqual({ tipo: 'hora', minutos: 900 })
    expect(h('por la mañana')).toEqual({ tipo: 'hora', minutos: 600 })
    expect(h('temprano')).toEqual({ tipo: 'hora', minutos: 480 })
  })
  it('vagas', () => {
    expect(h('cuando puedan')).toEqual({ tipo: 'vaga' })
    expect(h('a cualquier hora')).toEqual({ tipo: 'vaga' })
  })
  it('un número suelto no es una hora', () => {
    expect(h('tengo 2 locales')).toEqual({ tipo: 'nada' })
    expect(h('ok')).toEqual({ tipo: 'nada' })
  })
})

describe('ajustarHora', () => {
  it('dentro del horario no cambia', () => {
    expect(ajustarHora(600)).toEqual({ minutos: 600, ajustada: false })
    expect(ajustarHora(840)).toEqual({ minutos: 840, ajustada: false })
  })
  it('antes de las 8, almuerzo y después de las 17', () => {
    expect(ajustarHora(420)).toEqual({ minutos: 480, ajustada: true })
    expect(ajustarHora(780)).toEqual({ minutos: 840, ajustada: true })
    expect(ajustarHora(1020)).toEqual({ minutos: 990, ajustada: true })
    expect(ajustarHora(1200)).toEqual({ minutos: 990, ajustada: true })
  })
  it('horaLegible', () => {
    expect(horaLegible(600)).toBe('10:00 a. m.')
    expect(horaLegible(990)).toBe('4:30 p. m.')
    expect(horaLegible(720)).toBe('12:00 m.')
  })
})

describe('accionLlamada (aviso y escalado a los 15 min)', () => {
  const hora = instanteLima('2026-12-14', 600).toISOString()
  const base = { estado: 'pendiente' as const, hora_programada: hora, avisado_at: null, asignado_a: null }
  it('antes de la hora: nada', () => {
    expect(accionLlamada(base, lima('2026-12-14', '09:59'), 'a1')).toBeNull()
  })
  it('a la hora con asesor: avisar', () => {
    expect(accionLlamada(base, lima('2026-12-14', '10:00'), 'a1')).toBe('avisar')
  })
  it('a la hora sin asesor: escalar directo a los líderes', () => {
    expect(accionLlamada(base, lima('2026-12-14', '10:00'), null)).toBe('escalar')
  })
  it('avisado: escala a los 15 min sin "Ya llamé"', () => {
    const avisada = { ...base, avisado_at: lima('2026-12-14', '10:00').toISOString(), asignado_a: 'a1' }
    expect(accionLlamada(avisada, lima('2026-12-14', '10:14'), 'a1')).toBeNull()
    expect(accionLlamada(avisada, lima('2026-12-14', '10:15'), 'a1')).toBe('escalar')
  })
  it('llamada o escalada: nada', () => {
    expect(accionLlamada({ ...base, estado: 'llamado' }, lima('2026-12-14', '11:00'), 'a1')).toBeNull()
    expect(accionLlamada({ ...base, estado: 'escalado' }, lima('2026-12-14', '11:00'), 'a1')).toBeNull()
  })
})
