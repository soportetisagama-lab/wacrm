import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  transcribeAudio: vi.fn(),
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: m.requireRole,
  toErrorResponse: (e: Error) => new Response(null, { status: e.message === 'rol' ? 403 : 500 }),
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: m.loadAiConfig }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: m.generateReply }))
vi.mock('@/lib/ai/transcribe', () => ({ transcribeAudio: m.transcribeAudio }))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: async () => [] }))
vi.mock('@/lib/ai/learning/rules', () => ({ loadLearnedRules: async () => [] }))
vi.mock('@/lib/ai/business-info', () => ({ loadBusinessInfo: async () => null }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: async () => {} }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { aiDraft: {} },
}))

import { RESPUESTA_PROVINCIA } from '@/lib/navidad/secuencia'
import { POST } from './route'

const config = {
  provider: 'openai',
  model: 'x',
  systemPrompt: 'Somos Castor',
  transcribeAudioEnabled: true,
  embeddingsApiKey: 'k',
  visionEnabled: true,
}
const pedir = async (datos: Record<string, unknown>, archivo?: Blob) => {
  const form = new FormData()
  form.set('datos', JSON.stringify({ paso: null, minuto: 960, ubicacion: false, historial: [], ...datos }))
  if (archivo) form.set('archivo', archivo)
  const res = await POST(new Request('http://x', { method: 'POST', body: form }))
  return { status: res.status, body: await res.json().catch(() => null) }
}
const hola = [{ rol: 'cliente', texto: 'Hola' }]

beforeEach(() => {
  vi.clearAllMocks()
  m.requireRole.mockResolvedValue({ accountId: 'a', userId: 'u' })
  m.loadAiConfig.mockResolvedValue(config)
  m.generateReply.mockResolvedValue({ text: '🎄 ¡Hola!', usage: null })
})

describe('Navidad con IA', () => {
  it('solo administradores', async () => {
    m.requireRole.mockRejectedValue(new Error('rol'))
    expect((await pedir({ historial: hola })).status).toBe(403)
    expect(m.generateReply).not.toHaveBeenCalled()
  })
  it('responde con el prompt de la cuenta, el regreso del 28 y sin precios al final', async () => {
    expect((await pedir({ historial: hola })).body).toEqual({
      texto: '🎄 ¡Hola!',
      ubicacion: false,
      provincia: false,
      transcripcion: null,
    })
    const { systemPrompt, messages } = m.generateReply.mock.calls[0][0]
    expect(systemPrompt).toContain('Somos Castor')
    expect(systemPrompt).toContain('December 28')
    expect(systemPrompt.lastIndexOf('never give prices')).toBeGreaterThan(systemPrompt.indexOf('December 28'))
    expect(messages).toEqual([{ role: 'user', content: 'Hola' }])
  })
  it('detecta la ubicación y quita la marca', async () => {
    m.generateReply.mockResolvedValue({ text: '¡Gracias! [[PROVINCIA]]', usage: null })
    expect((await pedir({ historial: hola })).body).toMatchObject({
      texto: RESPUESTA_PROVINCIA,
      ubicacion: true,
      provincia: true,
    })
  })
  it('si la IA menciona un precio, usa la respuesta fija', async () => {
    for (const text of ['Cuesta S/ 1200', 'Son 850 soles', 'El precio es de 1,500', 'Tienes 10% menos']) {
      m.generateReply.mockResolvedValue({ text, usage: null })
      expect((await pedir({ historial: hola })).body.texto).toBeNull()
    }
    const normal = 'Un asesor preparará tu cotización el lunes 28 de diciembre. ¡Todo listo para el 2027!'
    m.generateReply.mockResolvedValue({ text: normal, usage: null })
    expect((await pedir({ historial: hola })).body.texto).toBe(normal)
  })
  it('nunca usa otro proveedor que no sea OpenAI', async () => {
    m.loadAiConfig.mockResolvedValue({ ...config, provider: 'anthropic' })
    expect((await pedir({ historial: hola })).body.texto).toBeNull()
    expect(m.generateReply).not.toHaveBeenCalled()
  })
  it('transcribe el audio y lee la imagen', async () => {
    m.transcribeAudio.mockResolvedValue({ text: 'Quiero un escritorio', durationSeconds: 2 })
    const audio = await pedir({}, new Blob(['x'], { type: 'audio/webm' }))
    expect(audio.body.transcripcion).toBe('Quiero un escritorio')
    await pedir({}, new Blob(['x'], { type: 'image/png' }))
    expect(m.generateReply.mock.calls[1][0].messages[0].content[0]).toMatchObject({ type: 'image' })
  })
  it('rechaza datos no válidos', async () => {
    expect((await pedir({ paso: 99, historial: hola })).status).toBe(400)
    expect((await pedir({ historial: [] })).status).toBe(400)
  })
})
