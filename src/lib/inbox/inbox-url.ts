/**
 * The inbox's address (`/inbox?c=<chat>`), changed from inside the inbox.
 *
 * Not with router.replace: after a page load on `/inbox?c=A`, Next answers
 * a navigation to `/inbox?c=B` with the route it kept from that load, so
 * the address stayed on A (and a click could end up back in A). The native
 * call is synced with useSearchParams by Next and never waits for anything.
 */
export function setInboxUrl(conversationId: string | null): void {
  window.history.replaceState(null, "", conversationId ? `/inbox?c=${conversationId}` : "/inbox");
}

/** Open a chat from anywhere in the app. */
export function openInboxChat(router: { push: (href: string) => void }, conversationId: string): void {
  if (window.location.pathname === "/inbox") setInboxUrl(conversationId);
  else router.push(`/inbox?c=${conversationId}`);
}
