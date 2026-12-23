/** Longer than the database's own 8 s statement timeout. */
const HEADERS_TIMEOUT_MS = 12_000
/** Total time for a read, download included (a long list on a slow phone). */
const TOTAL_TIMEOUT_MS = 60_000

/**
 * Whether a read is about to go out without the user's session although this
 * browser has one. supabase-js does that for up to a minute after failing to
 * refresh an expired session (PC back from sleep with no network yet): it
 * falls back to the public key, and the database answers "no rows" with no
 * error, which emptied the chat list.
 */
function lostSession(init?: RequestInit): boolean {
  const headers = new Headers(init?.headers)
  const key = headers.get('apikey')
  if (!key || headers.get('Authorization') !== `Bearer ${key}`) return false
  // Same cookie @supabase/ssr stores the session in (split in .0, .1… when
  // long). Gone after a sign-out, so public pages keep reading as usual.
  return typeof document !== 'undefined' && /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=[^;]/.test(document.cookie)
}

/**
 * `fetch` for the browser Supabase client that never waits forever. After a
 * network change or a PC waking up, a request can go out on a dead connection
 * and get no answer: the chat (or the whole list) stayed on its spinner until
 * the page was reloaded. Data reads and the session refresh are cut off with
 * a TimeoutError, which supabase-js retries by itself. Writes and file
 * transfers are left alone: a cut-off write may have been applied.
 */
export const fetchWithTimeout: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  const isRead = (method === 'GET' || method === 'HEAD') && url.includes('/rest/v1/')
  const isRefresh = url.includes('/auth/v1/token') && url.includes('grant_type=refresh_token')
  if (!isRead && !isRefresh) return fetch(input, init)
  // An error (retried by supabase-js) keeps what is on screen; "no rows" wouldn't.
  if (isRead && lostSession(init)) throw new TypeError('La sesión todavía no se pudo renovar')

  const controller = new AbortController()
  const timeout = () =>
    controller.abort(new DOMException('Supabase no respondió a tiempo', 'TimeoutError'))
  const outer = init?.signal
  if (outer?.aborted) controller.abort(outer.reason)
  else outer?.addEventListener('abort', () => controller.abort(outer.reason), { once: true })

  const headersTimer = setTimeout(timeout, HEADERS_TIMEOUT_MS)
  // Not cleared on success: it also covers the body, and aborting a
  // response already read does nothing.
  const totalTimer = setTimeout(timeout, TOTAL_TIMEOUT_MS)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (err) {
    clearTimeout(totalTimer)
    throw err
  } finally {
    clearTimeout(headersTimer)
  }
}
