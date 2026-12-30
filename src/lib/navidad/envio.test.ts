import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  botones: vi.fn(async (_: Record<string, unknown>) => ({ whatsapp_message_id: 'x' })),
  texto: vi.fn(async (_: Record<string, unknown>) => ({ whatsapp_message_id: 'x' })),
  plantilla: vi.fn(async (_: Record<string, unknown>) => ({ status: 'sent', messageId: 'x' })),
  ia: vi.fn(async (): Promise<{ text: string; usage: null }> => ({ text: '¡Hola! 🎆 [[LIMA]]', usage: null })),
  humano: vi.fn(async () => false),
}))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendInteractiveButtons: h.botones, engineSendText: h.texto }))
vi.mock('@/lib/whatsapp/send-template-to-phone', () => ({ sendTemplateToPhone: h.plantilla }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: h.ia }))
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', autoReplyEnabled: true, visionEnabled: true, systemPrompt: '' }),
}))
vi.mock('@/lib/ai/context', () => ({ buildConversationContext: async () => [{ role: 'user', content: 'hola' }] }))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: async () => [] }))
vi.mock('@/lib/ai/learning/rules', () => ({ loadLearnedRules: async () => [] }))
vi.mock('@/lib/ai/business-info', () => ({ loadBusinessInfo: async () => null }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: async () => {} }))
vi.mock('@/lib/conversations/human-activity', () => ({ hasRecentHumanReply: h.humano }))
vi.mock('@/lib/line-transfer-outbound', () => ({ loadOutboundTransferContext: async () => null }))

import { enviarPendientes, navidadAtiende, responderBotonNavidad, responderNavidad } from './envio'
import { INICIO_MS } from './estado'
import { MENSAJE_31, PASOS_NAVIDAD, RESPUESTA_PROVINCIA, RESPUESTAS_31 } from './secuencia'

type F = Record<string, unknown>
let tablas: Record<string, F[]>
const en = (minuto: number) => new Date(INICIO_MS + minuto * 60_000)
const DIA = 1440

/** Supabase mínimo en memoria: solo los filtros que usa el módulo. */
const db = {
  from(tabla: string) {
    let filas = [...(tablas[tabla] ?? [])]
    let cambios: F | null = null
    const q = {
      select: () => q,
      order: () => q,
      eq: (c: string, v: unknown) => ((filas = filas.filter((f) => f[c] === v)), q),
      in: (c: string, v: unknown[]) => ((filas = filas.filter((f) => v.includes(f[c]))), q),
      gte: (c: string, v: string) => ((filas = filas.filter((f) => String(f[c]) >= v)), q),
      range: (a: number, b: number) => ((filas = filas.slice(a, b + 1)), q),
      maybeSingle: async () => ({ data: filas[0] ?? null, error: null }),
      update: (c: F) => ((cambios = c), q),
      insert: async (f: F) => (tablas[tabla].push(f), { error: null }),
      then: (ok: (r: unknown) => unknown) => {
        if (cambios) for (const f of filas) Object.assign(f, cambios)
        return Promise.resolve({ data: filas, error: null }).then(ok)
      },
    }
    return q
  },
} as never

const chat = { accountId: 'a', userId: 'u', conversationId: 'c', contactId: 'k' }
const msg = (minuto: number, m: F = {}) =>
  tablas.messages.push({
    conversation_id: 'c',
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'hola',
    created_at: en(minuto).toISOString(),
    ...m,
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ANIO_NUEVO_ENVIO', '')
  tablas = {
    conversations: [
      { id: 'c', account_id: 'a', user_id: 'u', contact_id: 'k', channel: 'whatsapp', status: 'open', last_message_at: en(900).toISOString() },
    ],
    contacts: [{ id: 'k', account_id: 'a', phone: '51987654321', ai_nudge_opt_out: false }],
    messages: [],
    whatsapp_config: [{ account_id: 'a', phone_number_id: 'p', access_token: 't' }],
    message_templates: [
      { account_id: 'a', name: 'anio_nuevo_2027_proyecto', language: 'es_PE', status: 'APPROVED', body_text: 'x' },
    ],
  }
})

describe('navidadAtiende', () => {
  it('apagado: nunca', async () => {
    vi.stubEnv('ANIO_NUEVO_ENVIO', '0')
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(false)
    expect(await responderBotonNavidad(db, chat, { botonId: 'an31_lima', plantilla: null, texto: '' }, en(900))).toBe(false)
  })
  it('no en Instagram, extranjeros, pruebas ni con un asesor activo', async () => {
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(true)
    h.humano.mockResolvedValueOnce(true)
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(false)
    tablas.conversations[0].channel = 'instagram'
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(false)
    tablas.conversations[0].channel = 'whatsapp'
    tablas.contacts[0].es_prueba = true
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(false)
    tablas.contacts[0] = { id: 'k', phone: '5491122334455' }
    expect(await navidadAtiende(db, 'c', 'k', en(900))).toBe(false)
  })
})

describe('respuestas', () => {
  it('sin saber la ubicación, la IA contesta con los botones Lima y Provincia', async () => {
    h.ia.mockResolvedValueOnce({ text: '¡Gracias! ¿Estás en Lima o en provincia?', usage: null })
    msg(900)
    await responderNavidad(db, chat, {}, en(901))
    expect(h.botones.mock.calls[0][0].buttons).toBe(MENSAJE_31.buttons)
  })
  it('un precio de la IA se cambia por el texto fijo', async () => {
    h.ia.mockResolvedValueOnce({ text: 'Cuesta S/ 1200', usage: null })
    msg(900)
    await responderNavidad(db, chat, {}, en(901))
    expect(h.botones.mock.calls[0][0].bodyText).toBe(MENSAJE_31.body)
    expect(h.texto).not.toHaveBeenCalled()
  })
  it('un sticker se contesta sin IA', async () => {
    msg(DIA + 800, { sender_type: 'bot', content_text: PASOS_NAVIDAD[0].mensaje.body })
    msg(DIA + 900, { content_type: 'image', is_sticker: true, content_text: null })
    await responderNavidad(db, chat, {}, en(DIA + 901))
    expect(h.ia).not.toHaveBeenCalled()
    expect(h.texto).toHaveBeenCalledTimes(1)
  })
  it('al responder el plazo se pregunta el horario, una sola vez', async () => {
    msg(3 * DIA + 800, { sender_type: 'bot', content_text: PASOS_NAVIDAD[2].mensaje.body })
    msg(3 * DIA + 810, { interactive_reply_id: 'an03_enero' })
    const toque = { botonId: 'an03_enero', plantilla: null, texto: 'En enero' }
    expect(await responderBotonNavidad(db, chat, toque, en(3 * DIA + 810))).toBe(true)
    expect(h.botones.mock.calls[0][0].bodyText).toBe(PASOS_NAVIDAD[3].mensaje.body)
    msg(3 * DIA + 811, { sender_type: 'bot', content_text: PASOS_NAVIDAD[3].mensaje.body })
    await responderBotonNavidad(db, chat, toque, en(3 * DIA + 812))
    expect(h.botones).toHaveBeenCalledTimes(1)
  })
  it('"NO" a la plantilla da de baja; en un chat normal, no', async () => {
    const no = { botonId: null, plantilla: null, texto: 'NO' }
    msg(900)
    expect(await responderBotonNavidad(db, chat, no, en(901))).toBe(false)
    msg(3 * DIA + 800, { sender_type: 'bot', template_name: 'anio_nuevo_2027_proyecto' })
    msg(3 * DIA + 810, { content_text: 'NO' })
    expect(await responderBotonNavidad(db, chat, no, en(3 * DIA + 810))).toBe(true)
    expect(tablas.contacts[0].ai_nudge_opt_out).toBe(true)
  })
})

describe('provincia (Castor no atiende)', () => {
  it('se despide con el botón, con la IA o sin ella, y no envía nada más', async () => {
    msg(900, { interactive_reply_id: 'an31_provincia' })
    await responderBotonNavidad(db, chat, { botonId: 'an31_provincia', plantilla: null, texto: '' }, en(900))
    expect(h.texto.mock.calls[0][0].text).toBe(RESPUESTA_PROVINCIA)
    expect((await enviarPendientes(db, en(DIA + 14 * 60 + 30), new Map())).enviados).toBe(0)

    tablas.messages = []
    msg(900, { content_text: 'Soy de Arequipa' })
    h.ia.mockRejectedValueOnce(new Error('sin IA'))
    await responderNavidad(db, chat, {}, en(901))
    h.ia.mockResolvedValueOnce({ text: '[[PROVINCIA]]', usage: null })
    await responderNavidad(db, chat, {}, en(901))
    expect(h.texto.mock.calls.map((c) => c[0].text)).toEqual(Array(3).fill(RESPUESTA_PROVINCIA))
  })
  it('"estoy en Arequipa" mientras la IA respondía: se despide y no recibe el saludo', async () => {
    msg(900)
    msg(901, { content_text: 'estoy en Arequipa' })
    msg(902, { sender_type: 'bot', content_type: 'interactive', content_text: MENSAJE_31.body })
    h.ia.mockResolvedValueOnce({ text: '[[PROVINCIA]]', usage: null })
    await responderNavidad(db, chat, { desde: en(901).getTime() }, en(903))
    expect(h.texto.mock.calls[0][0].text).toBe(RESPUESTA_PROVINCIA)
    msg(903, { sender_type: 'bot', content_text: RESPUESTA_PROVINCIA })
    expect((await enviarPendientes(db, en(DIA + 14 * 60 + 30), new Map())).enviados).toBe(0)
  })
  it('vuelve a atender si el proyecto es en Lima', async () => {
    msg(900, { interactive_reply_id: 'an31_provincia' })
    msg(905, { sender_type: 'bot', content_text: RESPUESTA_PROVINCIA })
    msg(910, { content_text: 'el proyecto es en Lima' })
    h.ia.mockResolvedValueOnce({ text: '¡Claro! [[LIMA]]', usage: null })
    await responderNavidad(db, chat, {}, en(911))
    expect(h.texto.mock.calls[0][0].text).toBe(RESPUESTAS_31.an31_lima)
    msg(911, { sender_type: 'bot', content_text: RESPUESTAS_31.an31_lima })
    expect((await enviarPendientes(db, en(DIA + 14 * 60 + 30), new Map())).enviados).toBe(1)
  })
})

describe('mensajes seguidos', () => {
  const MS = (minuto: number) => en(minuto).getTime()
  it('lo que llega mientras la IA responde se contesta con la IA, no con el texto fijo', async () => {
    msg(900)
    msg(901, { content_text: 'necesito dos mesas' })
    msg(902, { sender_type: 'bot', content_type: 'interactive', content_text: MENSAJE_31.body })
    h.ia.mockResolvedValueOnce({ text: '¡Anotado, dos mesas! ¿Estás en Lima o en provincia?', usage: null })
    await responderNavidad(db, chat, { desde: MS(901) }, en(903))
    expect(h.ia).toHaveBeenCalledTimes(1)
    expect(h.botones.mock.calls[0][0].bodyText).toContain('dos mesas')
    h.ia.mockClear()
    await responderNavidad(db, chat, { huerfano: true }, en(903))
    expect(h.ia).toHaveBeenCalledTimes(1)
  })
  it('escribe y enseguida toca un botón: se contesta el texto, sin mensaje genérico', async () => {
    msg(900, { content_text: 'necesito dos mesas' })
    msg(900, { interactive_reply_id: 'an31_lima', content_text: 'Lima' })
    msg(901, { sender_type: 'bot', content_text: RESPUESTAS_31.an31_lima })
    h.ia.mockResolvedValueOnce({ text: '¡Anotado, dos mesas!', usage: null })
    await responderNavidad(db, chat, {}, en(901))
    expect(h.texto.mock.calls.map((c) => c[0].text)).toEqual(['¡Anotado, dos mesas!'])
  })
  it('escribe el título del botón de la plantilla: se contesta y sigue la pregunta del horario', async () => {
    msg(3 * DIA + 800, { sender_type: 'bot', content_type: 'template', template_name: 'anio_nuevo_2027_proyecto' })
    msg(3 * DIA + 810, { content_text: 'En enero' })
    const toque = { botonId: null, plantilla: null, texto: 'En enero' }
    expect(await responderBotonNavidad(db, chat, toque, en(3 * DIA + 810))).toBe(true)
    expect(h.texto.mock.calls[0][0].text).toBe(PASOS_NAVIDAD[2].respuestas.an03_enero)
    expect(h.botones.mock.calls[0][0].bodyText).toBe(PASOS_NAVIDAD[3].mensaje.body)
  })
  it('un mensaje guardado justo antes de la respuesta anterior no se pierde', async () => {
    msg(900)
    msg(901, { content_text: 'necesito dos mesas' })
    msg(901, { sender_type: 'bot', content_type: 'interactive', content_text: MENSAJE_31.body })
    await responderNavidad(db, chat, {}, en(902))
    expect(h.ia).toHaveBeenCalledTimes(1)
  })
  it('si solo tocó el botón, no se agrega nada', async () => {
    msg(900, { interactive_reply_id: 'an31_lima', content_text: 'Lima' })
    msg(901, { sender_type: 'bot', content_text: RESPUESTAS_31.an31_lima })
    await responderNavidad(db, chat, { desde: MS(900) }, en(902))
    await responderNavidad(db, chat, {}, en(902))
    expect(h.texto).not.toHaveBeenCalled()
    expect(h.botones).not.toHaveBeenCalled()
  })
})

describe('cron', () => {
  it('envía el saludo con imagen, una sola vez', async () => {
    msg(900)
    const intentos = new Map<string, number>()
    const t = en(DIA + 14 * 60 + 30)
    expect((await enviarPendientes(db, t, intentos)).enviados).toBe(1)
    expect(String(h.botones.mock.calls[0][0].headerImageUrl)).toMatch(/^https:.*\.jpg$/)
    expect((await enviarPendientes(db, t, intentos)).enviados).toBe(0)
  })
  it('si la imagen falla, va sin imagen', async () => {
    h.botones.mockRejectedValueOnce(new Error('Meta API error'))
    msg(900)
    expect((await enviarPendientes(db, en(DIA + 14 * 60 + 30), new Map())).enviados).toBe(1)
    expect(h.botones).toHaveBeenCalledTimes(2)
  })
  it('si salió pero no se guardó, no se repite', async () => {
    h.botones.mockRejectedValueOnce(new Error('sent to Meta but DB insert failed: x'))
    msg(900)
    const intentos = new Map<string, number>()
    const t = en(DIA + 14 * 60 + 30)
    await enviarPendientes(db, t, intentos)
    await enviarPendientes(db, t, intentos)
    expect(h.botones).toHaveBeenCalledTimes(1)
  })
  it('no escribe a quien pidió la baja, a ATC ni a chats cerrados', async () => {
    msg(900)
    const t = en(DIA + 14 * 60 + 30)
    tablas.contacts[0].ai_nudge_opt_out = true
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(0)
    tablas.contacts[0].ai_nudge_opt_out = false
    tablas.conversations[0].derivacion_clasificacion = { tipo: 'atc' }
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(0)
    tablas.conversations[0].derivacion_clasificacion = null
    tablas.conversations[0].status = 'closed'
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(0)
  })
  it('chat cerrado el 3: plantilla solo si está aprobada', async () => {
    msg(900)
    const t = en(3 * DIA + 15 * 60)
    tablas.message_templates[0].status = 'PENDING'
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(0)
    tablas.message_templates[0].status = 'APPROVED'
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(1)
    expect(h.plantilla).toHaveBeenCalledTimes(1)
    expect((await enviarPendientes(db, t, new Map())).enviados).toBe(0)
  })
})
