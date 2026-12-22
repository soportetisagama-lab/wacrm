// ============================================================
// Instagram / Messenger webhook hub.
//
// The Meta app of this deployment (the one with approved permissions)
// also serves the pages of other lines, and Meta sends every event to
// this webhook. Each entry carries the page / IG account it belongs to
// (entry.id): the ones listed in META_SOCIAL_ROUTES are handed to that
// line's own /api/social/webhook and never processed here.
//
//   META_SOCIAL_ROUTES          "<entry id>=<https origin>, …" — one item for
//                               the page and another for its IG account.
//   META_SOCIAL_FORWARD_SECRET  signs the forwarded body. The receiving line
//                               sets the same value as META_SOCIAL_APP_SECRET.
//
// Both unset (the default): nothing is forwarded.
// ============================================================

import crypto from 'node:crypto'

/** Meta expects its own ack within ~5 s: give up before that. */
const FORWARD_TIMEOUT_MS = 4000

/** entry id → origin. Malformed items are skipped and logged. */
export function parseSocialRoutes(raw: string | undefined): Map<string, string> {
  const routes = new Map<string, string>()
  for (const [i, item] of (raw ?? '').split(/[,\s]+/).filter(Boolean).entries()) {
    const at = item.indexOf('=')
    const id = item.slice(0, Math.max(at, 0))
    let url: URL | null = null
    try {
      url = new URL(item.slice(at + 1))
    } catch {
      // reported below
    }
    if (!/^\d+$/.test(id) || url?.protocol !== 'https:') {
      // Position only: a secret pasted here by mistake must not reach the logs.
      console.error(`[social-webhook] META_SOCIAL_ROUTES: item ${i + 1} is invalid, skipped`)
      continue
    }
    routes.set(id, url.origin)
  }
  return routes
}

interface Envelope {
  object?: unknown
  entry?: unknown
}

/** Split a webhook body into what stays here and what goes to each origin. */
export function splitByRoute(
  body: unknown,
  routes: Map<string, string>,
): { local: Envelope | null; remote: Map<string, Envelope> } {
  const env = body as Envelope
  const remote = new Map<string, Envelope>()
  if (routes.size === 0 || !Array.isArray(env.entry)) return { local: env, remote }

  const localEntries: unknown[] = []
  const byOrigin = new Map<string, unknown[]>()
  for (const entry of env.entry) {
    const id = (entry as { id?: unknown } | null)?.id
    const origin = routes.get(String(id ?? ''))
    if (!origin) localEntries.push(entry)
    else byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), entry])
  }
  for (const [origin, entry] of byOrigin) remote.set(origin, { ...env, entry })
  return { local: localEntries.length > 0 ? { ...env, entry: localEntries } : null, remote }
}

/**
 * Hand each line its entries. False when any delivery failed: the caller
 * must not ack, so Meta redelivers (every line drops repeated mids).
 */
export async function forwardSocialEntries(remote: Map<string, Envelope>): Promise<boolean> {
  if (remote.size === 0) return true
  const secret = process.env.META_SOCIAL_FORWARD_SECRET
  if (!secret) {
    console.error('[social-webhook] META_SOCIAL_FORWARD_SECRET is not set — cannot forward')
    return false
  }
  const results = await Promise.all(
    [...remote].map(async ([origin, envelope]) => {
      const payload = JSON.stringify(envelope)
      const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex')
      try {
        const res = await fetch(`${origin}/api/social/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${signature}` },
          body: payload,
          redirect: 'manual',
          signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
        })
        console.log(`[social-webhook] forwarded to ${origin}: ${res.status}`)
        return res.status === 200
      } catch (err) {
        console.error(`[social-webhook] forward to ${origin} failed:`, err instanceof Error ? err.message : err)
        return false
      }
    }),
  )
  return results.every(Boolean)
}
