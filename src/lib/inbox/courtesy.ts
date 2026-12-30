/** At least one of these must be there for a message to be a mere "ok / gracias". */
const CORE = new Set(["ok", "okay", "okey", "oki", "okis", "gracias"]);
/** Words that may go with them without asking for anything. No "sí": it
 *  usually answers a question, so the chat still needs a person. */
const FILLER = new Set([
  "muchas", "muchisimas", "mil", "muy", "amable", "ya", "listo", "perfecto", "bueno", "bien", "excelente",
]);
/** Emojis that mean the same on their own. */
const EMOJI = /[\u{1F44D}\u{1F44C}\u{1F64F}]/u;

/**
 * True when a customer's text only closes the conversation ("Ok",
 * "Muchas gracias 🙏"), so nobody has to answer it.
 */
export function isCourtesyMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  const words = text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu);
  if (!words) return EMOJI.test(text) && !text.includes("?");
  if (text.includes("?")) return false;
  return words.some((w) => CORE.has(w)) && words.every((w) => CORE.has(w) || FILLER.has(w));
}
