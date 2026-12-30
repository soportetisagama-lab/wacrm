import { describe, expect, it } from 'vitest'

import {
  botonDePlantilla,
  decidirEnvio,
  INICIO_MS,
  leerEstado,
  navidadEnCurso,
  pideBaja,
  PLANTILLAS,
  respuestaBoton,
  type FilaMensaje,
} from './estado'
import { dentroDeHorario } from '@/lib/derivacion-auto'

import { MENSAJE_31, PASOS_NAVIDAD, REGRESO_ASESORES, TEXTO_RECORDATORIO, VENTANA_MIN } from './secuencia'
import { detectarUbicacion } from './ubicacion'

const DIA = 1440
const fila = (minuto: number, m: Partial<FilaMensaje> = {}): FilaMensaje => ({
  sender_type: 'customer',
  content_type: 'text',
  content_text: 'hola',
  created_at: new Date(INICIO_MS + minuto * 60_000).toISOString(),
  ...m,
})

/** Recorre los 4 días cada 5 minutos, como el cron. `responde` = minutos que tarda, o null. */
function recorrer(inicio: number, responde: (n: number) => number | null) {
  const filas = [fila(inicio)]
  const envios: { tipo: string; paso: number; minuto: number }[] = []
  let respuesta: number | null = null
  for (let t = inicio; t < REGRESO_ASESORES; t += 5) {
    if (respuesta !== null && t >= respuesta) {
      filas.push(fila(respuesta))
      respuesta = null
    }
    const e = leerEstado(filas)
    const envio = decidirEnvio(e, t)
    if (!envio) continue
    const abierto = t < e.ultima! + VENTANA_MIN
    expect(envio.tipo === 'plantilla').toBe(!abierto)
    expect(t % DIA).toBeGreaterThanOrEqual(8 * 60)
    expect(t % DIA).toBeLessThan(21 * 60 + 30)
    envios.push({ ...envio, minuto: t })
    filas.push(
      fila(t, {
        sender_type: 'bot',
        content_text: envio.tipo === 'recordatorio' ? TEXTO_RECORDATORIO : PASOS_NAVIDAD[envio.paso].mensaje.body,
        template_name: envio.tipo === 'plantilla' ? PLANTILLAS[envio.paso] : null,
      }),
    )
    const demora = responde(envios.length)
    if (demora !== null) respuesta = t + demora
  }
  return { envios, cierre: leerEstado(filas).ultima! + VENTANA_MIN }
}

describe('navidadEnCurso', () => {
  const env = {}
  it('ANIO_NUEVO_ENVIO=0 lo apaga', () =>
    expect(navidadEnCurso(new Date('2027-01-01T15:00:00Z'), { ANIO_NUEVO_ENVIO: '0' })).toBe(false))
  it.each([
    ['2026-12-31T04:59:00Z', false],
    ['2026-12-31T05:00:00Z', true],
    ['2027-01-04T12:59:00Z', true],
    ['2027-01-04T13:00:00Z', false],
  ])('%s => %s', (f, v) => expect(navidadEnCurso(new Date(f), env)).toBe(v))
})

describe('recorrido completo', () => {
  const inicios = Array.from({ length: 96 }, (_, i) => i * 60 + 7)

  it('quien responde siempre recibe los 3 mensajes y llega abierto al lunes', () => {
    for (const inicio of inicios.filter((m) => m < DIA)) {
      const { envios, cierre } = recorrer(inicio, () => 30)
      const pasos = envios.filter((e) => e.tipo === 'mensaje').map((e) => e.paso)
      expect(pasos, `inicio ${inicio}`).toEqual([0, 1, 2])
      expect(envios.some((e) => e.tipo === 'plantilla')).toBe(false)
      expect(cierre, `inicio ${inicio}`).toBeGreaterThan(REGRESO_ASESORES)
    }
  })

  it('nunca repite un paso, no satura y usa 2 plantillas como máximo', () => {
    const patrones: ((n: number) => number | null)[] = [
      () => null,
      () => 600,
      () => 1300,
      (n) => (n % 2 ? 45 : null),
      (n) => (n === 1 ? 45 : null),
      (n) => (n === 2 ? 45 : null),
    ]
    for (const inicio of inicios) {
      for (const [p, responde] of patrones.entries()) {
        const { envios } = recorrer(inicio, responde)
        const caso = `inicio ${inicio}, patrón ${p}: ${JSON.stringify(envios)}`
        const pasos = envios.filter((e) => e.tipo !== 'recordatorio').map((e) => e.paso)
        expect(new Set(pasos).size, caso).toBe(pasos.length)
        expect(envios.filter((e) => e.tipo === 'plantilla').length, caso).toBeLessThanOrEqual(2)
        for (let d = 0; d < 5; d++) {
          expect(envios.filter((e) => Math.floor(e.minuto / DIA) === d).length, caso).toBeLessThanOrEqual(3)
        }
      }
    }
  })

  it('quien no responde nunca recibe la plantilla del 3', () => {
    const { envios } = recorrer(15 * 60, () => null)
    expect(envios.at(-1)).toMatchObject({ tipo: 'plantilla', paso: 2 })
  })
})

describe('leerEstado', () => {
  it('no envía nada si el cliente no escribió desde el 31', () => {
    const e = leerEstado([fila(-300)])
    expect(e.ultima).toBeNull()
    expect(decidirEnvio(e, 2000)).toBeNull()
  })
  it('no interrumpe a quien acaba de escribir', () => {
    expect(decidirEnvio(leerEstado([fila(DIA + 900)]), DIA + 905)).toBeNull()
    expect(decidirEnvio(leerEstado([fila(DIA + 900)]), DIA + 911)).toEqual({ tipo: 'mensaje', paso: 0 })
  })
  it('sabe la ubicación por el botón, el texto o tras preguntar dos veces', () => {
    const pregunta = (m: number) => fila(m, { sender_type: 'bot', content_type: 'interactive', content_text: MENSAJE_31.body })
    expect(leerEstado([fila(1), pregunta(2)]).ubicacion).toBe(false)
    expect(leerEstado([fila(1), pregunta(2), fila(3), pregunta(4)]).ubicacion).toBe(true)
    expect(leerEstado([fila(1, { interactive_reply_id: 'an31_lima' })]).ubicacion).toBe(true)
    expect(leerEstado([fila(1, { content_text: 'soy de Arequipa' })]).ubicacion).toBe(true)
  })
})

it('todos los botones tienen respuesta', () => {
  for (const b of [MENSAJE_31, ...PASOS_NAVIDAD.map((p) => p.mensaje)].flatMap((m) => m.buttons)) {
    expect(respuestaBoton(b.id)?.texto, b.id).toBeTruthy()
  }
  expect(respuestaBoton('otro')).toBeNull()
})

it('reconoce los botones de las plantillas, solo en las suyas', () => {
  expect(botonDePlantilla('anio_nuevo_2027_proyecto', 'En enero')).toBe('an03_enero')
  expect(botonDePlantilla('anio_nuevo_2027_saludo', 'Hablar con asesor')).toBe('an01_asesor')
  expect(botonDePlantilla('recontactar', 'En enero')).toBeNull()
  expect(botonDePlantilla(null, 'En enero')).toBeNull()
})

it.each([
  ['NO', true],
  ['No, gracias.', true],
  ['no sé las medidas', false],
  ['Noche buena', false],
])('pideBaja %s => %s', (t, v) => expect(pideBaja(t)).toBe(v))

it.each([
  ['Soy de Arequipa', 'provincia'],
  ['estoy en provincia', 'provincia'],
  ['Vivo en Los Olivos', 'lima'],
  ['San Martín de Porres', 'lima'],
  ['Tarapoto, San Martín', 'provincia'],
  ['Av. Arequipa 1200, Lince', 'lima'],
  ['Soy de Cusco pero el proyecto es en Lima', null],
  ['quiero una cocina', null],
])('detectarUbicacion %s => %s', (t, v) => expect(detectarUbicacion(t)).toBe(v))

it.each([
  ['2026-12-30T16:00:00Z', true],
  ['2026-12-31T16:00:00Z', false],
  ['2027-01-02T16:00:00Z', false],
  ['2027-01-04T12:59:00Z', false],
  ['2027-01-04T13:00:00Z', true],
])('derivación en %s => %s', (f, v) => expect(dentroDeHorario(new Date(f))).toBe(v))
