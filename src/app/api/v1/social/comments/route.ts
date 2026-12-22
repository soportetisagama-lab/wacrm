// ============================================================
// /api/v1/social/comments — this line's reviewed Facebook / Instagram
// comments, for the hub that shows every line in one place.
//
//   GET   → { data: { mode, connected, items } }
//   POST  { action: "hide"|"show"|"reply", channel, comment_id, text? }
//
// Auth: API key with `messages:send` — the scope the keys lines hold for
// each other already have, and the one that lets a caller speak for the
// line.
// ============================================================

import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond'
import { requireApiKey } from '@/lib/auth/api-context'
import { loadCommentInbox, parseCommentAction, runCommentAction } from '@/lib/social/comment-inbox'

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send')
    const inbox = await loadCommentInbox(ctx.supabase, ctx.accountId)
    if (!inbox) return fail('internal', 'Falta aplicar la migración 105 en esta línea.', 503)
    return ok(inbox)
  } catch (err) {
    return toApiErrorResponse(err)
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send')
    const input = parseCommentAction(await request.json().catch(() => null))
    if ('error' in input) return fail('bad_request', input.error, 400)
    const result = await runCommentAction(ctx.supabase, ctx.accountId, null, input)
    if (!result.ok) return fail(result.status === 404 ? 'not_found' : 'bad_request', result.error, result.status)
    return ok({ done: true })
  } catch (err) {
    return toApiErrorResponse(err)
  }
}
