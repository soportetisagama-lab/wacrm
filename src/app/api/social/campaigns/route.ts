import { NextResponse } from 'next/server'

import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { MAX_CAMPAIGNS, listCampaigns, parseCampaign } from '@/lib/social/comment-campaigns'
import { commentReplyTextError } from '@/lib/social/comments'

// Comment campaigns (migration 106), admins only. The table has no write
// policies: the role is checked here and every query is scoped by account.

const TABLE = 'social_comment_campaigns'

export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const campaigns = await listCampaigns(supabaseAdmin(), accountId)
    return NextResponse.json({ ready: campaigns !== null, campaigns: campaigns ?? [] })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Body: the campaign, with `id` to change an existing one. */
export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const body = (await request.json().catch(() => null)) as { id?: unknown } | null
    const parsed = parseCampaign(body, commentReplyTextError)
    if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })

    const db = supabaseAdmin()
    const row = { ...parsed.value, updated_at: new Date().toISOString() }
    if (typeof body?.id === 'string') {
      const { data, error } = await db
        .from(TABLE)
        .update(row)
        .eq('id', body.id)
        .eq('account_id', accountId)
        .select('id')
      if (error) return saveFailed(error.message)
      if (!data?.length) return NextResponse.json({ error: 'Esa campaña ya no existe.' }, { status: 404 })
    } else {
      const current = await listCampaigns(db, accountId)
      if (current && current.length >= MAX_CAMPAIGNS) {
        return NextResponse.json(
          { error: `Puedes tener hasta ${MAX_CAMPAIGNS} campañas. Elimina una que ya no uses.` },
          { status: 400 },
        )
      }
      const { error } = await db.from(TABLE).insert({ ...row, account_id: accountId })
      if (error) return saveFailed(error.message)
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** ?id=… */
export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const id = new URL(request.url).searchParams.get('id')
    if (!id) return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 })
    const { error } = await supabaseAdmin().from(TABLE).delete().eq('id', id).eq('account_id', accountId)
    if (error) return saveFailed(error.message)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

function saveFailed(message: string) {
  console.error('[comment-campaigns] not saved:', message)
  return NextResponse.json({ error: 'No se pudo guardar el cambio.' }, { status: 500 })
}
