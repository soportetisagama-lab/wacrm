// ============================================================
// Alerts of a line without its own Community Manager go to the hub: the
// line (Inox) where one Community Manager works the comments of all of
// them. Uses the line-to-line channel that already exists
// (LINE_TRANSFER_CONFIG: address + API key of the other lines).
// ============================================================

import { getLineTransferConfig, type LineTransferTarget } from '@/lib/line-transfer'

export const SOCIAL_HUB_LINE = 'inox'

const TIMEOUT_MS = 10_000
/** The hub restarts for a moment on every deploy: one more try. */
const RETRY_AFTER_MS = 20_000

function hub(): { from: string; target: LineTransferTarget } | null {
  const config = getLineTransferConfig()
  const target = config?.targets.find((t) => t.id === SOCIAL_HUB_LINE)
  return config && target ? { from: config.from, target } : null
}

/** False on the hub itself, or when this line can't reach it. */
export function hasSocialHub(): boolean {
  return hub() !== null
}

/** True when the hub accepted it. Never throws. */
export async function sendAlertToHub(
  alert: { title: string; body: string },
  retryAfterMs = RETRY_AFTER_MS,
): Promise<boolean> {
  const h = hub()
  if (!h) return false
  const first = await post(h, alert)
  if (first !== 'down') return first === 'ok'
  await new Promise((resolve) => setTimeout(resolve, retryAfterMs))
  return (await post(h, alert)) === 'ok'
}

async function post(
  h: { from: string; target: LineTransferTarget },
  alert: { title: string; body: string },
): Promise<'ok' | 'refused' | 'down'> {
  try {
    const res = await fetch(`${h.target.url.replace(/\/$/, '')}/api/v1/social/alerts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${h.target.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ line: h.from, ...alert }),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) console.error(`[comment-agent] the hub refused an alert: ${res.status}`)
    return res.ok ? 'ok' : res.status >= 500 ? 'down' : 'refused'
  } catch (err) {
    console.error('[comment-agent] alert not sent to the hub:', err instanceof Error ? err.message : err)
    return 'down'
  }
}
