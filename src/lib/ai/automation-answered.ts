import type { SupabaseClient } from '@supabase/supabase-js'

/** Message-level triggers: the ones that can answer an inbound message. */
const MESSAGE_TRIGGERS = ['new_message_received', 'keyword_match', 'interactive_reply']

/** Steps that write to the customer. */
const SEND_STEPS = new Set(['send_message', 'send_buttons', 'send_list', 'send_template'])

/**
 * True when an automation already wrote to the customer because of their
 * latest message, so the assistant must not answer it a second time.
 *
 * Having an active automation is NOT enough: one that never matched (e.g.
 * a forgotten "button / list reply") used to silence the assistant for
 * the whole line. The webhooks await the automations before calling the
 * assistant, so their log (`steps_executed`) is already written here.
 *
 * Fails open (false): on a read error, answering beats leaving the
 * customer in silence.
 */
export async function automationAnsweredLastMessage(
  db: SupabaseClient,
  args: { accountId: string; conversationId: string; contactId: string },
): Promise<boolean> {
  try {
    const { data: last, error: lastErr } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', args.conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
    const since = (last as { created_at: string }[] | null)?.[0]?.created_at
    if (lastErr || !since) return false

    const { data: logs, error } = await db
      .from('automation_logs')
      .select('steps_executed')
      .eq('account_id', args.accountId)
      .eq('contact_id', args.contactId)
      .in('trigger_event', MESSAGE_TRIGGERS)
      .gte('created_at', since)
      .limit(20)
    if (error || !logs) return false

    return (logs as { steps_executed: { step_type?: string; status?: string }[] | null }[]).some((log) =>
      (log.steps_executed ?? []).some((s) => s.status === 'success' && SEND_STEPS.has(s.step_type ?? '')),
    )
  } catch {
    return false
  }
}
