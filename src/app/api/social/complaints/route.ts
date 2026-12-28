import { NextResponse } from 'next/server'

import { ForbiddenError, getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { canModerateComments } from '@/lib/auth/roles'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { listComplaints, parseComplaintPatch, updateComplaint } from '@/lib/social/complaints'
import { isHubAccount } from '@/lib/social/hub'

// Register of complaints left in comments (migration 109), for "Redes".

async function requireModerator() {
  const ctx = await getCurrentAccount()
  if (!canModerateComments(ctx.role) || !isHubAccount(ctx.accountId)) throw new ForbiddenError('No tienes acceso a los reclamos.')
  return ctx
}

export async function GET() {
  try {
    const ctx = await requireModerator()
    const items = await listComplaints(supabaseAdmin(), ctx.accountId)
    return NextResponse.json({ ready: items !== null, items: items ?? [] })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Body: { id, status?, customer_name?, customer_phone?, note? }. */
export async function PATCH(request: Request) {
  try {
    const ctx = await requireModerator()
    const input = parseComplaintPatch(await request.json().catch(() => null))
    if ('error' in input) return NextResponse.json({ error: input.error }, { status: 400 })
    const handled = await updateComplaint(supabaseAdmin(), ctx.accountId, ctx.userId, input.id, input.patch)
    if (!handled) return NextResponse.json({ error: 'Reclamo no encontrado.' }, { status: 404 })
    return NextResponse.json({ ok: true, ...input.patch, ...handled })
  } catch (err) {
    return toErrorResponse(err)
  }
}
