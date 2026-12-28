import { describe, expect, it } from 'vitest'
import {
  decidirPaso,
  esReclamoClaro,
  parseAnalisis,
  pideLibro,
  pideTelefono,
  puedeSerReclamo,
  RECLAMO_CIERRE,
  RECLAMO_PEDIR_CELULAR,
  RECLAMO_SIN_DATO,
  RECLAMO_VENTANA_MS,
  reclamoVigenteDesde,
  textoInicial,
} from './reclamo'

const nada = { detalle: false, nombre: false }
const base = { enviados: [] as string[], pendiente: '', archivo: false, celular: false, analisis: nada }

describe('detección', () => {
  it.each([
    'Quiero hacer un reclamo necesito el numero de tienda',
    'No me han cumplido con el proyecto completo',
    'Quiero también el libro de reclamaciones',
  ])('reclamo claro: %s', (t) => {
    expect(puedeSerReclamo(t)).toBe(true)
    expect(esReclamoClaro(t)).toBe(true)
  })

  it.each([
    'La mesa llegó rota',
    'Todavía no me entregan mi cocina',
    'nadie me responde',
    'nunca me entregaron',
    'me cobraron de más',
    'el mueble está mal hecho',
    'vino rayado',
    'mi pedido está atrasado',
    'no recibo mi pedido',
  ])(
    'candidato que decide la IA: %s',
    (t) => {
      expect(puedeSerReclamo(t)).toBe(true)
      expect(esReclamoClaro(t)).toBe(false)
    },
  )

  it.each(['Hola, quiero cotizar una mesa de trabajo', 'Necesito un número donde llamar', '¿Dónde están ubicados?', 'gracias'])(
    'venta normal, ni se pregunta a la IA: %s',
    (t) => expect(puedeSerReclamo(t)).toBe(false),
  )

  it('sin IA, una pregunta de compra no es reclamo', () => {
    expect(esReclamoClaro('quiero un exhibidor para mi libro de reclamaciones')).toBe(false)
    expect(esReclamoClaro('¿La campana tiene garantía? Disculpa la molestia')).toBe(false)
  })

  it('pedidos de teléfono y de libro', () => {
    expect(pideTelefono('necesito el numero de tienda')).toBe(true)
    expect(pideTelefono('mi número es 900000001')).toBe(false)
    expect(pideLibro('Quiero también el libro de reclamaciones')).toBe(true)
  })
})

describe('textoInicial', () => {
  it('pide solo lo que falta', () => {
    expect(textoInicial({ ...nada, celular: false, pideDato: false })).toBe(
      'Lamentamos lo ocurrido. Para que el equipo revise tu caso, cuéntanos qué pasó y compártenos tu nombre y celular.',
    )
    expect(textoInicial({ detalle: true, nombre: false, celular: true, pideDato: false })).toBe(
      'Lamentamos lo ocurrido. Para que el equipo revise tu caso, compártenos tu nombre.',
    )
    expect(textoInicial({ detalle: true, nombre: true, celular: true, pideDato: false })).toBe('')
  })
})

describe('decidirPaso', () => {
  const inicio = textoInicial({ ...nada, celular: false, pideDato: false })

  it('el chat de un reclamo real: disculpa, cierre y libro, sin menú', () => {
    const p1 = decidirPaso({ ...base, pendiente: 'Quiero hacer un reclamo necesito el numero de tienda' })
    expect(p1.texto).toContain('Lamentamos lo ocurrido.')
    expect(p1.texto).toContain('no contamos con ese dato')
    const p2 = decidirPaso({ ...base, enviados: [p1.texto!], pendiente: '900000001\nCliente Prueba', celular: true })
    expect(p2.texto).toBe(RECLAMO_CIERRE)
    const enviados = [p1.texto!, p2.texto!]
    const p3 = decidirPaso({ ...base, enviados, pendiente: 'Quiero también el libro de reclamaciones', celular: true })
    expect(p3.texto).toBe(RECLAMO_SIN_DATO)
    expect(
      decidirPaso({ ...base, enviados: [...enviados, p3.texto!], pendiente: 'el libro de reclamaciones', celular: true }).texto,
    ).toBeNull()
  })

  it('sin celular lo pide una sola vez más y luego cierra', () => {
    expect(decidirPaso({ ...base, enviados: [inicio], pendiente: 'No terminaron la obra' }).texto).toBe(RECLAMO_PEDIR_CELULAR)
    expect(
      decidirPaso({ ...base, enviados: [inicio, RECLAMO_PEDIR_CELULAR], pendiente: 'no quiero darlo' }).texto,
    ).toBe(RECLAMO_CIERRE)
  })

  it('un "ok" no cierra; una foto sí cuenta como respuesta', () => {
    expect(decidirPaso({ ...base, enviados: [inicio], pendiente: 'ok 👍', celular: true }).texto).toBeNull()
    expect(decidirPaso({ ...base, enviados: [inicio], archivo: true, celular: true }).texto).toBe(RECLAMO_CIERRE)
  })

  it('después del cierre calla', () => {
    expect(decidirPaso({ ...base, enviados: [inicio, RECLAMO_CIERRE], pendiente: 'ya van 3 meses', celular: true }).texto).toBeNull()
  })

  it('si ya dio todo, cierra directo', () => {
    expect(
      decidirPaso({ ...base, pendiente: 'Soy Ana y no me entregaron', celular: true, analisis: { detalle: true, nombre: true } }).texto,
    ).toBe(RECLAMO_CIERRE)
  })
})

describe('estado', () => {
  const ahora = Date.parse('2026-12-28T15:00:00Z')
  const marca = (ms: number) => ({ tipo: 'atc', motivo: 'reclamo', reclamo_at: new Date(ahora - ms).toISOString() })
  it('vale 24 h y solo para reclamos', () => {
    expect(reclamoVigenteDesde(marca(1000), ahora)).not.toBeNull()
    expect(reclamoVigenteDesde(marca(RECLAMO_VENTANA_MS + 1), ahora)).toBeNull()
    expect(reclamoVigenteDesde({ tipo: 'lead', motivo: '' }, ahora)).toBeNull()
  })
  it('una respuesta inválida de la IA no cuenta', () => {
    expect(parseAnalisis({ detalle: true })).toBeNull()
  })
})
