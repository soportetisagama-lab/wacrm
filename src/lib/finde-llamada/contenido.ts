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
