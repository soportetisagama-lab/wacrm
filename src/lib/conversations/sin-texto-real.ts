import type { SupabaseClient } from '@supabase/supabase-js'
import { isAcknowledgement } from '@/lib/line-transfer-outbound'

/**
 * Contacto que todavía no dijo qué necesita: todo lo que escribió hasta
 * ahora es un sticker, solo emojis, un "ok" / "gracias" / "excelente" o
 * un mensaje vacío. Pasa mucho con los anuncios Click-to-WhatsApp: el
 * cliente toca el anuncio y su primer mensaje es un sticker.
 *
 * A ese contacto el bot nunca le responde con la despedida (no se
 * despidió: ni siquiera empezó) y la derivación automática espera a que
 * escriba algo real, salvo que venga de un anuncio. Sin textos ni marca
 * de ninguna línea: la bienvenida sale del flujo de entrada de cada una.
 */

/** Pregunta fija cuando el contacto aún no dijo qué necesita y no hay
 *  bienvenida que mandar (ya salió, o no hay flujo de entrada). Genérica:
 *  sirve igual en todas las líneas. Nunca habla de precios. */
export const PREGUNTA_SIN_TEXTO_REAL =
  '¡Hola! 😊 ¿En qué podemos ayudarle? Cuéntenos qué producto o servicio necesita.'

/** Cuántos mensajes del cliente se revisan; con más, ya conversó. */
const LIMITE_MENSAJES = 40

/** True si el texto no dice nada útil: vacío, solo emojis o solo
 *  agradece / confirma ("ok", "gracias", "excelente"). */
export function esTextoSinContenido(text: string | null | undefined): boolean {
  const raw = (text ?? '').trim()
  if (!raw) return true
  return isAcknowledgement(raw)
}

interface FilaMensaje {
  content_type: string | null
  content_text: string | null
  transcript?: string | null
  is_sticker?: boolean | null
}

/** True si este mensaje guardado del cliente ya dice algo real. */
export function esMensajeReal(m: FilaMensaje): boolean {
  if (m.is_sticker) return false
  switch (m.content_type) {
    case 'text':
    case 'interactive':
      return !esTextoSinContenido(m.content_text)
    // Una foto (con o sin texto), un audio, un video, un documento o una
    // ubicación ya traen contenido: siguen la lógica normal.
    default:
      return true
  }
}

/**
 * True cuando TODO lo que el cliente mandó en esta conversación (incluido
 * el mensaje que acaba de llegar, si ya está guardado) es sticker, emoji
 * o un simple "ok/gracias". False si escribió algo real, si no hay
 * mensajes o ante cualquier error (se sigue el camino de siempre).
 */
export async function conversacionSinTextoReal(
  db: SupabaseClient,
  conversationId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('messages')
      .select('content_type, content_text, transcript, is_sticker')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(LIMITE_MENSAJES + 1)
    if (error || !data || data.length === 0) return false
    if (data.length > LIMITE_MENSAJES) return false
    return !(data as FilaMensaje[]).some(esMensajeReal)
  } catch {
    return false
  }
}

/** True si la conversación llegó desde un anuncio Click-to-WhatsApp
 *  (hay una fila en conversation_referrals). False ante un error. */
export async function conversacionVieneDeAnuncio(
  db: SupabaseClient,
  conversationId: string,
): Promise<boolean> {
  try {
    const { count, error } = await db
      .from('conversation_referrals')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', conversationId)
    if (error) return false
    return (count ?? 0) > 0
  } catch {
    return false
  }
}

/** True si el negocio (bot o asesor) ya escribió en las últimas `horas`:
 *  la bienvenida ya salió y no se repite. Ante un error, true (no repite). */
export async function negocioEscribioReciente(
  db: SupabaseClient,
  conversationId: string,
  horas = 24,
): Promise<boolean> {
  try {
    const since = new Date(Date.now() - horas * 3600_000).toISOString()
    const { count, error } = await db
      .from('messages')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', conversationId)
      .neq('sender_type', 'customer')
      .gte('created_at', since)
    if (error) return true
    return (count ?? 0) > 0
  } catch {
    return true
  }
}
