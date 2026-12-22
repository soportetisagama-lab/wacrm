import { NextResponse } from 'next/server'

import { ForbiddenError, getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { canModerateComments } from '@/lib/auth/roles'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { parseCommentAction, runCommentAction } from '@/lib/social/comment-inbox'

/** Body: { action: 'hide'|'show'|'reply', channel, comment_id, text? }. */
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    if (!canModerateComments(ctx.role)) throw new ForbiddenError('No tienes acceso a los comentarios.')
    const input = parseCommentAction(await request.json().catch(() => null))
    if ('error' in input) return NextResponse.json({ error: input.error }, { status: 400 })
    const result = await runCommentAction(supabaseAdmin(), ctx.accountId, ctx.userId, input)
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
