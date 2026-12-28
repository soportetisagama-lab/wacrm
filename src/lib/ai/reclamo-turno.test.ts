import { beforeEach, describe, expect, it, vi } from 'vitest'

// El recorrido completo con la BD en memoria: OpenAI, el envío y el PHP
// están simulados.
const engineSendText = vi.fn()
const generateOpenAiStructured = vi.fn()
const alertarReclamoAtc = vi.fn()
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: (a: unknown) => engineSendText(a) }))
vi.mock('@/lib/ai/providers/openai', () => ({ generateOpenAiStructured: (a: unknown) => generateOpenAiStructured(a) }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: async () => undefined }))
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', apiKey: 'k', model: 'm', autoReplyEnabled: true }),
}))
// 'follower': otro turno (la IA de ventas) ya tiene la ventana de espera.
let ventana: 'done' | 'follower' = 'done'
vi.mock('@/lib/ai/debounce', () => ({
  runDebounced: async (_db: unknown, _id: string, fn: (t: { rerunSince: number | null }) => Promise<void>) => {
    if (ventana === 'done') await fn({ rerunSince: null })
    return ventana
  },
}))
vi.mock('@/lib/derivacion-auto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/derivacion-auto')>()),
  alertarReclamoAtc: (...a: unknown[]) => alertarReclamoAtc(...a),
}))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { notaAlertaXlr9 } from '@/lib/derivacion-auto'
import { NOTA_PIDE_LIBRO, NOTA_RECLAMO, RECLAMO_CIERRE, RECLAMO_SIN_DATO, atenderReclamoVigente, turnoDeReclamo } from './reclamo'

type Fila = Record<string, unknown>
const chat = { accountId: 'a', userId: 'u', conversationId: 'c', contactId: 'k' }
let tablas: Record<string, Fila[]>
let db: Parameters<typeof turnoDeReclamo>[0]
let n: number

const mensaje = (sender_type: string, content_text: string, extra: Fila = {}) =>
  tablas.messages.push({
    id: `m${n}`,
    conversation_id: 'c',
    sender_type,
    content_type: 'text',
    content_text,
    created_at: new Date(Date.now() + n++).toISOString(),
    ...extra,
  })
const escribe = async (texto: string) => {
  mensaje('customer', texto)
  return turnoDeReclamo(db, chat, { texto })
}
const conv = () => tablas.conversations[0]

beforeEach(() => {
  vi.clearAllMocks()
  n = 0
  ventana = 'done'
  tablas = {
    conversations: [{ id: 'c', account_id: 'a', contact_id: 'k', channel: 'instagram', status: 'open', unread_count: 1 }],
    contacts: [{ id: 'k', channel: 'instagram', contact_phone: null }],
    messages: [],
    flow_runs: [{ id: 'f', conversation_id: 'c', status: 'active' }],
  }
  const f = fakeDb(tablas as never) as unknown
  db = ((f as { db?: unknown }).db ?? f) as typeof db
  engineSendText.mockImplementation(async ({ text }: { text: string }) => mensaje('bot', text))
  generateOpenAiStructured.mockResolvedValue({
    data: { reclamo: true, detalle: false, nombre: false, resumen: 'Proyecto incompleto' },
    usage: null,
  })
})

describe('turnoDeReclamo', () => {
  it('atiende el chat de un reclamo real sin soltarlo al menú y avisa a la ATC al llegar el celular', async () => {
    expect(await escribe('Quiero hacer un reclamo necesito el numero de tienda')).toBe(true)
    expect(engineSendText.mock.calls[0][0].text).toMatch(/^Lamentamos lo ocurrido\./)
    expect(tablas.flow_runs[0].status).toBe('handed_off')
    expect(alertarReclamoAtc).not.toHaveBeenCalled()

    tablas.contacts[0].contact_phone = '51900000001'
    expect(await escribe('900000001')).toBe(true)
    expect(engineSendText.mock.calls[1][0].text).toBe(RECLAMO_CIERRE)
    expect(alertarReclamoAtc).toHaveBeenCalledWith(db, 'c', 'Proyecto incompleto')

    // Ya no contiene ninguna palabra de reclamo: igual sigue en esta ruta.
    expect(await escribe('Cliente Prueba')).toBe(true)
    expect(engineSendText).toHaveBeenCalledTimes(2)

    expect(await escribe('Quiero también el libro de reclamaciones')).toBe(true)
    expect(engineSendText.mock.calls[2][0].text).toBe(RECLAMO_SIN_DATO)
    expect(conv().status).toBe('pending')
    expect(conv().ai_handoff_summary).toContain(NOTA_RECLAMO)
    expect(conv().ai_handoff_summary).toContain(NOTA_PIDE_LIBRO)
  })

  it('una venta con palabras parecidas sigue el camino normal', async () => {
    generateOpenAiStructured.mockResolvedValue({
      data: { reclamo: false, detalle: false, nombre: false, resumen: '' },
      usage: null,
    })
    expect(await escribe('¿La campana tiene garantía? Quiero cotizar')).toBe(false)
    expect(await escribe('quiero cotizar una mesa')).toBe(false)
    expect(generateOpenAiStructured).toHaveBeenCalledTimes(1)
    expect(engineSendText).not.toHaveBeenCalled()
    expect(conv().derivacion_clasificacion).toBeUndefined()
  })

  it('si OpenAI no responde, solo entra el reclamo claro', async () => {
    generateOpenAiStructured.mockRejectedValue(new Error('sin saldo'))
    expect(await escribe('la mesa tiene una pata rota?')).toBe(false)
    expect(await escribe('quiero hacer un reclamo')).toBe(true)
    expect(engineSendText).toHaveBeenCalledTimes(1)
  })

  it('no se mete si una persona ya respondió', async () => {
    mensaje('agent', 'Hola, te ayudo', { sender_id: 'x' })
    expect(await escribe('quiero hacer un reclamo')).toBe(false)
    expect(engineSendText).not.toHaveBeenCalled()
  })

  it('si la IA de ventas ya tenía la espera, contesta la ruta de reclamos y no ella', async () => {
    mensaje('customer', 'tengo un problema')
    ventana = 'follower'
    expect(await escribe('no me entregaron mi pedido')).toBe(true)
    expect(engineSendText).not.toHaveBeenCalled()
    // Lo que hace runAutoReplyNow / collect_ai antes de responder.
    expect(await atenderReclamoVigente(db, chat)).toBe(true)
    expect(engineSendText).toHaveBeenCalledTimes(1)
    expect(engineSendText.mock.calls[0][0].text).toMatch(/^Lamentamos lo ocurrido\./)
  })

  it('sin reclamo, la IA de ventas sigue como siempre', async () => {
    mensaje('customer', 'quiero cotizar')
    expect(await atenderReclamoVigente(db, chat)).toBe(false)
    expect(engineSendText).not.toHaveBeenCalled()
  })

  it('un "gracias" después de avisar no repite la alerta', async () => {
    tablas.contacts[0].contact_phone = '51900000001'
    await escribe('quiero hacer un reclamo')
    conv().ai_handoff_summary = `${conv().ai_handoff_summary}\n${notaAlertaXlr9('reclamo')}`
    await escribe('Muchas gracias')
    expect(alertarReclamoAtc).toHaveBeenCalledTimes(1)
  })
})
