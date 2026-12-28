import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Search inside the messages of every chat, like WhatsApp's "Mensajes"
 * section. Runs with the viewer's own session, so RLS decides which chats
 * they can find anything in.
 */

/** Shorter searches match nearly everything: only names and phones then. */
export const MESSAGE_SEARCH_MIN = 3;
/** Newest matches kept per search. */
export const MESSAGE_SEARCH_LIMIT = 200;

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

export async function searchMessages(
  db: SupabaseClient,
  query: string,
  opts: { onlyCustomer: boolean; assignedAgentId?: string | null; signal?: AbortSignal },
): Promise<MessageHit[]> {
  const columns = "id, conversation_id, sender_type, content_text, transcript, created_at";
  let q = db
    .from("messages")
    .select(opts.assignedAgentId ? `${columns}, conversations!inner(assigned_agent_id)` : columns);
  // Every word must appear, in the text or in the audio's transcript.
  for (const p of searchPatterns(query)) {
    q = q.or(`content_text.imatch.${quoted(p)},transcript.imatch.${quoted(p)}`);
  }
  if (opts.onlyCustomer) q = q.eq("sender_type", "customer");
  if (opts.assignedAgentId) q = q.eq("conversations.assigned_agent_id", opts.assignedAgentId);
  let page = q.order("created_at", { ascending: false }).limit(MESSAGE_SEARCH_LIMIT);
  if (opts.signal) page = page.abortSignal(opts.signal);
  const { data, error } = await page;
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as MessageHit[];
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
  const text = (start > 0 ? "…" : "") + flat.slice(start, start + 160);

  const parts: { text: string; match: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), match: false });
    parts.push({ text: m[0], match: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), match: false });
  return parts;
}
