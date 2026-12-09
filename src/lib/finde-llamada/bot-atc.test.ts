import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Flujo de fin de semana: casos ATC (clasificador de la derivación),
// número extranjero (aviso de Perú), contacto sin celular y medios
// (audio transcrito, foto). Base de datos falsa en memoria.

const enviados = vi.hoisted(() => ({ textos: [] as string[], botones: [] as unknown[] }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: vi.fn(async (a: { text: string }) => {
    enviados.textos.push(a.text)
    return { whatsapp_message_id: 'w' }
  }),
  engineSendInteractiveButtons: vi.fn(async (a: unknown) => {
    enviados.botones.push(a)
    return { whatsapp_message_id: 'w' }
  }),
}))
vi.mock('@/lib/derivacion-auto', () => ({
  HORARIO_DERIVACION: { esFeriado: () => false },
  NOTA_FINDE_PREFIJO: 'Fin de semana:',
  esNumeroExtranjero: (p: string | null | undefined) => {
    const d = (p ?? '').replace(/\D/g, '')
    return d.length > 0 && !/^(51)?9\d{8}$/.test(d)
  },
}))
vi.mock('@/lib/derivacion-clasificar', () => ({
  MOTIVO_ATC_TEXTO: {
    trabajo: 'Busca trabajo',
    spam: 'Spam',
    proveedor: 'Proveedor',
    otro_tema: 'Otro tema',
    extranjero: 'Número extranjero (fuera de Perú)',
  },
}))
vi.mock('@/lib/ai/debounce', () => ({
  lastBusinessMessageIs: vi.fn(async () => false),
  runDebounced: vi.fn(async (_db: unknown, _c: string, p: (t: { rerunSince: null }) => Promise<void>) => {
    await p({ rerunSince: null })
    return 'done'
  }),
}))
const ia = vi.hoisted(() => ({ extraer: vi.fn(), hora: vi.fn(), responder: vi.fn() }))
vi.mock('./ia', () => {
  const sinIa = () => ({
    datos: { nombre: null, tipo: null, detalle: null, rubro: null, ubicacion: null, ciudad: null },
    noDa: [],
    intencion: null,
    hora: { tipo: 'nada' },
    dia: null,
    otroIdioma: false,
    otraLinea: null,
  })
  return {
    interpretacionSinIa: sinIa,
    // La IA simulada: los datos de ia.extraer y la hora de ia.hora.
    interpretarMensajeFinde: async (db: unknown, a: string, c: string, m: { texto: string; imagen: unknown }) => ({
      ...sinIa(),
      datos: await ia.extraer(db, a, c, m.texto, m.imagen),
      hora: await ia.hora(db, a, c, m.texto),
    }),
    responderPreguntaFinde: ia.responder,
  }
})
vi.mock('./lideres', () => ({ cargarLideres: async () => [], lideresConfig: () => ['Líder'] }))
const aiConfig = vi.hoisted(() => ({ valor: null as Record<string, unknown> | null }))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: vi.fn(async () => aiConfig.valor) }))
const media = vi.hoisted(() => ({ transcribir: vi.fn(), imagen: vi.fn() }))
vi.mock('@/lib/ai/inbound-audio', () => ({ transcribeInboundAudio: media.transcribir }))
vi.mock('@/lib/ai/image-block', () => ({ fetchImageBlock: media.imagen }))

import { CLAVE_ESTADO, iniciarFindeSiToca, responderFindeSiToca, type FindeDeps } from './bot'
import { DATOS_VACIOS, TEXTO_REPREGUNTA_HORA, TEXTO_SALUDO } from './datos'
import { ASK_PHONE_TEXT, NO_PHONE_GIVE_UP_TEXT } from '@/lib/ai/awaiting-phone'
import { runEnModoPrueba } from '@/lib/modo-prueba/servidor'
import type { DispatchInboundInput, ParsedInbound } from '@/lib/flows/types'

// ---------- base de datos falsa ----------
interface Fake {
  vars: Record<string, unknown>
  contacto: Record<string, unknown> | null
  mensaje: Record<string, unknown> | null
  notas: string[]
  inserts: { tabla: string; fila: unknown }[]
}

function fakeDb(f: Fake) {
  function builder(tabla: string) {
    const b: Record<string, unknown> = {}
    const self = () => b
    for (const m of ['select', 'eq', 'neq', 'in', 'order', 'limit', 'update', 'delete', 'lte', 'gte']) b[m] = self
    b.insert = (fila: { texto?: string }) => {
      f.inserts.push({ tabla, fila })
      if (tabla === 'prueba_bot_notas' && fila.texto) f.notas.push(fila.texto)
      return b
    }
    b.maybeSingle = async () => {
      if (tabla === 'flow_contact_state') return { data: { known_vars: f.vars }, error: null }
      if (tabla === 'contacts') return { data: f.contacto, error: null }
      if (tabla === 'messages') return { data: f.mensaje, error: null }
      return { data: null, error: null }
    }
    b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok)
    return b
  }
  return {
    from: (tabla: string) => builder(tabla),
    rpc: async (_n: string, args: { p_vars: Record<string, unknown> }) => {
      Object.assign(f.vars, args.p_vars)
      return { error: null }
    },
  } as never
}

const lima = (fecha: string, hhmm: string) => new Date(`${fecha}T${hhmm}:00-05:00`)

function entrada(message: ParsedInbound): DispatchInboundInput {
  return { accountId: 'a1', userId: 'u1', contactId: 'k1', conversationId: 'c1', message }
}
const texto = (t: string): ParsedInbound => ({ kind: 'text', text: t, meta_message_id: 'm1' })

function deps(over: Partial<FindeDeps> = {}): FindeDeps & Record<string, ReturnType<typeof vi.fn>> {
  return {
    clasificar: vi.fn(async () => ({ tipo: 'lead', motivo: '' })),
    verificarPeru: vi.fn(async () => 'peru'),
    avisoPeru: vi.fn(async () => ({
      texto: 'Solo atendemos pedidos dentro de Perú.',
      boton: { reply_id: 'si_peru', title: 'Sí, estoy en Perú' },
    })),
    noCliente: vi.fn(async () => undefined),
    fueraDePeru: vi.fn(async () => undefined),
    guardarCelular: vi.fn(async () => true),
    ...over,
  } as never
}

const DATOS_COMPLETOS = { nombre: 'Pedro', tipo: 'producto', detalle: 'racks', rubro: 'tienda', ubicacion: 'provincia', ciudad: 'Arequipa' }

function estadoEn(etapa: string, extra: Record<string, unknown> = {}) {
  return {
    etapa,
    inicio: lima('2026-12-12', '15:00').toISOString(),
    datos: DATOS_COMPLETOS,
    pidioDatos: true,
    saludoEnviado: true,
    fecha: '2026-12-14',
    ...extra,
  }
}

let f: Fake
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(lima('2026-12-12', '15:00'))
  vi.stubEnv('FINDE_LLAMADA', '1')
  enviados.textos.length = 0
  enviados.botones.length = 0
  ia.extraer.mockReset().mockResolvedValue({ ...DATOS_VACIOS })
  ia.hora.mockReset().mockResolvedValue({ tipo: 'nada' })
  media.transcribir.mockReset()
  media.imagen.mockReset()
  aiConfig.valor = null
  f = { vars: {}, contacto: { phone: '51987654321' }, mensaje: null, notas: [], inserts: [] }
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const estado = () => f.vars[CLAVE_ESTADO] as Record<string, unknown>

describe('caso ATC durante el flujo', () => {
  it('"busco trabajo" tras pedir racks: sale del flujo, no pregunta la hora ni programa llamada', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...DATOS_VACIOS, tipo: 'producto', detalle: 'racks' } })
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'trabajo' })) as never })
    const r = await responderFindeSiToca(fakeDb(f), entrada(texto('busco trabajo')), d)
    expect(r?.consumed).toBe(true)
    expect(d.noCliente).toHaveBeenCalledTimes(1)
    expect(d.fueraDePeru).not.toHaveBeenCalled()
    expect(ia.extraer).not.toHaveBeenCalled()
    expect(enviados.textos).toEqual([])
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'trabajo' })
    expect(f.inserts.some((i) => i.tabla === 'llamadas_programadas')).toBe(false)
    expect(d.clasificar).toHaveBeenCalledWith({ accountId: 'a1', conversationId: 'c1', numeroExtranjero: false })
  })

  it('en la etapa de la hora también: spam → no programa llamada', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'spam' })) as never })
    await responderFindeSiToca(fakeDb(f), entrada(texto('compra bitcoin ya y gana dinero facil desde casa')), d)
    expect(d.noCliente).toHaveBeenCalled()
    expect(enviados.textos).toEqual([])
    expect(f.inserts.some((i) => i.tabla === 'llamadas_programadas')).toBe(false)
  })

  it('en Probar bot deja la nota "[Prueba] Detectado como …"', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos')
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'proveedor' })) as never })
    await runEnModoPrueba({ conversationId: 'c1', findeSimulado: lima('2026-12-12', '15:00').toISOString() }, () =>
      responderFindeSiToca(fakeDb(f), entrada(texto('les ofrezco mis servicios')), d),
    )
    expect(f.notas.some((n) => n.startsWith('[Prueba] Detectado como Proveedor: sale del flujo de fin de semana'))).toBe(true)
  })

  it('extranjero fuera de Perú (número extranjero): despedida y pausa, sin llamada', async () => {
    f.contacto = { phone: '34600111222' }
    f.vars[CLAVE_ESTADO] = estadoEn('datos')
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'extranjero' })) as never })
    await responderFindeSiToca(fakeDb(f), entrada(texto('es para Madrid')), d)
    expect(d.fueraDePeru).toHaveBeenCalledWith('34600111222')
    expect(d.noCliente).not.toHaveBeenCalled()
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'extranjero' })
  })

  it('si la IA falla, sigue el flujo normal', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos')
    ia.extraer.mockResolvedValue(DATOS_COMPLETOS)
    const d = deps({ clasificar: vi.fn(async () => Promise.reject(new Error('sin saldo'))) as never })
    await responderFindeSiToca(fakeDb(f), entrada(texto('soy Pedro de Arequipa')), d)
    expect(d.noCliente).not.toHaveBeenCalled()
    expect(estado()).toMatchObject({ etapa: 'hora' })
    expect(enviados.textos[0]).toMatch(/A qué hora te conviene/)
  })

  it('lead: sigue igual que antes', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada(texto('a las 10')), deps())
    expect(enviados.textos[0]).toMatch(/a las 10:00/)
    expect(f.inserts.some((i) => i.tabla === 'llamadas_programadas')).toBe(true)
  })
})

describe('primer mensaje que ya no es de un cliente (noCliente)', () => {
  it('"quiero un trabajo": línea de cortesía (noCliente) y nota "Detectado como Busca trabajo", sin saludo', async () => {
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'trabajo' })) as never })
    const r = await runEnModoPrueba(
      { conversationId: 'c1', findeSimulado: lima('2026-12-12', '15:00').toISOString() },
      () => iniciarFindeSiToca(fakeDb(f), entrada(texto('quiero un trabajo')), d, { noCliente: true }),
    )
    expect(r?.consumed).toBe(true)
    expect(d.noCliente).toHaveBeenCalledTimes(1)
    expect(enviados.textos).not.toContain(TEXTO_SALUDO)
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'trabajo' })
    expect(f.notas.some((n) => n.startsWith('[Prueba] Detectado como Busca trabajo:'))).toBe(true)
  })

  it('si la derivación no lo confirma como ATC: null (responde la IA general, como entre semana)', async () => {
    const r = await iniciarFindeSiToca(fakeDb(f), entrada(texto('quiero un trabajo')), deps(), { noCliente: true })
    expect(r).toBeNull()
    expect(enviados.textos).toEqual([])
  })
})

describe('número extranjero', () => {
  it('primer mensaje: envía el aviso de Perú en vez del saludo', async () => {
    f.contacto = { phone: '34600111222' }
    const r = await iniciarFindeSiToca(fakeDb(f), entrada(texto('hola info')), deps())
    expect(r?.consumed).toBe(true)
    expect(enviados.textos).toEqual([])
    expect(enviados.botones).toHaveLength(1)
    expect(estado()).toMatchObject({ etapa: 'peru', saludoEnviado: false })
  })

  it('toca "Sí, estoy en Perú": sigue con el saludo corto', async () => {
    f.contacto = { phone: '34600111222' }
    f.vars[CLAVE_ESTADO] = estadoEn('peru', {
      saludoEnviado: false,
      datos: DATOS_VACIOS,
      aviso: { texto: 'x', boton: { reply_id: 'si_peru', title: 'Sí, estoy en Perú' } },
    })
    await responderFindeSiToca(
      fakeDb(f),
      entrada({ kind: 'interactive_reply', reply_id: 'si_peru', reply_title: 'Sí', meta_message_id: 'm2' }),
      deps(),
    )
    expect(enviados.textos).toEqual([TEXTO_SALUDO])
    expect(estado()).toMatchObject({ etapa: 'datos', peruConfirmado: true })
  })

  it('dice que no está en Perú: despedida, sin llamada', async () => {
    f.contacto = { phone: '34600111222' }
    f.vars[CLAVE_ESTADO] = estadoEn('peru', { aviso: { texto: 'x', boton: { reply_id: 'si_peru', title: 'Sí' } } })
    const d = deps({ verificarPeru: vi.fn(async () => 'fuera_de_peru') as never })
    await responderFindeSiToca(fakeDb(f), entrada(texto('no, estoy en Chile')), d)
    expect(d.fueraDePeru).toHaveBeenCalledWith('34600111222')
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'extranjero' })
    expect(f.inserts.some((i) => i.tabla === 'llamadas_programadas')).toBe(false)
  })

  it('confirma Perú por texto con los datos completos: pregunta la hora', async () => {
    f.contacto = { phone: '34600111222' }
    f.vars[CLAVE_ESTADO] = estadoEn('peru', { aviso: { texto: 'x', boton: { reply_id: 'si_peru', title: 'Sí' } } })
    await responderFindeSiToca(fakeDb(f), entrada(texto('sí, estoy en Lima')), deps())
    expect(estado()).toMatchObject({ etapa: 'hora', peruConfirmado: true })
  })

  it('no queda claro: repite el aviso una vez', async () => {
    f.contacto = { phone: '34600111222' }
    f.vars[CLAVE_ESTADO] = estadoEn('peru', { aviso: { texto: 'x', boton: { reply_id: 'si_peru', title: 'Sí' } } })
    await responderFindeSiToca(fakeDb(f), entrada(texto('¿cuánto demora?')), deps({ verificarPeru: vi.fn(async () => 'no_claro') as never }))
    expect(enviados.botones).toHaveLength(1)
    expect(estado()).toMatchObject({ etapa: 'peru', repreguntoPeru: true })
  })
})

describe('contacto sin celular', () => {
  beforeEach(() => {
    f.contacto = { phone: null }
  })

  it('con los datos completos pide el celular antes de la hora', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos')
    ia.extraer.mockResolvedValue(DATOS_COMPLETOS)
    await responderFindeSiToca(fakeDb(f), entrada(texto('soy Pedro de Arequipa')), deps())
    expect(enviados.textos).toEqual([ASK_PHONE_TEXT])
    expect(estado()).toMatchObject({ etapa: 'celular', pidioCelular: 1 })
  })

  it('escribe su celular: se guarda y pregunta la hora', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('celular', { pidioCelular: 1 })
    const d = deps()
    await responderFindeSiToca(fakeDb(f), entrada(texto('mi número es 987 654 321')), d)
    expect(d.guardarCelular).toHaveBeenCalledWith('51987654321')
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })

  it('el número ya llegó por el botón nativo (guardado por el webhook): pregunta la hora', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('celular', { pidioCelular: 1 })
    f.contacto = { phone: '51987654321' }
    await responderFindeSiToca(fakeDb(f), entrada(texto('')), deps())
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })

  it('celular extranjero: pasa por el aviso de Perú antes de la hora', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('celular', { pidioCelular: 1 })
    await responderFindeSiToca(fakeDb(f), entrada(texto('+34 600 111 222')), deps())
    expect(estado()).toMatchObject({ etapa: 'peru' })
    expect(enviados.botones).toHaveLength(1)
  })

  it('no lo da tras pedirlo una vez más: sin llamada', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('celular', { pidioCelular: 1 })
    const db = fakeDb(f)
    await responderFindeSiToca(db, entrada(texto('no lo tengo a la mano')), deps())
    expect(enviados.textos).toEqual([ASK_PHONE_TEXT])
    await responderFindeSiToca(db, entrada(texto('no')), deps())
    expect(enviados.textos[1]).toBe(NO_PHONE_GIVE_UP_TEXT)
    expect(estado()).toMatchObject({ etapa: 'listo', sinCelular: true })
    expect(f.inserts.some((i) => i.tabla === 'llamadas_programadas')).toBe(false)
  })
})

describe('audios y fotos', () => {
  const audio: ParsedInbound = {
    kind: 'text',
    text: '',
    meta_message_id: 'm1',
    audio: { mediaId: 'x', mimeType: 'audio/ogg', messageDbId: 'r1' },
  }

  it('audio con datos: la transcripción va a la extracción', async () => {
    aiConfig.valor = { transcribeAudioEnabled: true, embeddingsApiKey: 'k' }
    media.transcribir.mockResolvedValue('soy Pedro, de Arequipa, busco racks para mi tienda')
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS })
    await responderFindeSiToca(fakeDb(f), entrada(audio), deps())
    expect(ia.extraer).toHaveBeenCalledWith(
      expect.anything(),
      'a1',
      'c1',
      'soy Pedro, de Arequipa, busco racks para mi tienda',
      null,
    )
  })

  it('audio "llámenme a las 11" en la etapa de la hora → 11:00', async () => {
    f.mensaje = { id: 'r1', transcript: 'llámenme a las 11', media_storage_url: null }
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada(audio), deps())
    expect(enviados.textos[0]).toMatch(/a las 11:00/)
  })

  it('audio en silencio (alucinación de Whisper): no es spam, repregunta sin avanzar', async () => {
    f.mensaje = { id: 'r1', transcript: 'Subtítulos realizados por la comunidad de Amara.org', media_storage_url: null }
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    const d = deps()
    const r = await responderFindeSiToca(fakeDb(f), entrada(audio), d)
    expect(r?.consumed).toBe(true)
    expect(d.clasificar).not.toHaveBeenCalled()
    expect(enviados.textos).toEqual([TEXTO_REPREGUNTA_HORA])
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })

  it('audio basura → audio claro: sigue el flujo normal', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS, pidioDatos: false })
    const db = fakeDb(f)
    const d = deps()
    f.mensaje = { id: 'r1', transcript: '', media_storage_url: null }
    await responderFindeSiToca(db, entrada(audio), d)
    expect(enviados.textos).toEqual([TEXTO_SALUDO])
    expect(d.noCliente).not.toHaveBeenCalled()
    expect(estado()).toMatchObject({ etapa: 'datos' })

    f.mensaje = { id: 'r2', transcript: 'soy Pedro, de Arequipa, busco racks para mi tienda', media_storage_url: null }
    ia.extraer.mockResolvedValue(DATOS_COMPLETOS)
    await responderFindeSiToca(db, entrada(audio), d)
    expect(d.noCliente).not.toHaveBeenCalled()
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })

  it('foto con visión: va a la extracción; sin visión cuenta como interés en un producto', async () => {
    const foto: ParsedInbound = { kind: 'text', text: '', meta_message_id: 'm1', isImageMessage: true }
    f.mensaje = { id: 'r1', transcript: null, media_storage_url: 'https://x/foto.jpg' }
    aiConfig.valor = { visionEnabled: true }
    const bloque = { type: 'image', mimeType: 'image/jpeg', base64: 'AAAA' }
    media.imagen.mockResolvedValue(bloque)
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS, pidioDatos: false })
    await responderFindeSiToca(fakeDb(f), entrada(foto), deps())
    expect(ia.extraer).toHaveBeenCalledWith(expect.anything(), 'a1', 'c1', '', bloque)

    aiConfig.valor = null
    ia.extraer.mockClear()
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS, pidioDatos: false })
    await responderFindeSiToca(fakeDb(f), entrada(foto), deps())
    expect(ia.extraer).not.toHaveBeenCalled()
    expect((estado().datos as { tipo: string }).tipo).toBe('producto')
  })
})

describe('reclasificación tras salir por spam', () => {
  it('spam → cliente claro: vuelve a clasificar una vez y retoma donde quedó', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS })
    const db = fakeDb(f)
    const clasificar = vi
      .fn()
      .mockResolvedValueOnce({ tipo: 'atc', motivo: 'spam' })
      .mockResolvedValueOnce({ tipo: 'lead', motivo: '' })
    const d = deps({ clasificar: clasificar as never })
    await responderFindeSiToca(db, entrada(texto('gana dinero con bitcoin desde tu casa, link en mi perfil')), d)
    expect(d.noCliente).toHaveBeenCalledTimes(1)
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'spam', etapaPrevia: 'datos' })

    ia.extraer.mockResolvedValue(DATOS_COMPLETOS)
    await runEnModoPrueba({ conversationId: 'c1', findeSimulado: lima('2026-12-12', '15:00').toISOString() }, () =>
      responderFindeSiToca(db, entrada(texto('perdón, soy Pedro de Arequipa, busco racks para mi tienda')), d),
    )
    expect(clasificar).toHaveBeenCalledTimes(2)
    expect(estado()).toMatchObject({ etapa: 'hora', atc: null, reclasificado: true })
    expect(enviados.textos.at(-1)).toMatch(/A qué hora te conviene/)
    expect(f.notas.some((n) => n.startsWith('[Prueba] Reclasificado como cliente'))).toBe(true)
  })

  it('si sigue siendo spam no responde, y no se reclasifica dos veces', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { atc: 'spam', etapaPrevia: 'datos' })
    const db = fakeDb(f)
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'spam' })) as never })
    expect((await responderFindeSiToca(db, entrada(texto('compra bitcoin ya')), d))?.consumed).toBe(true)
    expect(enviados.textos).toEqual([])
    expect(await responderFindeSiToca(db, entrada(texto('otra cadena')), d)).toBeNull()
    expect(d.clasificar).toHaveBeenCalledTimes(1)
  })

  it('primer mensaje "quiero chamba" → "quiero góndolas": se reclasifica, reactiva el bot y pide los datos', async () => {
    const db = fakeDb(f)
    const clasificar = vi
      .fn()
      .mockResolvedValueOnce({ tipo: 'atc', motivo: 'trabajo' })
      .mockResolvedValueOnce({ tipo: 'lead', motivo: '' })
    const d = deps({ clasificar: clasificar as never })
    const sim = { conversationId: 'c1', findeSimulado: lima('2026-12-12', '15:00').toISOString() }
    await runEnModoPrueba(sim, () => iniciarFindeSiToca(db, entrada(texto('quiero chamba')), d, { noCliente: true }))
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'trabajo', etapaPrevia: 'datos' })

    ia.extraer.mockResolvedValue({ ...DATOS_VACIOS, tipo: 'producto', detalle: 'góndolas' })
    const r = await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada(texto('quiero gondolas')), d))
    expect(r?.consumed).toBe(true)
    expect(clasificar).toHaveBeenLastCalledWith(expect.objectContaining({ reclasificacion: true }))
    expect(estado()).toMatchObject({ etapa: 'datos', atc: null, reclasificado: true, pidioDatos: true })
    expect(enviados.textos.at(-1)).toMatch(/Para completar/)
    expect(f.notas.some((n) => n.startsWith('[Prueba] Reclasificado como cliente'))).toBe(true)
  })

  it('trabajo que sigue siendo trabajo: no responde y deja la nota en Probar bot', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { atc: 'trabajo', etapaPrevia: 'datos' })
    const db = fakeDb(f)
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'trabajo' })) as never })
    const sim = { conversationId: 'c1', findeSimulado: lima('2026-12-12', '15:00').toISOString() }
    const r = await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada(texto('les dejo mi CV')), d))
    expect(r?.consumed).toBe(true)
    expect(enviados.textos).toEqual([])
    expect(f.notas.some((n) => n.includes('sigue como caso ATC (Busca trabajo)'))).toBe(true)
    // Ya reclasificado: no vuelve a clasificar, solo la nota.
    expect(await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada(texto('hola?')), d))).toBeNull()
    expect(d.clasificar).toHaveBeenCalledTimes(1)
    expect(f.notas.some((n) => n.startsWith('[Prueba] Sigue como caso ATC (Busca trabajo)'))).toBe(true)
  })

  it('extranjero fuera de Perú no se reclasifica', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { atc: 'extranjero', etapaPrevia: 'datos' })
    const d = deps()
    expect(await responderFindeSiToca(fakeDb(f), entrada(texto('quiero comprar racks')), d)).toBeNull()
    expect(d.clasificar).not.toHaveBeenCalled()
  })
})
