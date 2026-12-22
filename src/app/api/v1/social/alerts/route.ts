// ============================================================
// POST /api/v1/social/alerts — a line without its own Community Manager
// hands its comment alert to this one (see lib/social/hub-alert.ts).
//
//   { line, title, body } → { data: { notified } }
//
// Auth: API key with `messages:send`, as /api/v1/social/comments.
// ============================================================

import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond'
import { requireApiKey } from '@/lib/auth/api-context'
import { shortLineLabel } from '@/lib/social/hub'
import { communityManagerIds, notifyCommentAlert } from '@/lib/social/moderation'

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send')
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const line = shortLineLabel(text(body?.line, 60))
    const title = text(body?.title, 120)
    if (!line || !title) return fail('bad_request', "'line' and 'title' are required", 400)
    const userIds = await communityManagerIds(ctx.supabase, ctx.accountId)
    if (userIds.length === 0) return fail('not_found', 'No Community Manager on this line', 404)
    await notifyCommentAlert(ctx.supabase, ctx.accountId, userIds, {
      title: `${line}: ${title}`,
      body: text(body?.body, 500),
    })
    return ok({ notified: userIds.length })
  } catch (err) {
    return toApiErrorResponse(err)
  }
}
