import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireRole = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/auth/account', () => ({
  requireRole,
  toErrorResponse: () => new Response('{}', { status: 403 }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => state.db }))

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { DELETE, GET, POST } from './route'

const TABLE = 'social_comment_campaigns'
const body = { name: 'Navidad', keywords: ['navidad'], public_text: 'Hola', private_text: 'Hola', enabled: true }
const post = (b: unknown) => POST(new Request('http://x', { method: 'POST', body: JSON.stringify(b) }))
const del = (id: string) => DELETE(new Request(`http://x?id=${id}`, { method: 'DELETE' }))

let tables: Record<string, Record<string, unknown>[]>
beforeEach(() => {
  requireRole.mockReset().mockResolvedValue({ accountId: 'a-1' })
  const fake = fakeDb({ [TABLE]: [{ id: 'other', account_id: 'a-2', name: 'Ajena' }] })
  state.db = fake.db
  tables = fake.tables
})

describe('/api/social/campaigns', () => {
  it('creates, lists, changes and deletes', async () => {
    expect((await post(body)).status).toBe(200)
    const { campaigns } = await (await GET()).json()
    expect(campaigns).toHaveLength(1)
    expect((await post({ ...body, id: campaigns[0].id, enabled: false })).status).toBe(200)
    expect(tables[TABLE].find((r) => r.account_id === 'a-1')).toMatchObject({ enabled: false })
    expect((await del(campaigns[0].id)).status).toBe(200)
    expect(tables[TABLE].map((r) => r.id)).toEqual(['other'])
  })

  it("never touches another account's campaign", async () => {
    expect((await post({ ...body, id: 'other', account_id: 'a-2' })).status).toBe(404)
    await del('other')
    expect(tables[TABLE]).toEqual([expect.objectContaining({ id: 'other', name: 'Ajena', account_id: 'a-2' })])
  })

  it('refuses invalid data and anyone who is not an admin', async () => {
    expect((await post({ ...body, private_text: 'S/ 100' })).status).toBe(400)
    requireRole.mockRejectedValue(new Error('no'))
    expect([(await GET()).status, (await post(body)).status, (await del('other')).status]).toEqual([403, 403, 403])
    expect(requireRole).toHaveBeenCalledWith('admin')
  })
})
