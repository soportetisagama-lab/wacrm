import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { automationAnsweredLastMessage } from './automation-answered'

const ARGS = { accountId: 'acct-1', conversationId: 'conv-1', contactId: 'contact-1' }
const LAST = '2026-12-23T02:58:29.000Z'

interface Log {
  trigger_event: string
  created_at: string
  steps_executed: { step_type: string; status: string }[] | null
}

/** Applies the filters for real, so a wrong column or window fails here. */
function fakeDb(logs: Log[], opts: { last?: string | null; logsError?: boolean; throws?: boolean } = {}) {
  const last = opts.last === undefined ? LAST : opts.last
  return {
    from: (table: string) => {
      if (opts.throws) throw new Error('down')
      let rows: Log[] = logs
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        in: (_c: string, values: string[]) => {
          rows = rows.filter((r) => values.includes(r.trigger_event))
          return chain
        },
        gte: (_c: string, since: string) => {
          rows = rows.filter((r) => r.created_at >= since)
          return chain
        },
        limit: () =>
          Promise.resolve(
            table === 'messages'
              ? { data: last ? [{ created_at: last }] : [], error: null }
              : opts.logsError
                ? { data: null, error: { message: 'boom' } }
                : { data: rows, error: null },
          ),
      }
      return chain
    },
  } as unknown as SupabaseClient
}

const sent = (over: Partial<Log> = {}): Log => ({
  trigger_event: 'keyword_match',
  created_at: '2026-12-23T02:58:30.000Z',
  steps_executed: [{ step_type: 'send_message', status: 'success' }],
  ...over,
})

describe('automationAnsweredLastMessage', () => {
  it('is false when no automation ran, even if one is active (Retail, 2026-12-23)', async () => {
    expect(await automationAnsweredLastMessage(fakeDb([]), ARGS)).toBe(false)
  })

  it.each(['send_message', 'send_buttons', 'send_list', 'send_template'])(
    'is true when an automation sent a %s for the last message',
    async (step_type) => {
      const log = sent({ steps_executed: [{ step_type, status: 'success' }] })
      expect(await automationAnsweredLastMessage(fakeDb([log]), ARGS)).toBe(true)
    },
  )

  it('is false when the automation ran but sent nothing', async () => {
    const log = sent({ steps_executed: [{ step_type: 'add_tag', status: 'success' }] })
    expect(await automationAnsweredLastMessage(fakeDb([log, sent({ steps_executed: null })]), ARGS)).toBe(false)
  })

  it('is false when the send failed', async () => {
    const log = sent({ steps_executed: [{ step_type: 'send_message', status: 'failed' }] })
    expect(await automationAnsweredLastMessage(fakeDb([log]), ARGS)).toBe(false)
  })

  it('is false when it answered an earlier message, not the last one', async () => {
    const log = sent({ created_at: '2026-12-23T02:58:20.000Z' })
    expect(await automationAnsweredLastMessage(fakeDb([log]), ARGS)).toBe(false)
  })

  it('ignores triggers that are not per-message', async () => {
    const log = sent({ trigger_event: 'first_inbound_message' })
    expect(await automationAnsweredLastMessage(fakeDb([log]), ARGS)).toBe(false)
  })

  it('fails open: read error, no customer message or an exception', async () => {
    expect(await automationAnsweredLastMessage(fakeDb([sent()], { logsError: true }), ARGS)).toBe(false)
    expect(await automationAnsweredLastMessage(fakeDb([sent()], { last: null }), ARGS)).toBe(false)
    expect(await automationAnsweredLastMessage(fakeDb([sent()], { throws: true }), ARGS)).toBe(false)
  })
})
