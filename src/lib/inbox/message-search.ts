/**
 * Search inside the messages of every chat, like WhatsApp's "Mensajes"
 * section. The query itself runs in /api/inbox/message-search.
 */

/** Shorter searches match nearly everything: only names and phones then. */
export const MESSAGE_SEARCH_MIN = 3;
/** Newest matches kept per search. */
export const MESSAGE_SEARCH_LIMIT = 100;

export interface MessageHit {
  id: string;
  conversation_id: string;
  sender_type: string;
  content_text: string | null;
  transcript: string | null;
  created_at: string;
}

const VARIANTS: Record<string, string> = {
  a: "[aáàäâã]",
  e: "[eéèëê]",
  i: "[iíìïî]",
  o: "[oóòöôõ]",
  u: "[uúùüû]",
  n: "[nñ]",
};

/** One regular expression per word: accents and capitals don't matter, and
 *  what the user types is always literal text. Valid in JS and Postgres. */
export function searchPatterns(query: string): string[] {
  return query
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      Array.from(word)
        .map((ch) => VARIANTS[ch] ?? ch.replace(/[\\^$.*+?()[\]{}|]/, "\\$&"))
        .join(""),
    );
}

/** A value inside PostgREST's `or=(...)`: quoted, so commas and brackets
 *  in it aren't read as syntax. */
function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** One PostgREST `or` filter per word: every word must appear, in the text
 *  or in the audio's transcript. */
export function messageSearchFilters(query: string): string[] {
  return searchPatterns(query).map(
    (p) => `content_text.imatch.${quoted(p)},transcript.imatch.${quoted(p)}`,
  );
}

export async function searchMessages(
  query: string,
  opts: { onlyCustomer: boolean; assignedAgentId: string | null; signal: AbortSignal },
): Promise<MessageHit[]> {
  const params = new URLSearchParams({ q: query });
  if (opts.onlyCustomer) params.set("customer", "1");
  if (opts.assignedAgentId) params.set("agent", opts.assignedAgentId);
  const res = await fetch(`/api/inbox/message-search?${params}`, { signal: opts.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { hits: MessageHit[] }).hits;
}

/** Whether every searched word is in `text`, ignoring accents and capitals. */
export function matchesSearch(text: string, query: string): boolean {
  const patterns = searchPatterns(query);
  const nfc = text.normalize("NFC");
  return patterns.length > 0 && patterns.every((p) => new RegExp(p, "iu").test(nfc));
}

/** `text` split so what matches the search can be shown in bold. */
export function highlightParts(text: string, query: string): { text: string; match: boolean }[] {
  const patterns = searchPatterns(query);
  const nfc = text.normalize("NFC");
  if (patterns.length === 0) return [{ text: nfc, match: false }];
  const parts: { text: string; match: boolean }[] = [];
  let last = 0;
  for (const m of nfc.matchAll(new RegExp(patterns.join("|"), "giu"))) {
    if (m.index > last) parts.push({ text: nfc.slice(last, m.index), match: false });
    parts.push({ text: m[0], match: true });
    last = m.index + m[0].length;
  }
  if (last < nfc.length) parts.push({ text: nfc.slice(last), match: false });
  return parts;
}

/** The piece of the message around the first match, split so the matches
 *  can be highlighted. */
export function snippetParts(
  hit: Pick<MessageHit, "content_text" | "transcript">,
  query: string,
): { text: string; match: boolean }[] {
  const patterns = searchPatterns(query);
  if (patterns.length === 0) return [];
  const re = new RegExp(patterns.join("|"), "giu");
  const source =
    [hit.content_text, hit.transcript].find((s) => !!s && s.search(re) >= 0) ??
    hit.content_text ??
    hit.transcript ??
    "";
  const flat = source.normalize("NFC").replace(/\s+/g, " ").trim();
  const first = Math.max(0, flat.search(re));
  let start = 0;
  if (first > 28) {
    const space = flat.indexOf(" ", first - 24);
    start = space >= 0 && space < first ? space + 1 : first;
  }
  return highlightParts((start > 0 ? "…" : "") + flat.slice(start, start + 160), query);
}
