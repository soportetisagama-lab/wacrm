import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: vi.fn() }))
vi.mock('@/lib/ai/providers/openai', () => ({ generateOpenAiStructured: vi.fn() }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: vi.fn(async () => undefined) }))

import { loadAiConfig } from '@/lib/ai/config'
import { generateOpenAiStructured } from '@/lib/ai/providers/openai'
import {
  armarTranscripcion,
  buildClasificarPrompt,
  clasificadorOpenAi,
  verificadorPeruOpenAi,
  parseClasificacion,
  CLASIFICACION_LEAD,
  CLASIFICAR_TIMEOUT_MS,
  lineasDeMensajes,
  soloSaludoYAudiosVacios,
  limpiarResumen,
  resumenDeRespaldo,
  resumidorPedidoOpenAi,
  RESUMEN_MAX,
} from './derivacion-clasificar'

const loadAiConfigMock = vi.mocked(loadAiConfig)
const generateMock = vi.mocked(generateOpenAiStructured)

/** DB mínima: solo `messages` (orden descendente, como la consulta real). */
function fakeDb(
  rows: { sender_type: string; content_type?: string; content_text: string | null; transcript?: string | null }[],
) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: async () => ({ data: [...rows].reverse(), error: null }),
  }
  return { from: () => chain } as unknown as SupabaseClient
}

const CONFIG = {
  provider: 'openai' as const,
  model: 'gpt-4o-mini',
  apiKey: 'sk-test',
  systemPrompt: 'Vendemos acero inoxidable.',
  isActive: true,
}

const INPUT = { accountId: 'acc-1', conversationId: 'conv-1', numeroExtranjero: true }

beforeEach(() => {
  loadAiConfigMock.mockReset()
  generateMock.mockReset()
})

describe('parseClasificacion', () => {
  it('acepta lead y atc con motivo válido', () => {
    expect(parseClasificacion({ tipo: 'lead', motivo: '' })).toEqual(CLASIFICACION_LEAD)
    expect(parseClasificacion({ tipo: 'atc', motivo: 'proveedor' })).toEqual({ tipo: 'atc', motivo: 'proveedor' })
  })
  it('rechaza lo inválido', () => {
    expect(parseClasificacion({ tipo: 'atc', motivo: '' })).toBeNull()
    expect(parseClasificacion({ tipo: 'otro' })).toBeNull()
    expect(parseClasificacion(null)).toBeNull()
  })
})

describe('armarTranscripcion', () => {
  it('pasa el dato de número extranjero y oculta teléfonos', () => {
    const t = armarTranscripcion([{ de: 'Cliente', texto: 'Llámame al +1 202 555 0100' }], true)
    expect(t).toContain('Número extranjero: sí')
    expect(t).toContain('Cliente: Llámame al [número]')
    expect(t).not.toContain('555')
  })
})

describe('clasificadorOpenAi', () => {
  const db = fakeDb([
    { sender_type: 'customer', content_text: 'Hola, quiero cotizar planchas para una obra en Lima' },
    { sender_type: 'bot', content_text: '¿Qué medidas necesitas?' },
  ])

  it('usa OpenAI con la config de la cuenta y devuelve la decisión de la IA', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockResolvedValue({ data: { tipo: 'lead', motivo: '' }, usage: null })
    expect(await clasificadorOpenAi(db)(INPUT)).toEqual(CLASIFICACION_LEAD)
    const args = generateMock.mock.calls[0][0]
    expect(args.apiKey).toBe('sk-test')
    expect(args.timeoutMs).toBe(CLASIFICAR_TIMEOUT_MS)
    expect(args.temperature).toBe(0)
    const content = args.messages[0].content as string
    expect(content).toContain('Número extranjero: sí')
    expect(content).toContain('Cliente: Hola, quiero cotizar')
    expect(content).toContain('Bot: ¿Qué medidas necesitas?')
  })

  it('devuelve atc cuando la IA lo decide', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockResolvedValue({ data: { tipo: 'atc', motivo: 'trabajo' }, usage: null })
    expect(await clasificadorOpenAi(db)(INPUT)).toEqual({ tipo: 'atc', motivo: 'trabajo' })
  })

  it('IA caída, sin saldo o respuesta inválida → lanza (nunca adivina lead)', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockRejectedValueOnce(new Error('insufficient_quota'))
    await expect(clasificadorOpenAi(db)(INPUT)).rejects.toThrow('insufficient_quota')
    generateMock.mockResolvedValueOnce({ data: { tipo: 'quizás' }, usage: null })
    await expect(clasificadorOpenAi(db)(INPUT)).rejects.toThrow('respuesta inválida')
  })

  it('nunca usa otro proveedor: si la cuenta no es OpenAI o no tiene IA, lanza', async () => {
    loadAiConfigMock.mockResolvedValueOnce({ ...CONFIG, provider: 'anthropic' } as never)
    await expect(clasificadorOpenAi(db)(INPUT)).rejects.toThrow('no es OpenAI')
    loadAiConfigMock.mockResolvedValueOnce(null as never)
    await expect(clasificadorOpenAi(db)(INPUT)).rejects.toThrow('no tiene IA')
    expect(generateMock).not.toHaveBeenCalled()
  })
})

describe('audios sin contenido (silencio, ruido o alucinación de Whisper)', () => {
  const AMARA = 'Subtítulos realizados por la comunidad de Amara.org'

  it('lineasDeMensajes omite audios vacíos o alucinados y los cuenta', () => {
    const r = lineasDeMensajes([
      { sender_type: 'customer', content_type: 'text', content_text: 'Hola, vi su anuncio' },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: AMARA },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: '' },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: null },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: 'Quiero exhibidores' },
    ])
    expect(r.audiosSinContenido).toBe(3)
    expect(r.lineas).toEqual([
      { de: 'Cliente', texto: 'Hola, vi su anuncio' },
      { de: 'Cliente', texto: 'Quiero exhibidores' },
    ])
    expect(soloSaludoYAudiosVacios(r)).toBe(false)
  })

  it('saludo del anuncio + audios alucinados → lead sin llamar a la IA', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    const db = fakeDb([
      { sender_type: 'customer', content_type: 'text', content_text: '¡Hola! Quiero más información' },
      { sender_type: 'bot', content_type: 'text', content_text: 'Hola, ¿en qué te ayudo?' },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: AMARA },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: AMARA },
    ])
    expect(await clasificadorOpenAi(db)(INPUT)).toEqual(CLASIFICACION_LEAD)
    expect(generateMock).not.toHaveBeenCalled()
  })

  it('con contenido real además del saludo, la IA decide sin ver la alucinación', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockResolvedValue({ data: { tipo: 'lead', motivo: '' }, usage: null })
    const db = fakeDb([
      { sender_type: 'customer', content_type: 'text', content_text: 'Hola' },
      { sender_type: 'customer', content_type: 'audio', content_text: null, transcript: AMARA },
      { sender_type: 'customer', content_type: 'text', content_text: 'Necesito una mesa de acero' },
    ])
    await clasificadorOpenAi(db)(INPUT)
    const content = generateMock.mock.calls[0][0].messages[0].content as string
    expect(content).not.toContain('Amara')
    expect(content).toContain('Cliente: Necesito una mesa de acero')
    expect(generateMock.mock.calls[0][0].systemPrompt).toContain('nunca cuentan como spam')
  })
})

describe('buildClasificarPrompt: clientes que no son proveedores', () => {
  it('quien pide remodelar o amoblar su propio espacio es lead aunque escriba por una empresa', () => {
    const p = buildClasificarPrompt()
    expect(p).toContain('Nunca es "proveedor" quien quiere que la empresa le haga')
    expect(p).toMatch(/remodele/)
    expect(p).toMatch(/razón social/)
  })
  it('Castor: Lima y Callao son lead; provincia va a ATC (otro_tema); sin ubicación, lead', () => {
    const p = buildClasificarPrompt()
    expect(p).toMatch(/del Callao[\s\S]*es "lead"/)
    expect(p).toMatch(/en provincia[\s\S]*"atc" con motivo "otro_tema"/)
    expect(p).toMatch(/Si no dijo dónde es o no está claro, es "lead"/)
    expect(p).toMatch(/"otro_tema"[^\n]*de provincia aunque quiera comprar/)
    expect(p).toMatch(/Un número extranjero[^\n]*salvo que sea en provincia/)
    for (const d of ['Carabayllo', 'Puente Piedra', 'Ancón', 'Lurín', 'Pucusana', 'Cieneguilla']) expect(p).toContain(d)
    expect(p).toContain('Ninguno de ellos es provincia')
  })
})

describe('resumen del pedido (Facebook / Instagram)', () => {
  const db = fakeDb([
    { sender_type: 'customer', content_text: 'Hola, quiero una mesa de trabajo de 2 m, ¿precio? mi cel 974710551' },
    { sender_type: 'bot', content_text: 'Claro, ¿para qué negocio?' },
    { sender_type: 'customer', content_text: 'Restaurante en SJL' },
  ])

  it('limpiarResumen quita precios y teléfonos y recorta', () => {
    expect(limpiarResumen('Mesa de 2 m, cotizada en S/ 1,500 y $300; cel 974 710 551')).not.toMatch(/1,500|300|974/)
    expect(limpiarResumen('Pide lavadero, 800 soles')).not.toContain('800')
    expect(limpiarResumen('x'.repeat(400)).length).toBeLessThanOrEqual(RESUMEN_MAX)
    expect(limpiarResumen(null)).toBe('')
  })

  it('resumenDeRespaldo usa solo los mensajes del cliente, sin su número', () => {
    const r = resumenDeRespaldo([
      { de: 'Cliente', texto: 'Quiero una campana' },
      { de: 'Bot', texto: '¿Medidas?' },
      { de: 'Cliente', texto: 'mi número es 974710551' },
    ])
    expect(r).toContain('Quiero una campana')
    expect(r).not.toContain('Medidas')
    expect(r).not.toContain('974710551')
  })

  it('usa OpenAI y limpia la respuesta', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockResolvedValue({ data: { resumen: 'Mesa de trabajo de 2 m para restaurante en SJL, S/ 900' }, usage: null } as never)
    const r = await resumidorPedidoOpenAi(db)({ accountId: 'acc-1', conversationId: 'conv-1' })
    expect(r).toContain('Mesa de trabajo de 2 m')
    expect(r).not.toContain('900')
    expect(generateMock).toHaveBeenCalledTimes(1)
  })

  it('sin OpenAI (otro proveedor o falla): resumen de respaldo, nunca lanza', async () => {
    loadAiConfigMock.mockResolvedValue({ ...CONFIG, provider: 'anthropic' } as never)
    const r1 = await resumidorPedidoOpenAi(db)({ accountId: 'acc-1', conversationId: 'conv-1' })
    expect(r1).toContain('Restaurante en SJL')
    expect(generateMock).not.toHaveBeenCalled()

    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockRejectedValue(new Error('sin saldo'))
    const r2 = await resumidorPedidoOpenAi(db)({ accountId: 'acc-1', conversationId: 'conv-1' })
    expect(r2).toContain('mesa de trabajo')
    expect(r2).not.toContain('974710551')
  })
})

describe('verificadorPeruOpenAi', () => {
  const AVISO = { sender_type: 'bot', content_text: 'Nuestra planta está en Lima - Perú.\n¿Dónde se encuentra usted?' }
  // Caso real (30/12): número extranjero que nunca dijo dónde está.
  const SIN_CONFIRMAR = [
    { sender_type: 'customer', content_text: 'Quiero contactar con un Asesor especializado' },
    { sender_type: 'customer', content_text: 'dónde están ubicados' },
    { sender_type: 'bot', content_text: 'Visítanos en ATE - LIMA. Maps: https://maps.example/x?q=1' },
  ]
  const verificar = (rows: Parameters<typeof fakeDb>[0], data: unknown) => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockReset()
    generateMock.mockResolvedValue({ data, usage: null } as never)
    return verificadorPeruOpenAi(fakeDb(rows))({ accountId: 'a', conversationId: 'c' })
  }

  it('la dirección que envía el bot no llega a la IA', async () => {
    await verificar(SIN_CONFIRMAR, { resultado: 'no_claro', cita: '' })
    const enviado = generateMock.mock.calls[0][0].messages[0].content
    expect(enviado).toContain('dónde están ubicados')
    expect(enviado).not.toContain('LIMA')
  })

  it('"peru" citando al bot o sin cita queda no_claro', async () => {
    expect(await verificar(SIN_CONFIRMAR, { resultado: 'peru', cita: 'ATE - LIMA' })).toBe('no_claro')
    expect(await verificar(SIN_CONFIRMAR, { resultado: 'peru', cita: '' })).toBe('no_claro')
    expect(await verificar(SIN_CONFIRMAR, { resultado: 'peru' })).toBe('no_claro')
  })

  it('confirma con las palabras del cliente, también un "Sí" o el botón', async () => {
    const con = (texto: string) => [AVISO, { sender_type: 'customer', content_text: texto }]
    expect(await verificar(con('Sí, estoy en Perú'), { resultado: 'peru', cita: 'si, estoy en Peru' })).toBe('peru')
    expect(await verificar(con('Sí'), { resultado: 'peru', cita: 'Sí' })).toBe('peru')
    expect(await verificar(con('No, estoy en Chile'), { resultado: 'fuera_de_peru', cita: 'estoy en Chile' })).toBe(
      'fuera_de_peru',
    )
  })

  it('si OpenAI falla sigue siendo error', async () => {
    loadAiConfigMock.mockResolvedValue(CONFIG as never)
    generateMock.mockReset()
    generateMock.mockRejectedValue(new Error('sin saldo'))
    expect(await verificadorPeruOpenAi(fakeDb(SIN_CONFIRMAR))({ accountId: 'a', conversationId: 'c' })).toBe('error')
  })
})
