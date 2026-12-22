import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ ctx: { role: 'owner', accountId: 'main', userId: 'u1' }, loadHub: vi.fn(), runHubAction: vi.fn() }))
vi.mock('@/lib/auth/account', async () => {
  class ForbiddenError extends Error {}
  return {
    ForbiddenError,
    getCurrentAccount: async () => h.ctx,
    toErrorResponse: (err: unknown) => new Response('{}', { status: err instanceof ForbiddenError ? 403 : 500 }),
  }
})
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/social/hub', async (original) => ({
  ...(await original<typeof import('@/lib/social/hub')>()),
  loadHub: h.loadHub,
  runHubAction: h.runHubAction,
}))

import { GET, POST } from './route'

const post = () =>
  POST(
    new Request('https://x.test', {
      method: 'POST',
      body: JSON.stringify({ line: 'castor', action: 'reply', channel: 'messenger', comment_id: 'c1', text: 'Hola' }),
    }),
  )

beforeEach(() => {
  vi.stubEnv('SOCIAL_HUB_ACCOUNT_ID', 'main')
  h.loadHub.mockReset().mockResolvedValue({ lines: [], items: [] })
  h.runHubAction.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => vi.unstubAllEnvs())

describe('/api/social/hub', () => {
  it.each(['owner', 'admin', 'community_manager'])('open to %s of the main account', async (role) => {
    h.ctx = { role, accountId: 'main', userId: 'u1' }
    expect((await GET()).status).toBe(200)
    expect((await post()).status).toBe(200)
  })

  it('refuses other roles, the owner of another account, also without the variable', async () => {
    h.ctx = { role: 'agent', accountId: 'main', userId: 'u1' }
    expect([(await GET()).status, (await post()).status]).toEqual([403, 403])
    h.ctx = { role: 'owner', accountId: 'personal', userId: 'u2' }
    expect([(await GET()).status, (await post()).status]).toEqual([403, 403])
    vi.stubEnv('SOCIAL_HUB_ACCOUNT_ID', '')
    h.ctx = { role: 'owner', accountId: 'main', userId: 'u1' }
    expect([(await GET()).status, (await post()).status]).toEqual([403, 403])
    expect(h.loadHub).not.toHaveBeenCalled()
    expect(h.runHubAction).not.toHaveBeenCalled()
  })
})
