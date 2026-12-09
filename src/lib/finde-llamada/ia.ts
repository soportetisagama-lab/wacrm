import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from '@/lib/ai/config'
import { generateOpenAiStructured } from '@/lib/ai/providers/openai'
import { logAiUsage } from '@/lib/ai/usage'
import { UNTRUSTED_CUSTOMER_CONTENT_GUARD } from '@/lib/ai/defaults'
import { datosDe, extraerDatosSinIa, unirDatos, type DatosFinde } from './datos'
import type { HoraInterpretada } from './horario'
import type { ContentBlock } from '@/lib/ai/types'

// ============================================================
// Flujo de fin de semana: IA para extraer datos e interpretar la hora.
// SOLO OpenAI (como el resto del bot). Si la cuenta no usa OpenAI, la IA
// está apagada o falla, se usa el respaldo sin IA. La IA solo extrae
// datos: nunca redacta respuestas al cliente (los textos son fijos), así
// que no puede dar precios.
// ============================================================

const TIMEOUT_MS = 8_000

const SCHEMA_DATOS = {
  type: 'object',
  properties: {
    nombre: { type: ['string', 'null'], description: 'Nombre de la persona, si lo dijo.' },
    tipo: {
      type: ['string', 'null'],
      enum: ['producto', 'proyecto', null],
      description:
        'producto = busca un producto o equipo puntual; proyecto = equipar o implementar un local, cocina, obra o negocio completo.',
    },
    detalle: { type: ['string', 'null'], description: 'Qué producto o proyecto, en pocas palabras.' },
    rubro: { type: ['string', 'null'], description: 'Rubro o tipo de negocio (restaurante, panadería, hogar, etc.).' },
    ubicacion: {
      type: ['string', 'null'],
      enum: ['lima', 'provincia', null],
      description: 'lima si es de Lima o Callao; provincia si es de otra ciudad del Perú.',
    },
    ciudad: { type: ['string', 'null'], description: 'Ciudad o distrito, si lo dijo.' },
  },
  required: ['nombre', 'tipo', 'detalle', 'rubro', 'ubicacion', 'ciudad'],
  additionalProperties: false,
} as const

const SCHEMA_HORA = {
  type: 'object',
  properties: {
    hora: {
      type: ['string', 'null'],
      description: 'Hora concreta en formato HH:MM (24 h) que pide el cliente, o null si no da ninguna.',
    },
    vaga: {
      type: 'boolean',
      description: 'true si responde algo vago ("cuando puedan", "cualquier hora") sin una hora o franja.',
    },
  },
  required: ['hora', 'vaga'],
  additionalProperties: false,
} as const

async function configOpenAi(db: SupabaseClient, accountId: string) {
  try {
    const config = await loadAiConfig(db, accountId)
    if (!config || config.provider !== 'openai') return null
    return config
  } catch (err) {
    console.error('[finde-llamada] loadAiConfig:', err instanceof Error ? err.message : err)
    return null
  }
}

/** Extrae nombre, producto|proyecto, rubro y Lima|provincia del texto del cliente. Nunca lanza. */
export async function extraerDatosFinde(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  texto: string,
  /** Foto del cliente (visión activada): cuenta como interés en un producto. */
  imagen: ContentBlock | null = null,
): Promise<DatosFinde> {
  const respaldo = extraerDatosSinIa(texto)
  const config = await configOpenAi(db, accountId)
  if (!config) return respaldo
  try {
    const result = await generateOpenAiStructured({
      apiKey: config.apiKey,
      model: config.model,
      systemPrompt: [
        'Un cliente escribió por WhatsApp a SAGAMA Retail (equipos y mobiliario para negocios) fuera del horario de atención. ' +
          'Extrae solo los datos que el cliente dice explícitamente: su nombre, si busca un producto o un proyecto (y cuál), ' +
          'su rubro y si es de Lima o de provincia. No inventes nada: lo que no dijo va en null. ' +
          'Si el cliente envía la foto de un producto, cuenta como interés en un producto: tipo = "producto" y detalle = ' +
          'el producto que se ve, en pocas palabras. ' +
          'No respondas al cliente ni menciones precios.',
        UNTRUSTED_CUSTOMER_CONTENT_GUARD,
      ].join('\n\n'),
      messages: [
        {
          role: 'user',
          content: imagen
            ? [{ type: 'text', text: texto.slice(0, 2000) || '(El cliente envió una foto sin texto.)' }, imagen]
            : texto.slice(0, 2000),
        },
      ],
      timeoutMs: TIMEOUT_MS,
      schema: SCHEMA_DATOS as unknown as Record<string, unknown>,
      toolName: 'extraer_datos_cliente',
    })
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'flow_collect',
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    })
    // Lo que la IA no vio pero el respaldo sí (p. ej. "Lima") se conserva.
    return unirDatos(respaldo, datosDe(result.data))
  } catch (err) {
    console.error('[finde-llamada] extracción con IA falló:', err instanceof Error ? err.message : err)
    return respaldo
  }
}

/** Interpreta la hora con IA cuando las reglas no la reconocen. Nunca lanza. */
export async function interpretarHoraIa(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  texto: string,
): Promise<HoraInterpretada> {
  const config = await configOpenAi(db, accountId)
  if (!config) return { tipo: 'nada' }
  try {
    const result = await generateOpenAiStructured({
      apiKey: config.apiKey,
      model: config.model,
      systemPrompt: [
        'Le preguntamos a un cliente a qué hora del día hábil le conviene que lo llamemos (atendemos de 08:00 a 17:00, hora de Perú). ' +
          'Convierte su respuesta a una hora concreta HH:MM en 24 h ("a las 10" → 10:00, "a las 3" → 15:00, ' +
          '"después del almuerzo" → 14:30, "en la tarde" → 15:00, "en la mañana" → 10:00). ' +
          'Si no da ninguna hora ni franja, hora = null; marca vaga = true si responde algo como "cuando puedan".',
        UNTRUSTED_CUSTOMER_CONTENT_GUARD,
      ].join('\n\n'),
      messages: [{ role: 'user', content: texto.slice(0, 500) }],
      timeoutMs: TIMEOUT_MS,
      schema: SCHEMA_HORA as unknown as Record<string, unknown>,
      toolName: 'interpretar_hora',
    })
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'flow_collect',
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    })
    const d = (result.data ?? {}) as { hora?: unknown; vaga?: unknown }
    if (typeof d.hora === 'string') {
      const m = d.hora.match(/^(\d{1,2}):(\d{2})$/)
      if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
        return { tipo: 'hora', minutos: Number(m[1]) * 60 + Number(m[2]) }
      }
    }
    return d.vaga === true ? { tipo: 'vaga' } : { tipo: 'nada' }
  } catch (err) {
    console.error('[finde-llamada] hora con IA falló:', err instanceof Error ? err.message : err)
    return { tipo: 'nada' }
  }
}
