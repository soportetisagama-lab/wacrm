import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendText } from '@/lib/flows/meta-send'
import { NOT_LEAD_REPLIED_SUMMARY } from '@/lib/ai/defaults'
import { asesorReal } from './perfil-sin-numero'
import { findeEnCurso } from '@/lib/finde-llamada/bot'
import { conversacionSinTextoReal } from './sin-texto-real'
import {
  answersPendingQuestion,
  isAcknowledgement,
  TRANSFER_FAREWELL_TEXT,
} from '@/lib/line-transfer-outbound'

/**
 * Every chat, not just transferred ones (line-transfer-outbound.ts): a
 * customer who only thanks / acknowledges / says goodbye ("ok gracias",
 * "👍", a sticker) must not get the welcome menu again. The bot answers
 * the same fixed farewell, at most MAX_FAREWELLS times within
 * FAREWELL_WINDOW_HOURS, then stays quiet.
 *
 * Only while the bot owns the chat: an assigned conversation is the
 * human's to answer, and a flow run waiting for input handles its own
 * replies. Best-effort — any failure returns null (normal path).
 */
const MAX_FAREWELLS = 2
const FAREWELL_WINDOW_HOURS = 24

export async function routeAcknowledgement(args: {
  db: SupabaseClient
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  text: string
  isSticker: boolean
}): Promise<'acknowledged' | null> {
  try {
    if (!isAcknowledgement(args.text, args.isSticker)) return null
    // Flujo de fin de semana a medias (lib/finde-llamada): un "ok" o
    // "gracias" lo responde el flujo (repregunta lo pendiente), no la
    // despedida; un sticker no corta el flujo ni recibe respuesta.
    if (await findeEnCurso(args.db, args.accountId, args.contactId)) {
      return args.isSticker ? 'acknowledged' : null
    }
    // "si" / "ok" in answer to a question we just asked is an answer, not a goodbye.
    if (!args.isSticker && (await answersPendingQuestion(args.db, args.conversationId, args.text))) {
      return null
    }
    // Still hasn't said what they need (an ad click opened with a sticker,
    // an emoji, an "ok"): not a goodbye. The welcome flow / the assistant
    // ask what they need instead (lib/conversations/sin-texto-real.ts).
    if (await conversacionSinTextoReal(args.db, args.conversationId)) return null

    const { data: conv } = await args.db
      .from('conversations')
      .select('assigned_agent_id, ai_handoff_summary')
      .eq('id', args.conversationId)
      .maybeSingle()
    // The "@" profile (no-phone chats) never writes: it doesn't count.
    if (await asesorReal(args.db, conv?.assigned_agent_id as string | null | undefined)) return null

    const { data: activeRuns } = await args.db
      .from('flow_runs')
      .select('id')
      .eq('contact_id', args.contactId)
      .eq('status', 'active')
      .limit(1)
    if (activeRuns && activeRuns.length > 0) return null

    // Not a customer and already answered: a closing "ok" gets nothing.
    if (conv?.ai_handoff_summary === NOT_LEAD_REPLIED_SUMMARY) return 'acknowledged'

    const since = new Date(Date.now() - FAREWELL_WINDOW_HOURS * 3600_000).toISOString()
    const { count } = await args.db
      .from('messages')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', args.conversationId)
      .eq('content_text', TRANSFER_FAREWELL_TEXT)
      .gte('created_at', since)
    if ((count ?? 0) < MAX_FAREWELLS) {
      await engineSendText({
        accountId: args.accountId,
        userId: args.userId,
        conversationId: args.conversationId,
        contactId: args.contactId,
        text: TRANSFER_FAREWELL_TEXT,
      })
    }
    return 'acknowledged'
  } catch (err) {
    console.error('[acknowledgement] routing failed:', err instanceof Error ? err.message : err)
    return null
  }
}
