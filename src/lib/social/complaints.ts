// ============================================================
// Register of the complaints left in comments (migration 109, hub line
// only): who the person is, who is dealing with it and how it ended.
//
// Every comment the agent classed as 'reclamo', on any line and network,
// is copied here from the hub's reading — when "Redes" is opened and from
// the cron — so it outlives that list's limit. What a person writes is
// never overwritten, and nothing is sent to the customer.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import type { SocialChannel } from '@/lib/channels/types'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { getLineTransferConfig } from '@/lib/line-transfer'
import { hubAccountId, loadHub, type HubComment } from './hub'
import { hasSocialHub } from './hub-alert'

export const COMPLAINT_STATUSES = ['pending', 'in_progress', 'resolved'] as const
export type ComplaintStatus = (typeof COMPLAINT_STATUSES)[number]

export interface Complaint {
  id: string
  line: string
  channel: SocialChannel
  comment_id: string
  commenter_name: string | null
  comment_text: string | null
  commented_at: string
  status: ComplaintStatus
  customer_name: string | null
  customer_phone: string | null
  note: string | null
  handled_by_name: string | null
  handled_at: string | null
}

const TABLE = 'social_complaints'
const LIST_LIMIT = 300
export const COMPLAINT_MAX = { customer_name: 120, customer_phone: 30, note: 1000 } as const

const keyOf = (c: { line: string; channel: string; comment_id: string }) => `${c.line}:${c.channel}:${c.comment_id}`

/** Adds the complaints not registered yet. Never throws. */
export async function registerComplaints(
  db: SupabaseClient,
  accountId: string,
  items: HubComment[],
): Promise<void> {
  const complaints = items.filter((i) => i.category === 'reclamo')
  if (complaints.length === 0) return
  try {
    const { data, error } = await db
      .from(TABLE)
      .select('line, channel, comment_id')
      .eq('account_id', accountId)
      .in(
        'comment_id',
        complaints.map((c) => c.comment_id),
      )
    // Also the answer before migration 109.
    if (error) throw new Error(error.message)
    const known = new Set(((data ?? []) as { line: string; channel: string; comment_id: string }[]).map(keyOf))
    for (const c of complaints) {
      if (known.has(keyOf(c))) continue
      const { error: failure } = await db.from(TABLE).insert({
        account_id: accountId,
        line: c.line,
        channel: c.channel,
        comment_id: c.comment_id,
        commenter_name: c.commenter_name,
        comment_text: c.comment_text,
        commented_at: c.created_at,
        status: 'pending',
      })
      if (failure && !isUniqueViolation(failure)) throw new Error(failure.message)
    }
  } catch (err) {
    console.error('[complaints] not registered:', err instanceof Error ? err.message : err)
  }
}

/** Newest first. Null before migration 109. */
export async function listComplaints(db: SupabaseClient, accountId: string): Promise<Complaint[] | null> {
  const { data, error } = await db
    .from(TABLE)
    .select(
      'id, line, channel, comment_id, commenter_name, comment_text, commented_at, status, customer_name, customer_phone, note, handled_by_name, handled_at',
    )
    .eq('account_id', accountId)
    .order('commented_at', { ascending: false })
    .limit(LIST_LIMIT)
  return error ? null : ((data ?? []) as Complaint[])
}

export type ComplaintPatch = Partial<
  Pick<Complaint, 'status' | 'customer_name' | 'customer_phone' | 'note'>
>

/** Validates an untrusted body. Empty texts are stored as null. */
export function parseComplaintPatch(body: unknown): { id: string; patch: ComplaintPatch } | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (typeof b.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(b.id)) return { error: 'Solicitud inválida.' }
  const patch: ComplaintPatch = {}
  if (b.status !== undefined) {
    const status = COMPLAINT_STATUSES.find((s) => s === b.status)
    if (!status) return { error: 'Estado inválido.' }
    patch.status = status
  }
  for (const field of ['customer_name', 'customer_phone', 'note'] as const) {
    const value = b[field]
    if (value === undefined) continue
    if (typeof value !== 'string') return { error: 'Solicitud inválida.' }
    const text = value.trim()
    if (text.length > COMPLAINT_MAX[field]) return { error: `El texto puede tener hasta ${COMPLAINT_MAX[field]} caracteres.` }
    if (field === 'customer_phone' && text && !/^\+?[\d\s()-]{6,}$/.test(text)) {
      return { error: 'Revisa el número de celular.' }
    }
    patch[field] = text || null
  }
  return Object.keys(patch).length === 0 ? { error: 'Solicitud inválida.' } : { id: b.id, patch }
}

/** Null when it isn't one of this account's. */
export async function updateComplaint(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  id: string,
  patch: ComplaintPatch,
): Promise<Pick<Complaint, 'handled_by_name' | 'handled_at'> | null> {
  const { data: profile } = await db.from('profiles').select('full_name').eq('user_id', userId).maybeSingle()
  const handled = {
    handled_by_name: (profile as { full_name?: string | null } | null)?.full_name ?? null,
    handled_at: new Date().toISOString(),
  }
  const { data, error } = await db
    .from(TABLE)
    .update({ ...patch, ...handled, handled_by: userId })
    .eq('account_id', accountId)
    .eq('id', id)
    .select('id')
  if (error) throw new Error(error.message)
  return (data ?? []).length > 0 ? handled : null
}

const SYNC_EVERY_MS = 10 * 60_000
let lastSyncAt = 0

/** Rides on the flows cron, only on the hub line. Never throws. */
export async function runComplaintSyncIfDue(db: SupabaseClient, now: number = Date.now()): Promise<void> {
  // The hub knows the other lines and has no hub of its own.
  if (!getLineTransferConfig() || hasSocialHub() || now - lastSyncAt < SYNC_EVERY_MS) return
  lastSyncAt = now
  try {
    const accountId = hubAccountId()
    const { items } = await loadHub(db, accountId)
    await registerComplaints(db, accountId, items)
  } catch (err) {
    console.error('[complaints] sync failed:', err instanceof Error ? err.message : err)
  }
}
