import { NextResponse } from 'next/server'

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { isMetaSocialChannel } from '@/lib/channels/types'
import { loadCommentContext } from '@/lib/social/comment-context'

/**
 * GET ?conversation_id=… — the comment(s) a Facebook / Instagram chat
 * came from, with their post. The conversation is read with the caller's
 * own session first, so its RLS decides who may see it.
 */
export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? ''
    if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
      return NextResponse.json({ error: 'Conversación inválida.' }, { status: 400 })
    }
    const { data } = await ctx.supabase
      .from('conversations')
      .select('id, channel, contact_id')
      .eq('id', conversationId)
      .eq('account_id', ctx.accountId)
      .maybeSingle()
    const conversation = data as { id: string; channel?: string; contact_id: string | null } | null
    if (!conversation) return NextResponse.json({ error: 'Conversación no encontrada.' }, { status: 404 })
    if (!isMetaSocialChannel(conversation.channel)) return NextResponse.json({ comments: [] })

    const comments = await loadCommentContext(supabaseAdmin(), {
      accountId: ctx.accountId,
      conversationId: conversation.id,
      contactId: conversation.contact_id,
    })
    return NextResponse.json({ comments })
  } catch (err) {
    return toErrorResponse(err)
  }
}
