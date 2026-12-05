import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/notifications/firebase-admin', () => ({
  getFirebaseMessaging: vi.fn(() => {
    throw new Error('no debe pedir Firebase en modo prueba')
  }),
}))

import {
  BloqueadoEnPruebaError,
  NOTA_DERIVACION_AUTO,
  NOTA_TRASPASO,
  enModoPrueba,
  esFilaPrueba,
  hostPermitidoEnPrueba,
  textoNotaPrueba,
} from './estado'
import {
  conModoPruebaSiContacto,
  conversacionesPrueba,
  esConversacionPrueba,
  registrarNotaPrueba,
  runEnModoPrueba,
} from './servidor'
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTemplateMessage,
  sendTextMessage,
  startCall,
} from '@/lib/whatsapp/meta-api'
import { sendPushToUser } from '@/lib/notifications/push-send'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { isMetaCapiEnabled } from '@/lib/meta-capi/send'
import { notifyAdminsAiUnavailable } from '@/lib/ai/availability-notify'
import {
  derivarAuto,
  programarDerivacionAuto,
  programarDerivacionExtranjero,
  type DerivacionStore,
} from '@/lib/derivacion-auto'
import { elegirTelefonoPrueba, telefonoPrueba } from '@/lib/probar-bot/simulador'

// ------------------------------------------------------------
// BD falsa mínima: registra cada operación y responde vacío.
// ------------------------------------------------------------
type Op = { table: string; op: string; payload?: unknown }

function fakeDb(respuesta: { data: unknown; error: unknown } = { data: [], error: null }) {
  const ops: Op[] = []
  const builder = (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'limit', 'order', 'maybeSingle', 'single', 'contains']) {
      b[m] = () => b
    }
    b.insert = (payload: unknown) => {
      ops.push({ table, op: 'insert', payload })
      return b
    }
    b.update = (payload: unknown) => {
      ops.push({ table, op: 'update', payload })
      return b
    }
    b.then = (resolve: (v: unknown) => unknown) => resolve(respuesta)
    return b
  }
  const db = {
    from: (table: string) => {
      ops.push({ table, op: 'from' })
      return builder(table)
    },
    rpc: () => {
      throw new Error('rpc inesperado')
    },
  }
  return { db: db as never, ops }
}

const CLAVE_FETCH = Symbol.for('wacrm.modoPrueba.fetch')
const fetchOriginal = globalThis.fetch
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ messages: [{ id: 'wamid.REAL' }] }), { status: 200 }),
  )
  // Cada test instala la red de prueba sobre un fetch nuevo.
  delete (globalThis as Record<symbol, unknown>)[CLAVE_FETCH]
  globalThis.fetch = fetchMock as unknown as typeof fetch
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co'
})

afterEach(() => {
  globalThis.fetch = fetchOriginal
  delete (globalThis as Record<symbol, unknown>)[CLAVE_FETCH]
  delete process.env.DERIVAR_AUTO_URL
  delete process.env.DERIVAR_AUTO_SECRET
  delete process.env.META_CAPI_ENABLED
})

const target = { phoneNumberId: 'pn', accessToken: 'tok', to: '51900000000' }

describe('contexto de prueba', () => {
  it('solo está activo dentro de runEnModoPrueba, también tras await y setTimeout', async () => {
    expect(enModoPrueba()).toBe(false)
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      expect(enModoPrueba()).toBe(true)
      await new Promise((r) => setTimeout(r, 5))
      expect(enModoPrueba()).toBe(true)
    })
    expect(enModoPrueba()).toBe(false)
  })

  it('esFilaPrueba lee la marca es_prueba', () => {
    expect(esFilaPrueba({ es_prueba: true })).toBe(true)
    expect(esFilaPrueba({ es_prueba: false })).toBe(false)
    expect(esFilaPrueba({})).toBe(false)
    expect(esFilaPrueba(null)).toBe(false)
  })

  it('conModoPruebaSiContacto activa el modo prueba solo para el contacto de prueba', async () => {
    expect(await conModoPruebaSiContacto({ es_prueba: true }, 'c1', async () => enModoPrueba())).toBe(true)
    expect(await conModoPruebaSiContacto({ es_prueba: false }, 'c1', async () => enModoPrueba())).toBe(false)
  })
})

describe('envíos a Meta (whatsapp/meta-api)', () => {
  it('en modo prueba no llaman a Meta y devuelven un id falso', async () => {
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      const r1 = await sendTextMessage({ ...target, text: 'hola' })
      const r2 = await sendInteractiveButtons({
        ...target,
        bodyText: 'Elige',
        buttons: [{ id: 'a', title: 'A' }],
      })
      const r3 = await sendInteractiveList({
        ...target,
        bodyText: 'Elige',
        buttonLabel: 'Ver',
        sections: [{ rows: [{ id: 'a', title: 'A' }] }],
      })
      const r4 = await sendTemplateMessage({ ...target, templateName: 't', language: 'es' } as never)
      const r5 = await sendMediaMessage({ ...target, kind: 'image', link: 'https://x/y.png' })
      for (const r of [r1, r2, r3, r4, r5]) expect(r.messageId).toMatch(/^prueba-/)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fuera del modo prueba siguen llamando a Meta', async () => {
    const r = await sendTextMessage({ ...target, text: 'hola' })
    expect(r.messageId).toBe('wamid.REAL')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('las llamadas de voz quedan bloqueadas', async () => {
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      await expect(startCall({ ...target, sdpOffer: 'x' })).rejects.toBeInstanceOf(BloqueadoEnPruebaError)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('red de seguridad sobre fetch', () => {
  it('bloquea cualquier host que no sea Supabase u OpenAI', async () => {
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      await expect(fetch('https://graph.facebook.com/v21.0/x/messages')).rejects.toBeInstanceOf(
        BloqueadoEnPruebaError,
      )
      await expect(fetch('https://sagama.example/derivar_auto.php')).rejects.toBeInstanceOf(
        BloqueadoEnPruebaError,
      )
      await fetch('https://api.openai.com/v1/chat/completions')
      await fetch('https://abc.supabase.co/rest/v1/messages')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Fuera del modo prueba no cambia nada.
    await fetch('https://graph.facebook.com/v21.0/x')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('hostPermitidoEnPrueba', () => {
    expect(hostPermitidoEnPrueba('https://api.openai.com/v1/x', undefined)).toBe(true)
    expect(hostPermitidoEnPrueba('https://abc.supabase.co/x', 'https://abc.supabase.co')).toBe(true)
    expect(hostPermitidoEnPrueba('https://graph.facebook.com/x', 'https://abc.supabase.co')).toBe(false)
    expect(hostPermitidoEnPrueba('https://api.anthropic.com/x', 'https://abc.supabase.co')).toBe(false)
    expect(hostPermitidoEnPrueba('no es url', 'https://abc.supabase.co')).toBe(false)
  })
})

describe('avisos al equipo y a terceros', () => {
  it('push a asesores: no hace nada en modo prueba', async () => {
    await runEnModoPrueba({ conversationId: 'c1' }, () => sendPushToUser('u1', { title: 't', body: 'b' }))
  })

  it('webhooks externos: no consulta ni envía en modo prueba', async () => {
    const { db, ops } = fakeDb()
    await runEnModoPrueba({ conversationId: 'c1' }, () =>
      dispatchWebhookEvent(db, 'acc', 'message.received', {}),
    )
    expect(ops).toHaveLength(0)
  })

  it('Meta CAPI: apagado en modo prueba aunque esté activado', async () => {
    process.env.META_CAPI_ENABLED = 'true'
    expect(isMetaCapiEnabled()).toBe(true)
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      expect(isMetaCapiEnabled()).toBe(false)
    })
  })

  it('aviso de IA caída a administradores: no hace nada en modo prueba', async () => {
    const { db, ops } = fakeDb()
    await runEnModoPrueba({ conversationId: 'c1' }, () => notifyAdminsAiUnavailable(db, 'acc-prueba'))
    expect(ops).toHaveLength(0)
  })
})

describe('derivación a XLR8 / ATC', () => {
  it('programarDerivacionAuto en modo prueba deja la nota y no deriva', async () => {
    process.env.DERIVAR_AUTO_URL = 'https://sagama.example/derivar_auto.php'
    process.env.DERIVAR_AUTO_SECRET = 'x'
    const { db, ops } = fakeDb()
    await runEnModoPrueba({ conversationId: 'c1' }, async () => {
      programarDerivacionAuto(db, 'c1', { soloSinAsesor: true })
      programarDerivacionExtranjero(db, 'c1')
    })
    await vi.waitFor(() => {
      const notas = ops.filter((o) => o.table === 'prueba_bot_notas' && o.op === 'insert')
      expect(notas.map((o) => (o.payload as { texto: string }).texto)).toContain(
        textoNotaPrueba(NOTA_DERIVACION_AUTO),
      )
    })
    // Nunca toca la conversación (ni la reclama ni la asigna) ni llama al PHP.
    expect(ops.some((o) => o.table === 'conversations' && o.op === 'update')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('derivarAuto no llama al PHP para la conversación de prueba (también desde el cron)', async () => {
    const fetchFn = vi.fn()
    const notaPrueba = vi.fn(async () => undefined)
    const store = new Proxy(
      {
        loadConversation: async () => ({
          account_id: 'acc',
          channel: 'whatsapp',
          contact_id: 'ct',
          assigned_agent_id: null,
          status: 'open',
        }),
        esPrueba: async () => true,
        notaPrueba,
      } as Partial<DerivacionStore>,
      {
        get(t, p) {
          if (p in t) return t[p as keyof typeof t]
          if (p === 'then') return undefined
          return () => {
            throw new Error(`store.${String(p)} no debe llamarse`)
          }
        },
      },
    ) as DerivacionStore
    const r = await derivarAuto('c1', {
      store,
      env: { url: 'https://sagama.example/derivar_auto.php', secret: 'x', linea: 'INOX' },
      fetchFn: fetchFn as never,
    })
    expect(r).toBe('modo_prueba')
    expect(fetchFn).not.toHaveBeenCalled()
    expect(notaPrueba).toHaveBeenCalledWith('c1', NOTA_DERIVACION_AUTO)
  })
})

describe('marcas y notas en la BD', () => {
  it('esConversacionPrueba: true en modo prueba, lee es_prueba fuera, false si falla', async () => {
    const vacia = fakeDb({ data: null, error: null })
    expect(await runEnModoPrueba({ conversationId: 'c1' }, () => esConversacionPrueba(vacia.db, 'c1'))).toBe(true)
    expect(await esConversacionPrueba(fakeDb({ data: { es_prueba: true }, error: null }).db, 'c1')).toBe(true)
    expect(await esConversacionPrueba(fakeDb({ data: { es_prueba: false }, error: null }).db, 'c1')).toBe(false)
    expect(await esConversacionPrueba(fakeDb({ data: null, error: { code: '42703' } }).db, 'c1')).toBe(false)
  })

  it('conversacionesPrueba excluye solo las marcadas y no excluye nada si falla', async () => {
    const ok = fakeDb({ data: [{ id: 'c2', es_prueba: true }], error: null })
    expect([...(await conversacionesPrueba(ok.db, ['c1', 'c2']))]).toEqual(['c2'])
    const falla = fakeDb({ data: null, error: { code: '42703', message: 'column es_prueba does not exist' } })
    expect((await conversacionesPrueba(falla.db, ['c1', 'c2'])).size).toBe(0)
  })

  it('registrarNotaPrueba no repite una nota idéntica', async () => {
    const yaEsta = fakeDb({ data: [{ id: 'n1' }], error: null })
    await registrarNotaPrueba(yaEsta.db, 'c1', NOTA_TRASPASO)
    expect(yaEsta.ops.some((o) => o.op === 'insert')).toBe(false)
    const nueva = fakeDb({ data: [], error: null })
    await registrarNotaPrueba(nueva.db, 'c1', NOTA_TRASPASO)
    expect(nueva.ops.find((o) => o.op === 'insert')?.payload).toEqual({
      conversation_id: 'c1',
      texto: textoNotaPrueba(NOTA_TRASPASO),
    })
  })
})

describe('celulares reservados del simulador', () => {
  it('elige el primer número libre', () => {
    expect(telefonoPrueba(0)).toBe('51900000000')
    expect(telefonoPrueba(7)).toBe('51900000007')
    expect(elegirTelefonoPrueba([])).toBe('51900000000')
    expect(elegirTelefonoPrueba(['51900000000', '+51 900 000 001'])).toBe('51900000002')
    const todos = Array.from({ length: 100 }, (_, n) => telefonoPrueba(n))
    expect(elegirTelefonoPrueba(todos)).toBeNull()
  })
})
