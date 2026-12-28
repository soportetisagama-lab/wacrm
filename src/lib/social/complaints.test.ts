import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fakeDb } from '@/lib/ai/learning/fake-db.testutil'
import { listComplaints, parseComplaintPatch, registerComplaints, updateComplaint } from './complaints'
import type { HubComment } from './hub'

const ID = '00000000-0000-4000-8000-000000000001'
const item = (over: object = {}) =>
  ({
    line: 'retail',
    channel: 'messenger',
    comment_id: 'c1',
    commenter_name: 'Cliente Prueba',
    comment_text: 'Nunca llegó mi pedido',
    category: 'reclamo',
    created_at: '2026-12-28T15:00:00Z',
    ...over,
  }) as HubComment
const setup = (rows: object[] = []) =>
  fakeDb({
    social_complaints: rows,
    profiles: [{ user_id: 'cm-1', full_name: 'Community Prueba' }],
  } as never)

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}))
afterEach(() => vi.restoreAllMocks())

describe('registerComplaints', () => {
  it('registers only complaints, of any line and network, once each', async () => {
    const h = setup()
    const items = [
      item(),
      item({ line: 'inox', channel: 'tiktok', comment_id: 'c2' }),
      item({ comment_id: 'c3', category: 'critica' }),
    ]
    await registerComplaints(h.db, 'acct-1', items)
    await registerComplaints(h.db, 'acct-1', items)
    expect(h.tables.social_complaints.map((r) => [r.line, r.channel, r.comment_id, r.status])).toEqual([
      ['retail', 'messenger', 'c1', 'pending'],
      ['inox', 'tiktok', 'c2', 'pending'],
    ])
  })
  it('never overwrites what a person wrote', async () => {
    const h = setup([
      { ...item(), id: ID, account_id: 'acct-1', status: 'resolved', note: 'Se envió otra mesa', commented_at: 'x' },
    ])
    await registerComplaints(h.db, 'acct-1', [item()])
    expect(h.tables.social_complaints).toHaveLength(1)
    expect(h.tables.social_complaints[0]).toMatchObject({ status: 'resolved', note: 'Se envió otra mesa' })
  })
})

describe('parseComplaintPatch', () => {
  it('accepts the editable fields and trims them', () => {
    expect(
      parseComplaintPatch({ id: ID, status: 'in_progress', customer_name: ' Ana ', customer_phone: '900 000 001', note: '', line: 'x' }),
    ).toEqual({
      id: ID,
      patch: { status: 'in_progress', customer_name: 'Ana', customer_phone: '900 000 001', note: null },
    })
  })
  it('rejects anything else', () => {
    for (const body of [null, {}, { id: ID }, { id: 'x', note: 'a' }, { id: ID, status: 'closed' }, { id: ID, note: 5 }, { id: ID, customer_phone: 'no tiene' }, { id: ID, note: 'a'.repeat(1001) }]) {
      expect(parseComplaintPatch(body)).toHaveProperty('error')
    }
  })
})

describe('updateComplaint', () => {
  it('saves the follow-up and who did it, only on its own account', async () => {
    const h = setup([{ ...item(), id: ID, account_id: 'acct-1', status: 'pending', commented_at: '2026-12-28T15:00:00Z' }])
    expect(await updateComplaint(h.db, 'other', 'cm-1', ID, { status: 'resolved' })).toBeNull()
    expect(await updateComplaint(h.db, 'acct-1', 'cm-1', ID, { status: 'resolved', note: 'Listo' })).toMatchObject({
      handled_by_name: 'Community Prueba',
    })
    expect(await listComplaints(h.db, 'acct-1')).toMatchObject([{ status: 'resolved', note: 'Listo', handled_by: 'cm-1' }])
  })
})
