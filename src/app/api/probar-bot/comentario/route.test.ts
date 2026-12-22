import { beforeEach, describe, expect, it, vi } from 'vitest'

const classifyComment = vi.hoisted(() => vi.fn())
const requireRole = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: () => new Response(null, { status: 403 }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => state.db }))
vi.mock('@/lib/social/comment-classify', async (original) => ({
  ...(await original<typeof import('@/lib/social/comment-classify')>()),
  classifyComment,
}))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { POST } from './route'

let tables: Record<string, Record<string, unknown>[]>
const ask = async (text: unknown) => {
  const res = await POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ text }) }))
  return { status: res.status, body: res.status === 403 ? null : await res.json() }
}

beforeEach(() => {
  requireRole.mockResolvedValue({ accountId: 'a-1', userId: 'u-1' })
  const fake = fakeDb({
    social_channel_configs: [{ account_id: 'a-1', channel: 'messenger', comment_replies_enabled: true }],
  })
  state.db = fake.db
  tables = fake.tables
})

describe('probar comentario', () => {
  it('muestra la respuesta pública y el mensaje de una consulta', async () => {
    classifyComment.mockResolvedValue({ category: 'consulta', sure: true })
    const { body } = await ask('¿Tienen planchas?')
    expect(body).toMatchObject({ categoria: 'consulta', oculto: false, aviso: null })
    expect(body.respuesta_publica).toBeTruthy()
    expect(body.mensaje_interno).toBeTruthy()
  })

  it('muestra los textos de la campaña que corresponde', async () => {
    tables.social_comment_campaigns = [
      { account_id: 'a-1', keywords: ['navidad'], public_text: 'pub', private_text: 'priv', enabled: true },
    ]
    classifyComment.mockResolvedValue({ category: 'consulta', sure: true })
    expect((await ask('navidad')).body).toMatchObject({ respuesta_publica: 'pub', mensaje_interno: 'priv' })
  })

  it('un reclamo se oculta y avisa, sin escribirle', async () => {
    classifyComment.mockResolvedValue({ category: 'reclamo', sure: true })
    expect((await ask('Estafa, no me entregaron')).body).toMatchObject({
      palabra: 'estafa',
      oculto: true,
      respuesta_publica: null,
      mensaje_interno: null,
      aviso: 'reclamo',
    })
  })

  it('no guarda nada: ni comentario ni aviso', async () => {
    classifyComment.mockResolvedValue({ category: 'reclamo', sure: true })
    await ask('Estafa')
    for (const t of ['social_comment_moderation', 'social_comment_replies', 'notifications', 'messages']) {
      expect(tables[t] ?? []).toHaveLength(0)
    }
  })

  it('rechaza un texto vacío y a quien no es administrador', async () => {
    expect((await ask('  ')).status).toBe(400)
    requireRole.mockRejectedValue(new Error('forbidden'))
    expect((await ask('hola')).status).toBe(403)
  })
})
