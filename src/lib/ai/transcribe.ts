import { aiTranscribeTimeoutMs } from './defaults'
import { toNetworkError, providerHttpError } from './providers/shared'

// ============================================================
// Whisper (OpenAI) audio transcription — standalone, not part of the
// multi-provider chat abstraction (generateReply/ChatMessage). There is
// no Anthropic equivalent to dispatch to, and transcription always uses
// OpenAI/Whisper regardless of the account's chosen CHAT provider, so
// this doesn't live under providers/ or go through generate.ts's
// provider switch — it's its own narrow capability.
//
// Deliberately doesn't know about ai_configs: callers read
// `config.embeddingsApiKey` (the account's auxiliary OpenAI-compatible
// key, already used for semantic search) and pass it in as `apiKey`,
// same narrow-scope convention as `generateOpenAi` not knowing where
// its own apiKey came from.
// ============================================================

const WHISPER_URL = 'https://api.openai.com/v1/audio/transcriptions'
const DEFAULT_MODEL = 'whisper-1'
/** ISO-639-1 hint so Whisper never guesses the language. */
const WHISPER_LANGUAGE = 'es'

/** Meta's reported mime type (minus any `; codecs=...` parameter) to a
 *  filename extension — Whisper infers the audio format from the
 *  filename extension on the multipart part, not the Content-Type.
 *  WhatsApp voice notes are `audio/ogg; codecs=opus`; regular audio
 *  file sends can arrive as other formats. NOT validated against
 *  Whisper's actual accepted-format list here — an unsupported format
 *  surfaces as a 400 from the API itself (see providerHttpError below),
 *  with OpenAI's own explanation in the message. */
const EXTENSION_BY_MIME: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
}

/** Falls back to 'ogg' (the WhatsApp voice-note default) for an
 *  unmapped mime type, rather than failing before ever asking Whisper —
 *  worst case Whisper itself rejects it with a clear format error. */
function extensionForMimeType(mimeType: string): string {
  const bare = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  return EXTENSION_BY_MIME[bare] ?? 'ogg'
}

// ------------------------------------------------------------
// Alucinaciones de Whisper: con un audio en silencio o con ruido,
// Whisper suele "inventar" frases de subtítulos de YouTube ("Subtítulos
// realizados por la comunidad de Amara.org", "¡Gracias por ver el
// vídeo!"). Esas transcripciones se tratan como vacías: el audio no
// tenía contenido.
// ------------------------------------------------------------

/** Frases que Whisper inventa en audios vacíos, ya normalizadas (ver normalizarTranscripcion). */
const ALUCINACIONES_WHISPER: readonly string[] = [
  'subtitulos realizados por la comunidad de amara org',
  'subtitulos por la comunidad de amara org',
  'subtitulado por la comunidad de amara org',
  'subtitulos en espanol por la comunidad de amara org',
  'subtitulos creados por la comunidad de amara org',
  'subtitles by the amara org community',
  'subtitles by amara org',
  'amara org',
  'muchas gracias por ver el video',
  'gracias por ver el video',
  'gracias por ver este video',
  'gracias por ver',
  'nos vemos en el proximo video',
  'no olvides suscribirte',
  'suscribete al canal',
  'suscribete',
  'dale like',
  'thank you so much for watching',
  'thank you for watching',
  'thanks for watching',
  'please subscribe',
].map((f) => normalizarTranscripcion(f))
  // Las más largas primero: "gracias por ver el video" antes que "gracias por ver".
  .sort((a, b) => b.length - a.length)

/** Minúsculas, sin tildes, sin puntuación y con espacios simples. */
export function normalizarTranscripcion(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * True si la transcripción entera es una alucinación conocida de Whisper
 * (sola, repetida o combinada con otras de la lista). Un texto real que
 * solo CONTIENE una de esas frases no cuenta. Vacío = false.
 */
export function esAlucinacionWhisper(texto: string | null | undefined): boolean {
  let resto = normalizarTranscripcion(texto ?? '')
  if (!resto) return false
  while (resto) {
    const frase = ALUCINACIONES_WHISPER.find((f) => resto === f || resto.startsWith(`${f} `))
    if (!frase) return false
    resto = resto.slice(frase.length).trim()
  }
  return true
}

/** Transcripción usable: '' si viene vacía o es una alucinación de Whisper. */
export function limpiarTranscripcion(texto: string | null | undefined): string {
  const t = (texto ?? '').trim()
  return esAlucinacionWhisper(t) ? '' : t
}

export interface TranscribeAudioArgs {
  /** OpenAI-compatible API key — the account's auxiliary key
   *  (ai_configs.embeddings_api_key), independent of its main chat
   *  provider/key. This module never reads ai_configs itself. */
  apiKey: string
  /** Raw audio bytes, as returned by downloadMedia (lib/whatsapp/meta-api). */
  audio: Buffer
  /** Meta's reported mime type, e.g. 'audio/ogg; codecs=opus'. */
  mimeType: string
  /** Defaults to 'whisper-1'. Kept as a parameter (not hardcoded)
   *  matching how chat models are configurable, though whisper-1 is the
   *  only sane default today. */
  model?: string
  timeoutMs?: number
}

export interface TranscribeAudioResult {
  text: string
  /**
   * Seconds of audio, from Whisper's `verbose_json` response (the
   * default `json` format doesn't include duration). Null when the API
   * didn't report one. Not used by this piece — carried through for a
   * later `ai_usage_log.audio_seconds`.
   */
  durationSeconds: number | null
}

interface WhisperVerboseJsonResponse {
  text?: string
  duration?: number
}

/**
 * Transcribe one audio file via OpenAI's Whisper endpoint. Requests
 * `response_format: 'verbose_json'` specifically to get `duration`
 * back without having to parse the audio container ourselves.
 *
 * Never throws on a merely EMPTY transcription (silence, a very short
 * clip) — that's a legitimate result, not a failure; callers decide
 * what an empty `text` means for their own flow. Throws `AiError` only
 * for actual request failures: network/timeout (`toNetworkError`) or a
 * non-2xx response — invalid key, rate limit, or a rejected/corrupt/
 * unsupported audio file, all surfaced through the same
 * `providerHttpError` every other provider adapter already uses, so
 * the error `code`/`status`/message shape is identical to a chat-call
 * failure.
 */
export async function transcribeAudio(
  args: TranscribeAudioArgs,
): Promise<TranscribeAudioResult> {
  const { apiKey, audio, mimeType, model = DEFAULT_MODEL } = args
  const timeoutMs = args.timeoutMs ?? aiTranscribeTimeoutMs()

  const form = new FormData()
  const filename = `audio.${extensionForMimeType(mimeType)}`
  // Buffer's ArrayBufferLike backing isn't directly assignable to
  // BlobPart's stricter ArrayBuffer type — same Uint8Array wrap the
  // media proxy route already uses for the same Buffer→web-API-body
  // mismatch (api/whatsapp/media/[mediaId]/route.ts).
  form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), filename)
  form.append('model', model)
  form.append('response_format', 'verbose_json')
  // Force Spanish: left to auto-detect, Whisper once transcribed a
  // noise/spam voice note as Korean and the bot replied in Korean.
  form.append('language', WHISPER_LANGUAGE)

  let res: Response
  try {
    res = await fetch(WHISPER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        // No Content-Type header: fetch sets the multipart boundary
        // itself from the FormData body.
      },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('OpenAI Whisper', res)
  }

  const data = (await res.json().catch(() => null)) as WhisperVerboseJsonResponse | null
  return {
    // Una alucinación de Whisper (audio en silencio o con ruido) cuenta como vacía.
    text: typeof data?.text === 'string' ? limpiarTranscripcion(data.text) : '',
    durationSeconds: typeof data?.duration === 'number' ? data.duration : null,
  }
}
