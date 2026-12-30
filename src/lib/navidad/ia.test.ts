import { describe, expect, it } from 'vitest'
import { daMonto, leerRespuestaIa } from './ia'
import { MENSAJE_31, PASOS_NAVIDAD } from './secuencia'

describe('daMonto', () => {
  it.each([
    'Cuesta S/ 1200',
    'S/ *1200*',
    'S / 1200',
    'Son *1200* soles',
    'Son dos mil soles',
    'Cuesta mil quinientos soles',
    'Cuesta mil quinientos',
    '1200 nuevos soles',
    '1200 PEN',
    'US$ 300',
    'Desde 1500 aproximadamente',
    'La inversión es de 3500',
    'El precio es aproximadamente unos 1500',
    'El precio es de 1,500',
    'Tienes 10% menos',
    'Cuesta 90',
    'El precio aprox. es 1500',
    'US 500',
    'Está en 1500',
  ])('bloquea: %s', (t) => expect(daMonto(t)).toBe(true))

  it.each([
    'Un asesor preparará tu cotización el lunes 4 de enero.',
    '¡Todo listo para el 2027!',
    'Tu cotización estará lista para empezar el 2027 con todo.',
    'Atendemos desde el lunes 4 de enero, de 8 a 5.',
    'Hacemos mesas desde 120 cm de largo.',
    'El precio lo confirma tu asesor el lunes 4.',
    'Estamos en Av. Los Pinos s/n, Lima.',
    '¿Es para un solo local?',
    'Hacemos mesas desde 1200 mm.',
    '100% de calidad garantizada.',
    'Estará en 2027.',
    'La mesa sale en 15 días.',
  ])('deja pasar: %s', (t) => expect(daMonto(t)).toBe(false))

  it('no bloquea los mensajes de la casa', () => {
    const textos = [MENSAJE_31.body, ...PASOS_NAVIDAD.flatMap((p) => [p.mensaje.body, ...Object.values(p.respuestas)])]
    expect(textos.filter(daMonto)).toEqual([])
  })
})

it('leerRespuestaIa quita las marcas y descarta lo vacío', () => {
  expect(leerRespuestaIa('¡Gracias! [[LIMA]]')).toEqual({ texto: '¡Gracias!', ubicacion: true })
  expect(leerRespuestaIa('[[HANDOFF]]')).toBeNull()
})
