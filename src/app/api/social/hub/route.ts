import { NextResponse } from 'next/server'

import { ForbiddenError, getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { canModerateComments } from '@/lib/auth/roles'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { parseCommentAction } from '@/lib/social/comment-inbox'
import { registerComplaints } from '@/lib/social/complaints'
import { isHubAccount, loadHub, runHubAction } from '@/lib/social/hub'

async function requireModerator() {
  const ctx = await getCurrentAccount()
  if (!canModerateComments(ctx.role) || !isHubAccount(ctx.accountId)) throw new ForbiddenError('No tienes acceso a los comentarios.')
  return ctx
}

/** Comments of every line, newest first. */
export async function GET() {
  try {
    const ctx = await requireModerator()
    const db = supabaseAdmin()
    const hub = await loadHub(db, ctx.accountId)
    await registerComplaints(db, ctx.accountId, hub.items)
    return NextResponse.json(hub)
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Body: { line, action: 'hide'|'show'|'reply', channel, comment_id, text? }. */
export async function POST(request: Request) {
  try {
    const ctx = await requireModerator()
    const body = (await request.json().catch(() => null)) as { line?: unknown } | null
    const input = parseCommentAction(body)
    if ('error' in input) return NextResponse.json({ error: input.error }, { status: 400 })
    const line = typeof body?.line === 'string' ? body.line : ''
    const result = await runHubAction(supabaseAdmin(), ctx.accountId, ctx.userId, line, input)
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
