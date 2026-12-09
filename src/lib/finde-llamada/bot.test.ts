import { describe, expect, it, vi, afterEach } from 'vitest'

vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: vi.fn() }))
vi.mock('@/lib/derivacion-auto', () => ({ HORARIO_DERIVACION: { esFeriado: () => false } }))

import { ahoraFinde, estadoDe, estadoVigente } from './bot'
import { runEnModoPrueba } from '@/lib/modo-prueba/servidor'

const lima = (fecha: string, hhmm: string) => new Date(`${fecha}T${hhmm}:00-05:00`)

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('ahoraFinde (interruptor y simulación)', () => {
  it('apagado por defecto: nunca activo, ni el sábado', () => {
    vi.stubEnv('FINDE_LLAMADA', '')
    expect(ahoraFinde(lima('2026-12-12', '15:00'))).toBeNull()
  })
  it('con FINDE_LLAMADA=1 solo dentro de la ventana', () => {
    vi.stubEnv('FINDE_LLAMADA', '1')
    expect(ahoraFinde(lima('2026-12-12', '15:00'))).not.toBeNull()
    expect(ahoraFinde(lima('2026-12-10', '15:00'))).toBeNull()
  })
  it('"Simular fin de semana" en Probar bot lo activa aunque el env esté apagado', () => {
    vi.stubEnv('FINDE_LLAMADA', '')
    const sim = lima('2026-12-12', '15:00').toISOString()
    const r = runEnModoPrueba({ conversationId: 'c1', findeSimulado: sim }, () => ahoraFinde(lima('2026-12-10', '10:00')))
    expect(r?.toISOString()).toBe(sim)
  })
})

describe('estado del flujo', () => {
  it('estadoDe rechaza basura y completa datos', () => {
    expect(estadoDe(null)).toBeNull()
    expect(estadoDe({ etapa: 'otra', inicio: 'x' })).toBeNull()
    const e = estadoDe({ etapa: 'hora', inicio: '2026-12-12T20:00:00.000Z', datos: { nombre: 'Ana' } })
    expect(e?.datos.nombre).toBe('Ana')
    expect(e?.datos.rubro).toBeNull()
  })
  it('vigente solo dentro de 3 días', () => {
    const e = estadoDe({ etapa: 'datos', inicio: lima('2026-12-12', '15:00').toISOString() })
    expect(estadoVigente(e, lima('2026-12-14', '07:00'))).toBe(true)
    expect(estadoVigente(e, lima('2026-12-19', '15:00'))).toBe(false)
  })
})
