import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from '@/lib/ai/config'
import { fetchImageBlock } from '@/lib/ai/image-block'
import { transcribeInboundAudio } from '@/lib/ai/inbound-audio'
import { limpiarTranscripcion } from '@/lib/ai/transcribe'
import type { ContentBlock } from '@/lib/ai/types'
import type { ParsedInbound } from '@/lib/flows/types'

// ============================================================
// Flujo de fin de semana: lo que dijo el cliente en este mensaje, como
// lo lee hoy el bot (collect_ai y la IA general):
//   - texto escrito (o el pie de foto);
//   - audio: la transcripción de Whisper (inbound-audio.ts), con la misma
//     regla de la cuenta (transcribeAudioEnabled + clave) y sin las
//     alucinaciones de audios en silencio (limpiarTranscripcion);
//   - foto: la copia guardada por el webhook (media_storage_url), solo si
//     la cuenta tiene visión activada (visionEnabled).
// Nunca lanza: ante cualquier falla, ese medio simplemente no cuenta.
// ============================================================

export interface ContenidoFinde {
  texto: string
  /** Foto para la IA (solo con visión activada y la copia guardada). */
  imagen: ContentBlock | null
  /** El mensaje es una foto (se lea o no). */
  esImagen: boolean
  /** El mensaje es un audio (se entienda o no). */
  esAudio?: boolean
}

interface FilaMensaje {
  id: string
  transcript: string | null
  media_storage_url: string | null
}

async function filaDelMensaje(db: SupabaseClient, conversationId: string, metaId: string): Promise<FilaMensaje | null> {
  try {
    const { data } = await db
      .from('messages')
      .select('id, transcript, media_storage_url')
      .eq('conversation_id', conversationId)
      .eq('message_id', metaId)
      .maybeSingle()
    return (data as FilaMensaje | null) ?? null
  } catch {
    return null
  }
}

async function configIa(db: SupabaseClient, accountId: string) {
  try {
    return await loadAiConfig(db, accountId)
  } catch {
    return null
  }
}

/** Contenido usable del mensaje, o null si no es un mensaje de texto/medio. */
export async function contenidoMensaje(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  message: ParsedInbound,
): Promise<ContenidoFinde | null> {
  if (message.kind !== 'text') return null
  let texto = message.text.trim()
  const esImagen = message.isImageMessage === true
  let imagen: ContentBlock | null = null
  const esAudio = !texto && Boolean(message.audio)
  if (!texto && !message.audio && !esImagen) return { texto, imagen, esImagen }

  const fila = await filaDelMensaje(db, conversationId, message.meta_message_id)
  if (!texto && message.audio) {
    if (fila?.transcript != null) {
      texto = limpiarTranscripcion(fila.transcript)
    } else {
      const config = await configIa(db, accountId)
      if (config?.transcribeAudioEnabled && config.embeddingsApiKey) {
        try {
          const t = await transcribeInboundAudio(db, {
            accountId,
            audio: message.audio,
            embeddingsApiKey: config.embeddingsApiKey,
          })
          texto = limpiarTranscripcion(t)
        } catch {
          texto = ''
        }
      }
    }
  }
  if (esImagen && fila?.media_storage_url) {
    const config = await configIa(db, accountId)
    if (config?.visionEnabled) imagen = await fetchImageBlock(fila.media_storage_url)
  }
  return { texto, imagen, esImagen, esAudio }
}

interface FilaRafaga {
  message_id: string | null
  sender_type: string | null
  content_type: string | null
  content_text: string | null
  transcript: string | null
  created_at: string
}

/** Solo cuentan como ráfaga los mensajes de los últimos minutos. */
const RAFAGA_MAX_MS = 10 * 60_000

/**
 * Varios mensajes seguidos del cliente (ráfaga): el texto de todos los
 * que aún no tienen respuesta, en orden, para procesarlos juntos con una
 * sola respuesta. `desde` (epoch ms) = solo los creados desde entonces
 * (segunda vuelta del debounce). El mensaje propio usa su contenido ya
 * leído (audio transcrito, foto). Nunca lanza.
 */
export async function contenidoRafaga(
  db: SupabaseClient,
  conversationId: string,
  propio: ContenidoFinde,
  metaId: string,
  desde: number | null = null,
): Promise<ContenidoFinde> {
  try {
    const { data } = await db
      .from('messages')
      .select('message_id, sender_type, content_type, content_text, transcript, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(15)
    const filas = (Array.isArray(data) ? data : []) as FilaRafaga[]
    const limite = Math.max(Date.now() - RAFAGA_MAX_MS, desde ?? 0)
    const textos: string[] = []
    let incluyePropio = false
    for (const f of filas) {
      if (new Date(f.created_at).getTime() < limite) break
      if (f.sender_type !== 'customer') {
        if (desde !== null) continue
        break
      }
      if (f.message_id === metaId) {
        incluyePropio = true
        if (propio.texto) textos.unshift(propio.texto)
        continue
      }
      const t = (f.content_text?.trim() || limpiarTranscripcion(f.transcript)).trim()
      if (t) textos.unshift(t)
    }
    // Segunda vuelta: solo lo que llegó mientras se respondía (sin el propio).
    if (desde !== null) return { texto: textos.join('\n'), imagen: null, esImagen: false }
    if (!incluyePropio || textos.length <= 1) return propio
    return { ...propio, texto: textos.join('\n') }
  } catch {
    return propio
  }
}
