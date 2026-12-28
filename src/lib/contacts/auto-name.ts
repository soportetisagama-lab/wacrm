/**
 * Names that arrive on their own (the WhatsApp profile name on every
 * inbound message, the `name` of a public-API send) only FILL a contact
 * without a real name. They used to overwrite it each time, so a name an
 * advisor had corrected went back to the profile's one as soon as the
 * customer wrote again.
 *
 * "Without a real name": empty, no letters at all (the phone number used
 * as a stand-in, a lone emoji or dot), or the BSUID.
 */
export function shouldAutoName(
  contact: { name?: string | null; whatsapp_user_id?: unknown },
  incoming: string | null | undefined,
): boolean {
  const next = incoming?.trim();
  if (!next || next === contact.name) return false;
  const current = contact.name?.trim() ?? "";
  return !/\p{L}/u.test(current) || current === contact.whatsapp_user_id;
}
