import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Flujo de fin de semana: una conversación por cada forma en que puede
// escribir el cliente. Clasificador e IA simulados; base de datos falsa
// en memoria. Nada se envía a WhatsApp (engineSendText está simulado).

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
const deb = vi.hoisted(() => ({ rol: 'done' as 'done' | 'follower' }))
vi.mock('@/lib/ai/debounce', () => ({
  lastBusinessMessageIs: vi.fn(async () => false),
  runDebounced: vi.fn(async (_db: unknown, _c: string, p: (t: { rerunSince: null }) => Promise<void>) => {
    if (deb.rol === 'follower') return 'follower'
    await p({ rerunSince: null })
    return 'done'
  }),
}))
const ia = vi.hoisted(() => ({ interp: vi.fn(), responder: vi.fn() }))
const SIN_IA = vi.hoisted(() => () => ({
  datos: { nombre: null, tipo: null, detalle: null, rubro: null, ubicacion: null, ciudad: null },
  noDa: [] as string[],
  intencion: null as string | null,
  hora: { tipo: 'nada' } as { tipo: string; minutos?: number },
  dia: null as number | null,
  otroIdioma: false,
  otraLinea: null as string | null,
}))
vi.mock('./ia', () => ({
  interpretacionSinIa: SIN_IA,
  interpretarMensajeFinde: ia.interp,
  responderPreguntaFinde: ia.responder,
}))
vi.mock('./lideres', () => ({ cargarLideres: async () => [], lideresConfig: () => ['Líder'] }))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: vi.fn(async () => null) }))
vi.mock('@/lib/ai/inbound-audio', () => ({ transcribeInboundAudio: vi.fn() }))
vi.mock('@/lib/ai/image-block', () => ({ fetchImageBlock: vi.fn() }))

import { CLAVE_ESTADO, debeClasificar, iniciarFindeSiToca, responderFindeSiToca, type FindeDeps } from './bot'
import {
  DATOS_VACIOS,
  TEXTO_CANCELADO,
  TEXTO_INSULTO,
  TEXTO_OTRO_IDIOMA,
  TEXTO_REPREGUNTA_HORA,
  TEXTO_SALUDO,
  textoLlamarYa,
  textoNoLlamada,
  textoPrecio,
  textoPreguntaHora,
  textoPreguntaParaAsesor,
} from './datos'
import { runEnModoPrueba } from '@/lib/modo-prueba/servidor'
import type { DispatchInboundInput, ParsedInbound } from '@/lib/flows/types'

// ---------- base de datos falsa ----------
interface Fake {
  vars: Record<string, unknown>
  contacto: Record<string, unknown> | null
  conv: Record<string, unknown> | null
  filas: Record<string, unknown>[]
  notas: string[]
  inserts: { tabla: string; fila: Record<string, unknown> }[]
  updates: { tabla: string; fila: Record<string, unknown> }[]
  deletes: string[]
}

function fakeDb(f: Fake) {
  function builder(tabla: string) {
    const b: Record<string, unknown> = {}
    const self = () => b
    for (const m of ['select', 'eq', 'neq', 'in', 'order', 'limit', 'lte', 'gte']) b[m] = self
    b.update = (fila: Record<string, unknown>) => {
      f.updates.push({ tabla, fila })
      return b
    }
    b.delete = () => {
      f.deletes.push(tabla)
      return b
    }
    b.insert = (fila: Record<string, unknown> & { texto?: string }) => {
      f.inserts.push({ tabla, fila })
      if (tabla === 'prueba_bot_notas' && fila.texto) f.notas.push(fila.texto)
      return b
    }
    b.maybeSingle = async () => {
      if (tabla === 'flow_contact_state') return { data: { known_vars: f.vars }, error: null }
      if (tabla === 'contacts') return { data: f.contacto, error: null }
      if (tabla === 'conversations') return { data: f.conv, error: null }
      if (tabla === 'profiles') return { data: { full_name: 'Rosa Asesora' }, error: null }
      return { data: null, error: null }
    }
    b.then = (ok: (v: unknown) => unknown) =>
      Promise.resolve({ data: tabla === 'messages' ? f.filas : [], error: null }).then(ok)
    return b
  }
  return {
    from: (tabla: string) => builder(tabla),
    rpc: async (_n: string, args: { p_vars?: Record<string, unknown> }) => {
      Object.assign(f.vars, args.p_vars ?? {})
      return { error: null }
    },
  } as never
}

const lima = (fecha: string, hhmm: string) => new Date(`${fecha}T${hhmm}:00-05:00`)
const SABADO = lima('2026-12-12', '15:00')
const sim = { conversationId: 'c1', findeSimulado: SABADO.toISOString() }

let n = 0
function entrada(t: string): DispatchInboundInput {
  n += 1
  const message: ParsedInbound = { kind: 'text', text: t, meta_message_id: `m${n}` }
  return { accountId: 'a1', userId: 'u1', contactId: 'k1', conversationId: 'c1', message }
}

function deps(over: Partial<FindeDeps> = {}): FindeDeps & Record<string, ReturnType<typeof vi.fn>> {
  return {
    clasificar: vi.fn(async () => ({ tipo: 'lead', motivo: '' })),
    verificarPeru: vi.fn(async () => 'peru'),
    avisoPeru: vi.fn(async () => null),
    noCliente: vi.fn(async () => undefined),
    fueraDePeru: vi.fn(async () => undefined),
    guardarCelular: vi.fn(async () => true),
    ...over,
  } as never
}

/** Lo que la IA simulada devuelve para el próximo mensaje. */
function iaDice(parcial: Record<string, unknown>) {
  const base = SIN_IA()
  ia.interp.mockResolvedValueOnce({
    ...base,
    ...parcial,
    datos: { ...base.datos, ...((parcial.datos as object) ?? {}) },
  })
}

const COMPLETOS = { nombre: 'Ana', tipo: 'producto', detalle: 'góndolas', rubro: 'bodega', ubicacion: 'provincia', ciudad: 'Arequipa' }

function estadoEn(etapa: string, extra: Record<string, unknown> = {}) {
  return {
    etapa,
    inicio: SABADO.toISOString(),
    datos: COMPLETOS,
    pidioDatos: true,
    saludoEnviado: true,
    fecha: '2026-12-14',
    ...extra,
  }
}

const estado = () => f.vars[CLAVE_ESTADO] as Record<string, unknown>
const llamadas = () => f.inserts.filter((i) => i.tabla === 'llamadas_programadas')

let f: Fake
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(SABADO)
  vi.stubEnv('FINDE_LLAMADA', '1')
  enviados.textos.length = 0
  enviados.botones.length = 0
  deb.rol = 'done'
  ia.interp.mockReset().mockImplementation(async () => SIN_IA())
  ia.responder.mockReset().mockResolvedValue(null)
  f = { vars: {}, contacto: { phone: '51987654321' }, conv: null, filas: [], notas: [], inserts: [], updates: [], deletes: [] }
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('bug de Probar bot: "quiero chamba" → "quiero comprar" → "jimmy"', () => {
  it('reclasificado como cliente, "jimmy" no lo saca como ATC: guarda el nombre y pide lo que falta, luego la hora', async () => {
    const db = fakeDb(f)
    const clasificar = vi
      .fn()
      .mockResolvedValueOnce({ tipo: 'atc', motivo: 'trabajo' })
      .mockResolvedValueOnce({ tipo: 'lead', motivo: '' })
      // Si se volviera a clasificar con toda la conversación, saldría otra vez como trabajo.
      .mockResolvedValue({ tipo: 'atc', motivo: 'trabajo' })
    const d = deps({ clasificar: clasificar as never })
    await runEnModoPrueba(sim, () => iniciarFindeSiToca(db, entrada('quiero chamba'), d, { noCliente: true }))
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'trabajo' })

    iaDice({ datos: { tipo: 'producto' } })
    await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada('quiero comprar'), d))
    expect(estado()).toMatchObject({ etapa: 'datos', clienteConfirmado: true })
    expect(enviados.textos.at(-1)).toBe(
      'Gracias. Para completar, cuéntanos también tu nombre, tu rubro y si eres de Lima o provincia.',
    )

    // La IA no reconoce "jimmy" como nombre: igual se toma como nombre suelto.
    const r = await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada('jimmy'), d))
    expect(r?.consumed).toBe(true)
    expect(clasificar).toHaveBeenCalledTimes(2)
    expect(d.noCliente).toHaveBeenCalledTimes(1)
    expect((estado().datos as { nombre: string }).nombre).toBe('Jimmy')
    expect(enviados.textos.at(-1)).toBe('Gracias. Para completar, cuéntanos también tu rubro y si eres de Lima o provincia.')
    expect(enviados.textos.join(' ')).not.toMatch(/solo para consultas comerciales/)

    iaDice({ datos: { rubro: 'bodega', ubicacion: 'lima' } })
    await runEnModoPrueba(sim, () => responderFindeSiToca(db, entrada('bodega, de Lima'), d))
    expect(estado()).toMatchObject({ etapa: 'hora' })
    expect(enviados.textos.at(-1)).toBe(textoPreguntaHora('2026-12-14'))
  })

  it('ya confirmado, si vuelve a decir que busca trabajo sí se clasifica (con lo que dice ahora)', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { clienteConfirmado: true, datos: DATOS_VACIOS })
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'trabajo' })) as never })
    await responderFindeSiToca(fakeDb(f), entrada('en realidad busco trabajo'), d)
    expect(d.clasificar).toHaveBeenCalledWith(expect.objectContaining({ reclasificacion: true }))
    expect(estado()).toMatchObject({ etapa: 'listo', atc: 'trabajo' })
  })

  it('cliente normal que responde "jimmy" al saludo: no se clasifica ni sale como ATC', async () => {
    const db = fakeDb(f)
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'spam' })) as never })
    // "hola" corto: tampoco se clasifica.
    await iniciarFindeSiToca(db, entrada('hola'), d)
    expect(enviados.textos).toEqual([TEXTO_SALUDO])
    await responderFindeSiToca(db, entrada('jimmy'), d)
    expect(d.clasificar).not.toHaveBeenCalled()
    expect(d.noCliente).not.toHaveBeenCalled()
    expect((estado().datos as { nombre: string }).nombre).toBe('Jimmy')
    expect(enviados.textos.at(-1)).toMatch(/cuéntanos también si buscas un producto o un proyecto, tu rubro y si eres de Lima o provincia/)
  })

  it('debeClasificar: respuestas cortas no; señal de no cliente o mensaje largo sí', () => {
    const e = { clienteConfirmado: false, peruConfirmado: false }
    for (const t of ['jimmy', 'bodega', 'Lima', 'a las 10', 'provincia, Piura', '987654321']) {
      expect(debeClasificar(e, t)).toBe(false)
    }
    expect(debeClasificar(e, 'busco chamba')).toBe(true)
    expect(debeClasificar(e, 'les ofrezco mis servicios de transporte')).toBe(true)
    expect(debeClasificar(e, 'hola quisiera saber si tienen góndolas para mi bodega en Lima')).toBe(true)
    expect(debeClasificar({ ...e, clienteConfirmado: true }, 'hola quisiera saber si tienen góndolas para mi bodega')).toBe(false)
    expect(debeClasificar({ ...e, clienteConfirmado: true }, 'quiero dejar mi CV')).toBe(true)
    expect(debeClasificar(e, 'es para Madrid', true)).toBe(true)
  })
})

describe('1. todos los datos juntos o repartidos', () => {
  it('todo en el primer mensaje: no pide nada de nuevo, pregunta la hora', async () => {
    iaDice({ datos: COMPLETOS })
    await iniciarFindeSiToca(fakeDb(f), entrada('Soy Ana, bodega en Arequipa, quiero góndolas'), deps())
    expect(enviados.textos).toEqual([textoPreguntaHora('2026-12-14')])
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })

  it('parte en el primer mensaje: saludo pidiendo solo lo que falta', async () => {
    iaDice({ datos: { tipo: 'producto', detalle: 'góndolas', ubicacion: 'lima' } })
    await iniciarFindeSiToca(fakeDb(f), entrada('hola, quiero góndolas, soy de Lima'), deps())
    expect(enviados.textos).toEqual([
      '¡Hola! 👋 Gracias por escribir a SAGAMA Retail. Para atenderte mejor, cuéntanos también tu nombre y tu rubro.',
    ])
  })

  it('repartidos y en desorden: nunca vuelve a pedir lo ya dado', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS, pidioDatos: false })
    const db = fakeDb(f)
    iaDice({ datos: { ubicacion: 'provincia', ciudad: 'Piura' } })
    await responderFindeSiToca(db, entrada('soy de Piura'), deps())
    expect(enviados.textos.at(-1)).toBe(
      'Gracias. Para completar, cuéntanos también tu nombre, si buscas un producto o un proyecto y tu rubro.',
    )
    iaDice({ datos: { rubro: 'minimarket', nombre: 'Luis' } })
    await responderFindeSiToca(db, entrada('Luis, tengo un minimarket'), deps())
    expect(enviados.textos.at(-1)).toBe('Gracias. Para completar, cuéntanos también si buscas un producto o un proyecto.')
    iaDice({ datos: { tipo: 'producto', detalle: 'racks' } })
    await responderFindeSiToca(db, entrada('racks'), deps())
    expect(estado()).toMatchObject({ etapa: 'hora' })
  })
})

describe('2. solo saludo, emoji u "ok"', () => {
  it('repregunta lo que falta como mucho dos veces y luego sigue (sin bucle)', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...DATOS_VACIOS, nombre: 'Ana' } })
    const db = fakeDb(f)
    for (const t of ['hola', '👍', 'ok']) await responderFindeSiToca(db, entrada(t), deps())
    expect(enviados.textos).toHaveLength(3)
    expect(enviados.textos[0]).toMatch(/^Gracias\. Para completar/)
    expect(enviados.textos[1]).toBe(enviados.textos[0])
    expect(enviados.textos[2]).toBe(textoPreguntaHora('2026-12-14'))
    // Un saludo no gasta IA.
    expect(ia.interp).not.toHaveBeenCalled()
  })
})

describe('3. pregunta el precio', () => {
  it('nunca da el precio: lo cotiza un asesor y vuelve a la pregunta pendiente', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada('¿cuánto cuesta la góndola?'), deps())
    expect(enviados.textos).toEqual([textoPrecio('2026-12-14'), TEXTO_REPREGUNTA_HORA])
    expect(enviados.textos.join(' ')).not.toMatch(/S\/|soles|\d+\s*(soles|dólares)/i)
    expect(llamadas()).toHaveLength(0)
  })
})

describe('4. pregunta otra cosa a mitad del flujo', () => {
  it('la IA responde breve y retoma la pregunta pendiente', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...COMPLETOS, rubro: null } })
    iaDice({ intencion: 'pregunta' })
    ia.responder.mockResolvedValueOnce('Sí, hacemos envíos a todo el Perú.')
    await responderFindeSiToca(fakeDb(f), entrada('¿hacen envíos a provincia?'), deps())
    expect(enviados.textos).toEqual([
      'Sí, hacemos envíos a todo el Perú.',
      'Gracias. Para completar, cuéntanos también tu rubro.',
    ])
  })

  it('si la IA no sabe (o su respuesta traía precio), lo responde el asesor', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    iaDice({ intencion: 'pregunta' })
    await responderFindeSiToca(fakeDb(f), entrada('¿tienen catálogo?'), deps())
    expect(enviados.textos).toEqual([textoPreguntaParaAsesor('2026-12-14'), TEXTO_REPREGUNTA_HORA])
  })
})

describe('5. no quiere dar un dato', () => {
  it('sigue sin él y no lo vuelve a pedir', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...COMPLETOS, nombre: null } })
    await responderFindeSiToca(fakeDb(f), entrada('prefiero no dar mi nombre'), deps())
    expect(estado()).toMatchObject({ etapa: 'hora', noDa: ['nombre'] })
    expect(enviados.textos.join(' ')).not.toMatch(/tu nombre/)
  })
})

describe('6. da la hora junto con los datos', () => {
  it('"llámenme el martes a las 10": se programa directo, sin preguntar la hora', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: DATOS_VACIOS, pidioDatos: false, fecha: null })
    iaDice({ datos: COMPLETOS })
    await responderFindeSiToca(fakeDb(f), entrada('Soy Ana, bodega en Arequipa, quiero góndolas, llámenme el martes a las 10'), deps())
    expect(enviados.textos).toEqual([
      'Listo, te llamaremos el martes a las 10:00 a. m. 🙌 Si prefieres otra hora, escríbenos.',
    ])
    expect(llamadas()[0].fila.hora_programada).toBe(lima('2026-12-15', '10:00').toISOString())
  })
})

describe('7. formatos de hora', () => {
  const casos: [string, string][] = [
    ['10', '10:00 a. m.'],
    ['10am', '10:00 a. m.'],
    ['a las 3', '3:00 p. m.'],
    ['15:00', '3:00 p. m.'],
    ['mediodía', '12:00 m.'],
    ['temprano', '8:00 a. m.'],
    ['en la tarde', '3:00 p. m.'],
    ['cualquier hora', '9:00 a. m.'],
    ['cuando puedan', '9:00 a. m.'],
    ['después de las 4', '4:30 p. m.'],
  ]
  for (const [t, hora] of casos) {
    it(`"${t}" → ${hora}`, async () => {
      f.vars[CLAVE_ESTADO] = estadoEn('hora')
      await responderFindeSiToca(fakeDb(f), entrada(t), deps())
      expect(enviados.textos).toEqual([`Listo, te llamaremos el lunes a las ${hora} 🙌 Si prefieres otra hora, escríbenos.`])
    })
  }
})

describe('8. otro día', () => {
  it('"el lunes no puedo, el martes" → pide la hora del martes y lo programa ese día', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    const db = fakeDb(f)
    await responderFindeSiToca(db, entrada('el lunes no puedo, el martes'), deps())
    expect(enviados.textos).toEqual([`Perfecto, el martes. ${TEXTO_REPREGUNTA_HORA}`])
    await responderFindeSiToca(db, entrada('a las 11'), deps())
    expect(enviados.textos.at(-1)).toMatch(/el martes a las 11:00 a\. m\./)
    expect(llamadas()[0].fila.hora_programada).toBe(lima('2026-12-15', '11:00').toISOString())
  })

  it('"miércoles 11" → miércoles 11:00', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada('miércoles 11'), deps())
    expect(enviados.textos[0]).toMatch(/el miércoles a las 11:00 a\. m\./)
  })
})

describe('9. quiere que lo llamen ya', () => {
  it('explica que el equipo atiende el lunes desde las 8:00 y sigue', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada('llámenme ahora, quiero hablar con una persona'), deps())
    expect(enviados.textos).toEqual([textoLlamarYa('2026-12-14'), TEXTO_REPREGUNTA_HORA])
  })
})

describe('10. no quiere llamada', () => {
  it('sin llamada; nota "prefiere WhatsApp" para el asesor; cola normal del lunes', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await runEnModoPrueba(sim, () => responderFindeSiToca(fakeDb(f), entrada('no me llamen, escríbanme por aquí'), deps()))
    expect(enviados.textos).toEqual([textoNoLlamada('2026-12-14')])
    expect(estado()).toMatchObject({ etapa: 'listo', preferenciaWhatsapp: true })
    expect(f.notas.some((x) => x.includes('Nota para el asesor: Fin de semana: prefiere WhatsApp'))).toBe(true)
    expect(llamadas()).toHaveLength(0)
  })

  it('en el WhatsApp real la nota queda en la nota interna del chat', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos')
    await responderFindeSiToca(fakeDb(f), entrada('prefiero que me escriban por whatsapp'), deps())
    const nota = f.updates.find((u) => u.tabla === 'conversations' && 'ai_handoff_summary' in u.fila)
    expect(String(nota?.fila.ai_handoff_summary)).toMatch(/^Fin de semana: prefiere WhatsApp/)
  })
})

describe('11. cambia la hora después de confirmada', () => {
  it('"mejor a las 11" → reprograma la llamada pendiente y confirma', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    await responderFindeSiToca(fakeDb(f), entrada('mejor a las 11'), deps())
    expect(enviados.textos).toEqual(['Listo, cambiamos tu llamada: te llamaremos el lunes a las 11:00 a. m. 🙌'])
    expect(estado()).toMatchObject({ minutos: 660 })
    expect(llamadas()[0].fila.hora_programada).toBe(lima('2026-12-14', '11:00').toISOString())
  })

  it('"mejor el jueves" → mismo horario, otro día', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    await responderFindeSiToca(fakeDb(f), entrada('mejor el jueves'), deps())
    expect(enviados.textos[0]).toMatch(/el jueves a las 10:00 a\. m\./)
  })
})

describe('12. da otro número para la llamada', () => {
  it('se guarda como número de la llamada (9 dígitos) y se muestra al asesor', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada('llámenme al 912 345 678 a las 10'), deps())
    expect(enviados.textos).toEqual([
      'Listo, te llamaremos al 912 345 678 el lunes a las 10:00 a. m. 🙌 Si prefieres otra hora, escríbenos.',
    ])
    expect(llamadas()[0].fila.datos).toMatchObject({ telefono_llamada: '51912345678' })
  })

  it('un número incompleto no se toma', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    expect(await responderFindeSiToca(fakeDb(f), entrada('llámenme al 91234'), deps())).toBeNull()
    expect(estado().telefonoLlamada ?? null).toBeNull()
  })
})

describe('13. escribe después de confirmada', () => {
  it('"¿a qué hora me llaman?" → recuerda la hora; "ok gracias" → lo responde la despedida normal', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    const db = fakeDb(f)
    await responderFindeSiToca(db, entrada('¿a qué hora me llaman?'), deps())
    expect(enviados.textos).toEqual(['Te llamaremos el lunes a las 10:00 a. m. 🙌 Si prefieres otra hora, escríbenos.'])
    expect(await responderFindeSiToca(db, entrada('ok gracias'), deps())).toBeNull()
    expect(estado()).toMatchObject({ etapa: 'listo' })
  })

  it('pregunta el precio después de confirmada: nunca precio', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    await responderFindeSiToca(fakeDb(f), entrada('¿y cuánto cuesta?'), deps())
    expect(enviados.textos).toEqual([textoPrecio('2026-12-14')])
  })
})

describe('14. cancela', () => {
  it('"ya no, gracias, ya compré" → cancela la llamada pendiente y se despide', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('listo', { minutos: 600 })
    await responderFindeSiToca(fakeDb(f), entrada('ya no, gracias, ya compré'), deps())
    expect(enviados.textos).toEqual([TEXTO_CANCELADO])
    expect(f.deletes).toContain('llamadas_programadas')
    expect(estado()).toMatchObject({ cancelado: true })
  })
})

describe('15. varios mensajes seguidos (ráfaga)', () => {
  it('el primero responde una sola vez con el texto de todos; los demás no responden', async () => {
    const ahora = new Date().toISOString()
    f.filas = [
      { message_id: 'm3', sender_type: 'customer', content_type: 'text', content_text: 'soy Ana de Arequipa', created_at: ahora },
      { message_id: 'm2', sender_type: 'customer', content_type: 'text', content_text: 'busco góndolas para mi bodega', created_at: ahora },
      { message_id: 'm1', sender_type: 'customer', content_type: 'text', content_text: 'hola', created_at: ahora },
    ]
    n = 0
    iaDice({ datos: COMPLETOS })
    await iniciarFindeSiToca(fakeDb(f), entrada('hola'), deps())
    expect(ia.interp).toHaveBeenCalledWith(
      expect.anything(),
      'a1',
      'c1',
      expect.objectContaining({ texto: 'hola\nbusco góndolas para mi bodega\nsoy Ana de Arequipa' }),
    )
    expect(enviados.textos).toEqual([textoPreguntaHora('2026-12-14')])

    deb.rol = 'follower'
    const r = await responderFindeSiToca(fakeDb(f), entrada('soy Ana de Arequipa'), deps())
    expect(r?.consumed).toBe(true)
    expect(enviados.textos).toHaveLength(1)
  })
})

describe('16. producto de otra línea', () => {
  it('nota para el asesor (evalúa derivar) y el flujo sigue', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...COMPLETOS, tipo: null, detalle: null } })
    iaDice({ datos: { tipo: 'producto', detalle: 'cocina industrial' }, otraLinea: 'Inox' })
    await runEnModoPrueba(sim, () => responderFindeSiToca(fakeDb(f), entrada('quiero una cocina industrial'), deps()))
    expect(f.notas.some((x) => x.includes('otra línea (Inox)'))).toBe(true)
    expect(estado()).toMatchObject({ etapa: 'hora', otraLinea: 'Inox' })
  })
})

describe('17. cliente que vuelve con asesor asignado', () => {
  it('la llamada queda asignada a su asesor', async () => {
    f.conv = { assigned_agent_id: 'asesor-1' }
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    await responderFindeSiToca(fakeDb(f), entrada('a las 10'), deps())
    expect(llamadas()[0].fila).toMatchObject({ asignado_a: 'asesor-1', estado: 'pendiente' })
  })
})

describe('18. llega el lunes 8:00 con el flujo a medias', () => {
  it('se cierra con lo que haya y sigue el flujo normal (null)', async () => {
    vi.setSystemTime(lima('2026-12-14', '08:30'))
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...DATOS_VACIOS, nombre: 'Ana' } })
    expect(await responderFindeSiToca(fakeDb(f), entrada('quiero góndolas'), deps())).toBeNull()
    expect(estado()).toMatchObject({ etapa: 'listo' })
    expect(enviados.textos).toEqual([])
    const nota = f.updates.find((u) => u.tabla === 'conversations' && 'ai_handoff_summary' in u.fila)
    expect(String(nota?.fila.ai_handoff_summary)).toMatch(/Fin de semana: datos que dio el fin de semana: Ana/)
  })
})

describe('19. insultos y otro idioma', () => {
  it('insulto: respuesta cortés y la pregunta pendiente (sin clasificar si es corto)', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('hora')
    const d = deps()
    await responderFindeSiToca(fakeDb(f), entrada('son unos estafadores'), d)
    expect(enviados.textos).toEqual([TEXTO_INSULTO, TEXTO_REPREGUNTA_HORA])
    expect(d.clasificar).not.toHaveBeenCalled()
  })

  it('inglés: responde en español simple y sigue', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...COMPLETOS, rubro: null } })
    iaDice({ otroIdioma: true })
    await responderFindeSiToca(fakeDb(f), entrada('hello, I need shelves for my store'), deps())
    expect(enviados.textos[0]).toBe(TEXTO_OTRO_IDIOMA)
    expect(enviados.textos[1]).toBe('Gracias. Para completar, cuéntanos también tu rubro.')
  })
})

describe('20. respuestas cortas nunca sacan como ATC', () => {
  it('"lima", "bodega", "a las 10" con un clasificador que diría ATC: el flujo sigue', async () => {
    f.vars[CLAVE_ESTADO] = estadoEn('datos', { datos: { ...COMPLETOS, rubro: null, ubicacion: null } })
    const db = fakeDb(f)
    const d = deps({ clasificar: vi.fn(async () => ({ tipo: 'atc', motivo: 'otro_tema' })) as never })
    iaDice({ datos: { ubicacion: 'lima' } })
    await responderFindeSiToca(db, entrada('lima'), d)
    iaDice({ datos: { rubro: 'bodega' } })
    await responderFindeSiToca(db, entrada('bodega'), d)
    await responderFindeSiToca(db, entrada('a las 10'), d)
    expect(d.clasificar).not.toHaveBeenCalled()
    expect(d.noCliente).not.toHaveBeenCalled()
    expect(llamadas()).toHaveLength(1)
  })
})
