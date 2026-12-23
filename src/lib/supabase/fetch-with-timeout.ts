/** Longer than the database's own 8 s statement timeout. */
const HEADERS_TIMEOUT_MS = 12_000
/** Total time for a read, download included (a long list on a slow phone). */
const TOTAL_TIMEOUT_MS = 60_000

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
  const isRead = method === 'GET' && url.includes('/rest/v1/')
  const isRefresh = url.includes('/auth/v1/token') && url.includes('grant_type=refresh_token')
  if (!isRead && !isRefresh) return fetch(input, init)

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
