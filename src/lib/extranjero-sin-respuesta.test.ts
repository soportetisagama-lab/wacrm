import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ programar: vi.fn(), asesor: false }))
vi.mock('@/lib/flows/engine', () => ({
  isPeruNoticeNode: (n: { node_type?: string } | null) => n?.node_type === 'aviso',
}))
vi.mock('@/lib/conversations/perfil-sin-numero', () => ({ asesorReal: async () => h.asesor }))
vi.mock('@/lib/derivacion-auto', () => ({
  esNumeroExtranjero: (p: string) => !p.startsWith('51'),
  numeroSeDerivara: () => true,
  programarDerivacionExtranjeroFueraDePeru: h.programar,
}))

import { derivarExtranjeroSinRespuesta } from './extranjero-sin-respuesta'

const NOW = new Date('2026-12-30T18:00:00Z')
const hace = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString()

function fakeDb(over: Record<string, unknown> = {}): SupabaseClient {
  const filas: Record<string, unknown> = {
    flow_nodes: { node_type: 'aviso', config: {} },
    contacts: { phone: '59170000000' },
    conversations: { status: 'open', assigned_agent_id: null, derivado_auto_at: null, derivacion_pendiente_at: null },
    messages: { created_at: hace(121) },
    ...over,
  }
  return {
    from: (t: string) => {
      const q = { select: () => q, eq: () => q, order: () => q, limit: () => q, maybeSingle: async () => ({ data: filas[t], error: null }) }
      return q
    },
  } as unknown as SupabaseClient
}
const run = (min = 121) => ({
  flow_id: 'f', contact_id: 'k', conversation_id: 'c', current_node_key: 'n', last_advanced_at: hace(min),
})
const CONV = { status: 'open', assigned_agent_id: null, derivado_auto_at: null, derivacion_pendiente_at: null }

describe('derivarExtranjeroSinRespuesta', () => {
  beforeEach(() => {
    h.programar.mockClear()
    h.asesor = false
  })

  it('extranjero sin responder en 2 h → ATC', async () => {
    const db = fakeDb()
    expect(await derivarExtranjeroSinRespuesta(db, run(), NOW)).toBe(true)
    expect(h.programar).toHaveBeenCalledWith(db, 'c')
  })

  it.each([
    ['aún no pasan 2 h', {}, 119],
    ['escribió hace poco', { messages: { created_at: hace(30) } }, 300],
    ['número peruano', { contacts: { phone: '51926843129' } }, 300],
    ['otra pregunta del flujo', { flow_nodes: { node_type: 'send_list', config: {} } }, 300],
    ['ya derivado', { conversations: { ...CONV, derivado_auto_at: hace(5) } }, 300],
    ['ya en cola', { conversations: { ...CONV, derivacion_pendiente_at: hace(5) } }, 300],
    ['chat cerrado', { conversations: { ...CONV, status: 'closed' } }, 300],
  ])('%s → no se toca', async (_n, over, min) => {
    expect(await derivarExtranjeroSinRespuesta(fakeDb(over), run(min), NOW)).toBe(false)
    expect(h.programar).not.toHaveBeenCalled()
  })

  it('con asesor → no se toca', async () => {
    h.asesor = true
    expect(await derivarExtranjeroSinRespuesta(fakeDb(), run(), NOW)).toBe(false)
  })
})
