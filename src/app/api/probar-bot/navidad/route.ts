import { NextResponse } from 'next/server'

import { loadBusinessInfo } from '@/lib/ai/business-info'
import { loadAiConfig } from '@/lib/ai/config'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { generateReply } from '@/lib/ai/generate'
import { normalizeImageMimeType } from '@/lib/ai/image-block'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { loadLearnedRules } from '@/lib/ai/learning/rules'
import { recentUserMessages } from '@/lib/ai/query'
import { transcribeAudio } from '@/lib/ai/transcribe'
import type { ChatMessage } from '@/lib/ai/types'
import { logAiUsage } from '@/lib/ai/usage'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { contextoNavidad, leerRespuestaIa } from '@/lib/navidad/ia'
import { minutoAIso, PASOS_NAVIDAD } from '@/lib/navidad/secuencia'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * "Probar bot" → pestaña Año Nuevo (solo administradores). Responde con la
 * IA de la cuenta a lo que el administrador escribe como cliente.
 * No envía nada por WhatsApp y no guarda ni el mensaje ni el archivo.
 *
 * Body (multipart): `datos` = { paso, minuto, ubicacion, provincia, historial } y
 * `archivo` opcional (imagen o audio). Responde { texto, ubicacion,
 * provincia, transcripcion }; `texto` null = usar la respuesta fija.
 */
export const maxDuration = 60

const MAX_IMAGEN = 5 * 1024 * 1024
const MAX_AUDIO = 15 * 1024 * 1024
const MAX_TURNOS = 30
const MAX_TEXTO = 4096

interface Datos {
  paso: number | null
  minuto: number
  ubicacion: boolean
  provincia: boolean
  historial: ChatMessage[]
}

function leerDatos(crudo: unknown): Datos | null {
  if (typeof crudo !== 'string') return null
  let d: Record<string, unknown>
  try {
    d = JSON.parse(crudo) as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof d !== 'object' || d === null || !Array.isArray(d.historial)) return null
  const paso = d.paso
  if (paso !== null && !(typeof paso === 'number' && PASOS_NAVIDAD[paso])) return null
  if (typeof d.minuto !== 'number' || !(d.minuto >= 0 && d.minuto < 10 * 24 * 60)) return null
  const historial = (d.historial as Record<string, unknown>[])
    .filter((m) => typeof m?.texto === 'string' && m.texto.trim())
    .slice(-MAX_TURNOS)
    .map(
      (m): ChatMessage => ({
        role: m.rol === 'cliente' ? 'user' : 'assistant',
        content: String(m.texto).slice(0, MAX_TEXTO),
      }),
    )
  return { paso: paso as number | null, minuto: d.minuto, ubicacion: d.ubicacion === true, provincia: d.provincia === true, historial }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    if (!checkRateLimit(`navidad:${userId}`, RATE_LIMITS.aiDraft).success) {
      return NextResponse.json({ error: 'Espera un momento antes de seguir probando.' }, { status: 429 })
    }
    const form = await request.formData().catch(() => null)
    const datos = leerDatos(form?.get('datos'))
    if (!datos) return NextResponse.json({ error: 'Mensaje no válido.' }, { status: 400 })
    const archivo = form?.get('archivo')

    const db = supabaseAdmin()
    const config = await loadAiConfig(db, accountId)
    const fija = (transcripcion: string | null = null) =>
      NextResponse.json({ texto: null, ubicacion: false, provincia: false, transcripcion })
    // El bot solo usa OpenAI.
    if (!config || config.provider !== 'openai') return fija()

    const mensajes = [...datos.historial]
    let transcripcion: string | null = null
    if (archivo instanceof Blob) {
      const bytes = Buffer.from(await archivo.arrayBuffer())
      if (archivo.type.startsWith('audio/')) {
        if (bytes.length > MAX_AUDIO) {
          return NextResponse.json({ error: 'El audio es muy pesado (máximo 15 MB).' }, { status: 413 })
        }
        // Igual que en WhatsApp: solo si la cuenta tiene la transcripción encendida.
        if (!config.transcribeAudioEnabled || !config.embeddingsApiKey) return fija()
        const { text } = await transcribeAudio({
          apiKey: config.embeddingsApiKey,
          audio: bytes,
          mimeType: archivo.type,
        })
        if (!text) return fija()
        transcripcion = text
        mensajes.push({ role: 'user', content: text })
      } else {
        if (bytes.length > MAX_IMAGEN) {
          return NextResponse.json({ error: 'La imagen es muy pesada (máximo 5 MB).' }, { status: 413 })
        }
        const mimeType = normalizeImageMimeType(archivo.type, bytes)
        if (!config.visionEnabled || !mimeType) return fija()
        mensajes.push({
          role: 'user',
          content: [{ type: 'image', mimeType, base64: bytes.toString('base64') }],
        })
      }
    }
    if (mensajes.at(-1)?.role !== 'user') {
      return NextResponse.json({ error: 'Escribe un mensaje.' }, { status: 400 })
    }

    const [knowledge, learnedRules, businessInfo] = await Promise.all([
      retrieveKnowledge(db, accountId, config, recentUserMessages(mensajes, 3)),
      loadLearnedRules(db, accountId),
      loadBusinessInfo(db, accountId),
    ])
    const { text, usage } = await generateReply({
      config,
      // 'draft': sin el traspaso automático a un asesor, que no aplica estos días.
      systemPrompt: buildSystemPrompt({
        mode: 'draft',
        userPrompt: [config.systemPrompt, contextoNavidad(datos.paso, datos.ubicacion, datos.provincia)]
          .filter(Boolean)
          .join('\n\n'),
        knowledge,
        learnedRules,
        businessInfo,
        now: new Date(minutoAIso(datos.minuto)),
      }),
      messages: mensajes,
    })
    void logAiUsage(db, {
      accountId,
      conversationId: null,
      mode: 'draft',
      provider: config.provider,
      model: config.model,
      usage,
    })
    const respuesta = leerRespuestaIa(text, datos.provincia)
    if (!respuesta) return fija(transcripcion)
    return NextResponse.json({ ...respuesta, transcripcion })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status !== 500) return res
    console.error('[probar-bot navidad]', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'La IA no respondió.' }, { status: 502 })
  }
}
