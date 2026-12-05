import { describe, it, expect, vi } from 'vitest'
import { configReapertura, notaReapertura, tocaReapertura, ventanaCerrada } from './derivacion-reapertura'

function lima(isoLocal: string): Date {
  return new Date(`${isoLocal}:00-05:00`)
}
const sinFeriados = () => false

describe('tocaReapertura', () => {
  it('domingo de 19:00 a 19:29', () => {
    expect(tocaReapertura(lima('2026-11-15T18:59'), sinFeriados)).toBeNull()
    expect(tocaReapertura(lima('2026-11-15T19:00'), sinFeriados)).toBe('2026-11-15')
    expect(tocaReapertura(lima('2026-11-15T19:30'), sinFeriados)).toBeNull()
  })
  it('lunes y sábado no; feriado previo a un día con derivación sí', () => {
    expect(tocaReapertura(lima('2026-11-16T19:05'), sinFeriados)).toBeNull()
    expect(tocaReapertura(lima('2026-11-14T19:05'), sinFeriados)).toBeNull()
    const diciembre = (f: string) => f === '2026-12-08' || f === '2026-12-09'
    expect(tocaReapertura(lima('2026-12-08T19:05'), diciembre)).toBeNull()
    expect(tocaReapertura(lima('2026-12-09T19:05'), diciembre)).toBe('2026-12-09')
  })
  it('por defecto los feriados cuentan solo si pausan la derivación', () => {
    expect(tocaReapertura(lima('2026-12-09T19:05'))).toBeNull()
    vi.stubEnv('FERIADOS_PAUSAN_DERIVACION', '1')
    expect(tocaReapertura(lima('2026-12-09T19:05'))).toBe('2026-12-09')
    vi.unstubAllEnvs()
  })
  it('domingo antes de lunes feriado no envía; el lunes feriado sí', () => {
    const feriado = (f: string) => f === '2026-11-16'
    expect(tocaReapertura(lima('2026-11-15T19:05'), feriado)).toBeNull()
    expect(tocaReapertura(lima('2026-11-16T19:05'), feriado)).toBe('2026-11-16')
  })
})

describe('ventanaCerrada', () => {
  const now = lima('2026-11-16T07:00')
  it('24 h o más desde el último mensaje del cliente', () => {
    expect(ventanaCerrada(lima('2026-11-15T07:00'), now)).toBe(true)
    expect(ventanaCerrada(lima('2026-11-15T07:01'), now)).toBe(false)
    expect(ventanaCerrada(null, now)).toBe(true)
  })
})

it('apagada por defecto y nota del día', () => {
  expect(configReapertura({})).toEqual({ activa: false, plantilla: 'reapertura_consulta', idioma: 'es_PE' })
  expect(notaReapertura('2026-11-16')).toBe('Plantilla enviada 19:00 (16/11)')
})
