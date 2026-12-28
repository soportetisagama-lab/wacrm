import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Reclamos con la ventana de espera REAL (./debounce) y el despacho real de
// la IA de ventas: solo se simulan OpenAI, el envío, el PHP y el reloj.
const enviados: string[] = []
const alertas: unknown[][] = []
const h = vi.hoisted(() => ({ db: null as unknown, demoraAnalisis: 0, demoraVenta: 0, enVenta: null as null | (() => void) }))
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms))

vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: async ({ text }: { text: string }) => {
    enviados.push(text)
    mensaje('bot', text)
  },
  engineSendMedia: async () => undefined,
}))
vi.mock('@/lib/ai/providers/openai', () => ({
  generateOpenAiStructured: async () => {
    await espera(h.demoraAnalisis)
    return { data: { reclamo: true, detalle: true, nombre: true, resumen: 'No le entregaron' }, usage: null }
  },
}))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: async () => undefined }))
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => ({
    provider: 'openai', apiKey: 'k', model: 'm', autoReplyEnabled: true, autoReplyMaxPerConversation: 99,
  }),
}))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/navidad/envio', () => ({
  navidadAtiende: async () => true,
  // Primer paso del turno de ventas: hace de "la IA contestó como venta".
  responderNavidad: async () => {
    h.enVenta?.()
    await espera(h.demoraVenta)
    enviados.push('VENTA')
    mensaje('bot', 'VENTA')
    return true
  },
}))
vi.mock('@/lib/derivacion-auto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/derivacion-auto')>()),
  alertarReclamoAtc: async (...a: unknown[]) => void alertas.push(a),
}))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { dispatchInboundToAiReply } from './auto-reply'
import { DEBOUNCE_WINDOW_SECONDS } from './debounce'
import { RECLAMO_CIERRE, turnoDeReclamo } from './reclamo'

type Fila = Record<string, unknown>
const chat = { accountId: 'a', userId: 'u', conversationId: 'c', contactId: 'k' }
let tablas: Record<string, Fila[]>
let n = 0
function mensaje(sender_type: string, content_text: string) {
  // Meta manda la hora en segundos enteros.
  const t = sender_type === 'customer' ? Math.floor(Date.now() / 1000) * 1000 : Date.now()
  tablas.messages.push({
    id: `m${n++}`, conversation_id: 'c', sender_type, content_type: 'text', content_text,
    created_at: new Date(t).toISOString(),
  })
}
/** Lo que hace el webhook con cada mensaje. */
async function llega(texto: string) {
  mensaje('customer', texto)
  if (await turnoDeReclamo(h.db as never, chat, { texto })) return
  await dispatchInboundToAiReply({
    accountId: 'a', conversationId: 'c', contactId: 'k', configOwnerUserId: 'u', isTextMessage: true,
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T15:00:00.400Z') })
  enviados.length = 0
  alertas.length = 0
  n = 0
  Object.assign(h, { demoraAnalisis: 0, demoraVenta: 0, enVenta: null })
  tablas = {
    conversations: [{ id: 'c', account_id: 'a', contact_id: 'k', channel: 'instagram', status: 'open', unread_count: 1 }],
    contacts: [{ id: 'k', channel: 'instagram', contact_phone: null }],
    messages: [],
    flow_runs: [],
  }
  const { db } = fakeDb(tablas as never)
  // claim_ai_debounce_window (migración 058).
  ;(db as unknown as { rpc: unknown }).rpc = async () => {
    const c = tablas.conversations[0]
    const previa = c.ai_debounce_until ? Date.parse(String(c.ai_debounce_until)) : 0
    const viva = previa > Date.now()
    const hasta = new Date((viva ? previa : Date.now()) + DEBOUNCE_WINDOW_SECONDS * 1000).toISOString()
    c.ai_debounce_until = hasta
    return { data: [{ is_owner: !viva, wait_until: hasta }], error: null }
  }
  h.db = db
})
afterEach(() => vi.useRealTimers())

describe('reclamo con la ventana de espera real', () => {
  it('un chat de venta lo contesta la IA de ventas', async () => {
    const p = llega('Hola')
    await vi.advanceTimersByTimeAsync(60_000)
    await p
    expect(enviados).toEqual(['VENTA'])
  })

  it('reclamo confirmado mientras la IA de ventas ya contestaba: igual sale la disculpa, una vez', async () => {
    h.demoraAnalisis = 3_000
    h.demoraVenta = 4_000
    const a = llega('Hola')
    await vi.advanceTimersByTimeAsync(4_000)
    const b = llega('no me entregaron mi pedido')
    await vi.advanceTimersByTimeAsync(90_000)
    await Promise.all([a, b])
    expect(enviados[0]).toBe('VENTA')
    expect(enviados.slice(1)).toHaveLength(1)
    expect(enviados[1]).toMatch(/^Lamentamos lo ocurrido\./)
    expect(tablas.conversations[0].ai_handoff_summary).toContain('RECLAMO')
  })

  it('reclamo confirmado después de que la IA de ventas respondió', async () => {
    h.demoraAnalisis = 5_000
    const a = llega('Hola')
    await vi.advanceTimersByTimeAsync(4_000)
    const b = llega('no me entregaron mi pedido')
    await vi.advanceTimersByTimeAsync(90_000)
    await Promise.all([a, b])
    expect(enviados).toHaveLength(2)
    expect(enviados[1]).toMatch(/^Lamentamos lo ocurrido\./)
  })

  it('reclamo dentro de la espera: la IA de ventas no contesta', async () => {
    const a = llega('Hola')
    await vi.advanceTimersByTimeAsync(2_000)
    const b = llega('no me entregaron mi pedido')
    await vi.advanceTimersByTimeAsync(90_000)
    await Promise.all([a, b])
    expect(enviados).toHaveLength(1)
    expect(enviados[0]).toMatch(/^Lamentamos lo ocurrido\./)
  })

  it('el celular que llega mientras se prepara la disculpa cierra el caso y avisa a la ATC', async () => {
    h.demoraAnalisis = 2_000
    const a = llega('quiero hacer un reclamo')
    // 2 s de análisis + 6 s de espera: a los 9 s se prepara la disculpa.
    await vi.advanceTimersByTimeAsync(9_000)
    expect(enviados).toHaveLength(0)
    const b = llega('900000001')
    await vi.advanceTimersByTimeAsync(500)
    tablas.contacts[0].contact_phone = '51900000001'
    await vi.advanceTimersByTimeAsync(90_000)
    await Promise.all([a, b])
    expect(enviados.at(-1)).toBe(RECLAMO_CIERRE)
    expect(alertas.length).toBeGreaterThan(0)
  })
})
