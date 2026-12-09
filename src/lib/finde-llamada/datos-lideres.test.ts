import { describe, expect, it } from 'vitest'
import {
  DATOS_VACIOS,
  datosDe,
  datosFaltantes,
  extraerDatosSinIa,
  resumenDatos,
  textoConfirmacion,
  textoPedirFaltantes,
  textoPreguntaHora,
  TEXTO_SALUDO,
  unirDatos,
} from './datos'
import { lideresConfig, resolverLideres } from './lideres'

describe('datos del cliente', () => {
  it('datosDe normaliza y descarta valores inválidos', () => {
    expect(datosDe({ nombre: '  Ana  ', tipo: 'otro', ubicacion: 'LIMA', rubro: '' })).toEqual({
      ...DATOS_VACIOS,
      nombre: 'Ana',
      ubicacion: 'lima',
    })
  })
  it('unirDatos solo rellena con valores no vacíos', () => {
    const a = { ...DATOS_VACIOS, nombre: 'Ana', rubro: 'restaurante' }
    const b = { ...DATOS_VACIOS, ubicacion: 'provincia' as const }
    expect(unirDatos(a, b)).toEqual({ ...a, ubicacion: 'provincia' })
  })
  it('datosFaltantes', () => {
    expect(datosFaltantes(DATOS_VACIOS)).toEqual(['nombre', 'tipo', 'rubro', 'ubicacion'])
    expect(datosFaltantes({ ...DATOS_VACIOS, nombre: 'Ana', tipo: 'producto' })).toEqual(['rubro', 'ubicacion'])
  })
  it('respaldo sin IA', () => {
    const d = extraerDatosSinIa('Hola, soy Carlos, necesito una cocina para mi local en Arequipa')
    expect(d.nombre).toBe('Carlos')
    expect(d.ubicacion).toBe('provincia')
    expect(d.tipo).toBe('producto')
    expect(extraerDatosSinIa('somos de Lima, queremos equipar un restaurante').tipo).toBe('proyecto')
  })
  it('textos en español neutro (sin voseo)', () => {
    const textos = [
      TEXTO_SALUDO,
      textoPedirFaltantes(['rubro', 'ubicacion']),
      textoPreguntaHora('2026-12-14'),
      textoConfirmacion('2026-12-14', 600),
    ]
    for (const t of textos) expect(t).not.toMatch(/\b(contanos|podés|pedí|tocá|querés|tenés)\b/i)
    expect(textoPedirFaltantes(['rubro', 'ubicacion'])).toBe(
      'Gracias. Para completar, cuéntanos también tu rubro y si eres de Lima o provincia.',
    )
    expect(textoPreguntaHora('2026-12-14')).toBe(
      '¡Gracias! El lunes desde las 8:00 a. m. un asesor se comunicará contigo. ¿A qué hora te conviene que te llamemos?',
    )
    expect(textoConfirmacion('2026-12-14', 600)).toBe(
      'Listo, te llamaremos el lunes a las 10:00 a. m. 🙌 Si prefieres otra hora, escríbenos.',
    )
    expect(textoConfirmacion('2026-12-14', 600, '51987654321')).toBe(
      'Listo, te llamaremos al 987 654 321 el lunes a las 10:00 a. m. 🙌 Si prefieres otra hora, escríbenos.',
    )
  })
  it('resumenDatos', () => {
    expect(
      resumenDatos({ nombre: 'Ana', tipo: 'proyecto', detalle: 'cocina industrial', rubro: 'restaurante', ubicacion: 'provincia', ciudad: 'Piura' }),
    ).toBe('Ana · proyecto: cocina industrial · restaurante · Provincia (Piura)')
  })
})

describe('líderes de llamadas', () => {
  const perfiles = [
    { user_id: 'u1', full_name: 'Miguel Ángel Flores Díaz' },
    { user_id: 'u2', full_name: 'Lucero Ramos' },
    { user_id: 'u3', full_name: 'Miguel Torres' },
  ]
  it('por defecto: Miguel Flores y Lucero Ramos', () => {
    expect(lideresConfig({})).toEqual(['Miguel Flores', 'Lucero Ramos'])
    expect(resolverLideres(lideresConfig({}), perfiles).map((p) => p.user_id)).toEqual(['u1', 'u2'])
  })
  it('acepta ids y nombres desde LIDERES_LLAMADA', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    const cfg = lideresConfig({ LIDERES_LLAMADA: `${id}, miguel torres` })
    expect(resolverLideres(cfg, perfiles).map((p) => p.user_id)).toEqual([id, 'u3'])
  })
})
