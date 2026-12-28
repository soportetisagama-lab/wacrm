// ============================================================
// "Redes": the reviewed comments of every line in one place. Only on the
// hub line (Inox). The other lines are read and acted on through their
// own API (/api/v1/social/comments), with the address and key each one
// already has in LINE_TRANSFER_CONFIG.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { getLineTransferConfig, type LineTransferTarget } from '@/lib/line-transfer'
import {
  loadCommentInbox,
  runCommentAction,
  type ActionResult,
  type CommentAction,
  type CommentInbox,
  type ReviewedComment,
} from './comment-inbox'
import { SOCIAL_HUB_LINE } from './hub-alert'

/** "LINEA INOX" in production: this module only runs on that line. */
const INOX_ACCOUNT_ID = '4beea043-4589-4017-b9bb-b22a5075bd2d'

const READ_TIMEOUT_MS = 12_000
/** Longer than the 20 s the line itself gives Meta. */
const ACTION_TIMEOUT_MS = 25_000

export interface HubLine {
  id: string
  label: string
  /** ok: read. error: the line didn't answer or isn't ready. */
  status: 'ok' | 'error'
  connected: boolean
  mode: CommentInbox['mode']
}

export type HubComment = ReviewedComment & { line: string }

/** "Sagama Castor Ideas" → "Castor Ideas". */
export function shortLineLabel(label: string): string {
  return label.replace(/^sagama\s+/i, '').trim() || label
}

async function callLine(
  target: LineTransferTarget,
  init?: { body: unknown },
): Promise<{ status: number; data: unknown; error: string | null }> {
  const res = await fetch(`${target.url.replace(/\/$/, '')}/api/v1/social/comments`, {
    method: init ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' },
    ...(init ? { body: JSON.stringify(init.body) } : {}),
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(init ? ACTION_TIMEOUT_MS : READ_TIMEOUT_MS),
  })
  const json = (await res.json().catch(() => null)) as {
    data?: unknown
    error?: { message?: string }
  } | null
  return {
    status: res.status,
    data: res.ok ? (json?.data ?? null) : null,
    error: res.ok ? null : (json?.error?.message ?? `HTTP ${res.status}`),
  }
}

async function readLine(target: LineTransferTarget): Promise<CommentInbox | null> {
  try {
    const { data, error } = await callLine(target)
    const inbox = data as CommentInbox | null
    if (inbox && Array.isArray(inbox.items)) return inbox
    console.error(`[redes] ${target.id} not read: ${error ?? 'unexpected answer'}`)
  } catch (err) {
    console.error(`[redes] ${target.id} not read:`, err instanceof Error ? err.message : err)
  }
  return null
}

/**
 * Only the line's own account opens the hub. Someone removed from the team
 * keeps their login as the owner of a personal account, and this server
 * holds the keys of every line. SOCIAL_HUB_ACCOUNT_ID is only needed if the
 * account ever changes.
 */
export function isHubAccount(accountId: string): boolean {
  return accountId === hubAccountId()
}

export function hubAccountId(): string {
  return process.env.SOCIAL_HUB_ACCOUNT_ID?.trim() || INOX_ACCOUNT_ID
}

/** One line failing never hides the others. */
export async function loadHub(
  db: SupabaseClient,
  accountId: string,
): Promise<{ lines: HubLine[]; items: HubComment[] }> {
  const config = getLineTransferConfig()
  const targets = (config?.targets ?? []).filter((t) => t.id !== SOCIAL_HUB_LINE)
  const read = await Promise.all([
    loadCommentInbox(db, accountId).then((inbox) => ({
      id: SOCIAL_HUB_LINE,
      label: config?.from ?? 'Inox',
      inbox,
    })),
    ...targets.map(async (t) => ({ id: t.id, label: t.label, inbox: await readLine(t) })),
  ])
  return {
    lines: read.map(({ id, label, inbox }) => ({
      id,
      label: shortLineLabel(label),
      status: inbox ? 'ok' : 'error',
      connected: inbox?.connected ?? false,
      mode: inbox?.mode ?? 'off',
    })),
    items: read
      .flatMap(({ id, inbox }) => (inbox?.items ?? []).map((item) => ({ ...item, line: id })))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
  }
}

export async function runHubAction(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  line: string,
  input: CommentAction,
): Promise<ActionResult> {
  if (line === SOCIAL_HUB_LINE) return runCommentAction(db, accountId, userId, input)
  const target = getLineTransferConfig()?.targets.find((t) => t.id === line)
  if (!target) return { ok: false, status: 404, error: 'Línea no encontrada.' }
  try {
    const { status, error } = await callLine(target, {
      body: {
        action: input.action,
        channel: input.channel,
        comment_id: input.commentId,
        ...(input.action === 'reply' ? { text: input.text } : {}),
      },
    })
    return error === null ? { ok: true } : { ok: false, status: status === 404 ? 404 : 502, error }
  } catch {
    // It may have been applied: say so instead of inviting a second reply.
    return {
      ok: false,
      status: 504,
      error: 'La línea no respondió a tiempo. Actualiza la lista antes de volver a intentarlo.',
    }
  }
}
