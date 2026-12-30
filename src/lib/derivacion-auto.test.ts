import { describe, it, expect, vi } from 'vitest'
import {
  NUMEROS_PRUEBA,
  celularNueveDigitos,
  debeDerivarCelular,
  numeroSeDerivara,
  derivarAuto,
  dentroDeHorario,
  derivacionSinHorario,
  horarioAbierto,
  procesarColaDerivacion,
  barrerSinCola,
  recuperarCortadas,
  CORTADA_TRAS_MS,
  NOTA_EN_COLA,
  NOTA_EN_ESPERA,
  NOTA_EN_TURNO,
  esNumeroExtranjero,
  origenGoogle,
  origenTiktok,
  celularDerivacion,
  conservarNotasDerivacion,
  derivacionConfigurada,
  HORARIO_DERIVACION,
  NOTA_ERROR_PHP,
  reiniciarReintentosPhp,
  derivarExtranjeroSiParaPeru,
  derivarExtranjeroFueraDePeru,
  atcExtranjeroDe,
  alertaExtranjeroDe,
  notaAlertaXlr9,
  NOTA_EXTRANJERO_PERU,
  reclasificarAtcSiContenidoReal,
  motivoReclasificable,
  NOTA_RECLASIFICADA,
  NOTA_RECLASIFICADA_SIN_ALERTA,
  MOTIVO_ALERTA_TEXTO,
  RECLASIFICAR_VENTANA_MS,
  canalSocialPhp,
  canalDerivable,
  telefonoDerivacion,
  supabaseDerivacionStore,
  type DerivacionStore,
} from './derivacion-auto'
import type { Clasificacion, ClasificadorDerivacion, ResultadoPeru } from './derivacion-clasificar'

const ENV = { url: 'https://xlr8.test/derivar.php', secret: 's3cr3t', linea: 'LINEA_TEST' }

/** Hora de Lima (UTC-5, sin horario de verano). 2026-11-02 es lunes. */
function lima(isoLocal: string): Date {
  return new Date(`${isoLocal}:00-05:00`)
}

const DENTRO = lima('2026-11-02T10:00')

/** Lista de modo prueba explícita para los tests que verifican el filtro. */
const PRUEBA: readonly string[] = ['51926843129', '926843129']

function makeStore(over: Partial<DerivacionStore> = {}, phone = '+51 926 843 129') {
  let claimed = false
  const queue = new Map<string, { at: Date; agente: string | null }>()
  const notas = new Map<string, string[]>()
  const store: DerivacionStore = {
    loadConversation: vi.fn(async () => ({
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: null,
      status: 'pending',
    })),
    enqueue: vi.fn(async (id: string, at: Date, agente: string | null) => {
      if (claimed || queue.has(id)) return false
      queue.set(id, { at, agente })
      return true
    }),
    requeue: vi.fn(async (id: string, at: Date, agente: string | null) => {
      claimed = false
      queue.set(id, { at, agente })
      return true
    }),
    hasPendingQueue: vi.fn(async (exclude: string) => [...queue.keys()].some((id) => id !== exclude)),
    saveClasificacion: vi.fn(async () => undefined),
    listQueue: vi.fn(async (limit: number) =>
      [...queue.entries()]
        .sort((a, b) => a[1].at.getTime() - b[1].at.getTime())
        .slice(0, limit)
        .map(([id, { at }]) => ({ id, at })),
    ),
    dequeue: vi.fn(async (id: string) => {
      const item = queue.get(id)
      if (!item) return null
      queue.delete(id)
      return { agente: item.agente }
    }),
    loadContact: vi.fn(async () => ({ phone, name: 'Ana' })),
    claim: vi.fn(async () => {
      if (claimed) return false
      claimed = true
      return true
    }),
    loadAdId: vi.fn(async () => '120210000000001'),
    findAgentByXlr8: vi.fn(async (_acc: string, id: number) => (id === 42 ? 'user-42' : null)),
    assign: vi.fn(async () => true),
    // Como el store real: no repite una línea que ya está en la nota.
    appendNote: vi.fn(async (id: string, line: string) => {
      const actual = notas.get(id) ?? []
      if (!actual.includes(line)) notas.set(id, [...actual, line])
    }),
    ...over,
  }
  return Object.assign(store, { notas, colaIds: async () => (await store.listQueue(100)).map((c) => c.id) })
}

function okFetch(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }))
}

describe('número de prueba', () => {
  it('normaliza a 9 dígitos sin el 51', () => {
    expect(celularNueveDigitos('+51 926-843-129')).toBe('926843129')
    expect(celularNueveDigitos('926843129')).toBe('926843129')
    expect(celularNueveDigitos('')).toBeNull()
    expect(celularNueveDigitos('+1 202 555 0100')).toBeNull()
  })

  it('solo deja pasar los NUMEROS_PRUEBA', () => {
    // Lista vacía: cualquier celular pasa.
    expect(NUMEROS_PRUEBA).toEqual([])
    expect(debeDerivarCelular('51999888777')).toBe(true)
    expect(debeDerivarCelular('+1 202 555 0100')).toBe(true)
    expect(debeDerivarCelular(null)).toBe(false)
    expect(debeDerivarCelular('')).toBe(false)
    // Con una lista explícita sigue filtrando.
    const lista = ['51926843129', '926843129']
    expect(debeDerivarCelular('51926843129', lista)).toBe(true)
    expect(debeDerivarCelular('926843129', lista)).toBe(true)
    expect(debeDerivarCelular('+51 926 843 129', lista)).toBe(true)
    expect(debeDerivarCelular('51999888777', lista)).toBe(false)
    expect(debeDerivarCelular(null, lista)).toBe(false)
  })

  it('otro número no reclama ni llama al PHP', async () => {
    const store = makeStore({}, '51999888777')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: PRUEBA })).toBe('no_es_prueba')
    expect(store.claim).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('no deriva TikTok ni canales desconocidos', async () => {
    for (const channel of ['tiktok', 'fax']) {
      const store = makeStore({
        loadConversation: vi.fn(async () => ({ account_id: 'acc-1', channel, contact_id: 'ct-1' })),
      })
      const fetchFn = okFetch({ ok: true, asesor_id: 42 })
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('no_whatsapp')
      expect(fetchFn).not.toHaveBeenCalled()
    }
  })

  it('Instagram sin celular escrito no se deriva (sin_celular), aunque haya `phone`', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({ account_id: 'acc-1', channel: 'instagram', contact_id: 'ct-1' })),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('sin_celular')
    expect(store.claim).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('sin variables de entorno', () => {
  it('no hace nada si falta la URL o el secreto', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: { secret: 'x' }, fetchFn, now: DENTRO })).toBe('sin_env')
    expect(await derivarAuto('conv-1', { store, env: { url: 'https://x', secret: ' ' }, fetchFn, now: DENTRO })).toBe('sin_env')
    expect(store.loadConversation).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('idempotencia', () => {
  it('llama al PHP una sola vez por conversación', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('ya_derivada')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('si el PHP falla vuelve a la cola y se reintenta siempre', async () => {
    reiniciarReintentosPhp()
    const store = makeStore()
    const fetchFn = vi.fn(async (): Promise<Response> => {
      throw new Error('timeout')
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('reintento_php')
    expect(await store.colaIds()).toEqual(['conv-1'])
    expect(store.assign).not.toHaveBeenCalled()
    // Sigue fallando: nunca sale de la cola ni deja la nota de "a mano".
    for (let i = 1; i < 30; i++) {
      await store.dequeue('conv-1')
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { desdeCola: { at: DENTRO } })).toBe('reintento_php')
    }
    expect(store.notas.get('conv-1') ?? []).not.toContain(NOTA_ERROR_PHP)
    expect(await store.colaIds()).toEqual(['conv-1'])
    err.mockRestore()
  })

  it('respuesta sin motivo o página de login: vuelve a la cola', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const fetchFn of [
      okFetch({ ok: false }),
      vi.fn(async () => new Response('<html>login</html>', { status: 200 })),
      okFetch({ ok: false, motivo: 'no_autorizado' }),
    ]) {
      const store = makeStore()
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('reintento_php')
      expect(await store.colaIds()).toEqual(['conv-1'])
      expect(store.assign).not.toHaveBeenCalled()
    }
    err.mockRestore()
  })

  it('HTTP 520 del XLR8: reintenta y luego deriva', async () => {
    reiniciarReintentosPhp()
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const caido = vi.fn(async () => new Response('<html>520</html>', { status: 520 }))
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn: caido, now: DENTRO })).toBe('reintento_php')
    await store.dequeue('conv-1')
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { desdeCola: { at: DENTRO } })).toBe('asignada')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    err.mockRestore()
  })
})

describe('llamada y mapeo de asesor', () => {
  it('envía el payload y asigna al perfil con ese xlr8_user_id', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: '42', asesor_nombre: 'Luis Pérez' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(ENV.url)
    const headers = init.headers as Record<string, string>
    expect(headers['X-Derivar-Secret']).toBe('s3cr3t')
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['User-Agent']).toBe('wacrm/1.0')
    expect(JSON.parse(init.body as string)).toEqual({
      linea: 'LINEA_TEST',
      celular: '926843129',
      nombre: 'Ana',
      codigo_anuncio: '120210000000001',
      conversation_id: 'conv-1',
      destino: 'ASESOR',
      motivo_atc: '',
      historico: false,
      origen_google: '',
      espera_desde: '2026-11-02T15:00:00.000Z',
    })
    expect(store.findAgentByXlr8).toHaveBeenCalledWith('acc-1', 42)
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', 'Derivado automáticamente a Luis Pérez (XLR8)')
  })

  it('sin perfil con ese ID deja la conversación sin asignar', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchFn = okFetch({ ok: true, asesor_id: 7, asesor_nombre: 'Rosa' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('sin_usuario')
    expect(store.assign).not.toHaveBeenCalled()
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', expect.stringContaining('queda sin asignar'))
    err.mockRestore()
  })

  it('duplicado con asesor_id asigna igual', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: false, motivo: 'duplicado', asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('alerta_atc: no asigna, deja nota y no vuelve a la cola', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc', asesor_id: 42, asesor_nombre: 'Luis', fecha_registro: '01/09/2026' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('alerta_atc')
    expect(store.assign).not.toHaveBeenCalled()
    expect(store.requeue).not.toHaveBeenCalled()
    expect(store.notas.get('conv-1')?.[0]).toContain('Alerta para ATC: cliente de Luis (último registro el 01/09/2026)')
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('ya_derivada')
  })

  it('ok:false del PHP (otro motivo) no asigna ni vuelve a la cola', async () => {
    for (const motivo of ['sin_celular', 'fuera_de_prueba', 'duplicado']) {
      const store = makeStore()
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const fetchFn = okFetch({ ok: false, motivo })
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('rechazada')
      expect(store.findAgentByXlr8).not.toHaveBeenCalled()
      expect(store.assign).not.toHaveBeenCalled()
      expect(store.requeue).not.toHaveBeenCalled()
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('ya_derivada')
      err.mockRestore()
    }
  })
})

describe('HORARIO_DERIVACION', () => {
  it('lunes a jueves 08:00–17:00 sin el almuerzo 12:45–14:00', () => {
    expect(dentroDeHorario(lima('2026-11-02T07:59'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-02T08:00'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-02T12:44'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-02T12:45'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-02T13:59'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-02T14:00'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-02T16:59'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-02T17:00'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-05T17:00'))).toBe(false) // jueves
  })

  it('viernes 08:00–17:30', () => {
    expect(dentroDeHorario(lima('2026-11-06T12:45'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-06T17:29'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-06T17:30'))).toBe(false)
  })

  it('sábado 08:00–12:30', () => {
    expect(dentroDeHorario(lima('2026-11-07T07:59'))).toBe(false)
    expect(dentroDeHorario(lima('2026-11-07T08:00'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-07T12:29'))).toBe(true)
    expect(dentroDeHorario(lima('2026-11-07T12:30'))).toBe(false)
  })

  it('feriado como domingo solo con FERIADOS_PAUSAN_DERIVACION=1', () => {
    // 2026-12-08 (martes) es feriado.
    expect(dentroDeHorario(lima('2026-12-08T10:00'))).toBe(true)
    vi.stubEnv('FERIADOS_PAUSAN_DERIVACION', '1')
    expect(dentroDeHorario(lima('2026-12-08T10:00'))).toBe(false)
    expect(dentroDeHorario(lima('2026-12-10T10:00'))).toBe(true)
    vi.unstubAllEnvs()
    const conFeriado = { ...HORARIO_DERIVACION, esFeriado: (f: string) => f === '2026-11-02' }
    expect(dentroDeHorario(lima('2026-11-02T10:00'), conFeriado)).toBe(false)
  })

  it('domingo nunca', () => {
    for (const h of ['00:00', '08:00', '10:00', '15:00', '20:00']) {
      expect(dentroDeHorario(lima('2026-11-08T' + h))).toBe(false)
    }
  })

  it('usa la hora de Lima aunque el servidor esté en UTC', () => {
    // 13:00 UTC = 08:00 Lima (lunes)
    expect(dentroDeHorario(new Date('2026-11-02T13:00:00Z'))).toBe(true)
    expect(dentroDeHorario(new Date('2026-11-02T12:59:00Z'))).toBe(false)
  })
})

describe('interruptor DERIVACION_SIN_HORARIO', () => {
  it('solo se activa con "true" (trim, minúsculas)', () => {
    expect(derivacionSinHorario('true')).toBe(true)
    expect(derivacionSinHorario('  TRUE ')).toBe(true)
    for (const v of [undefined, '', 'false', '1', 'si']) expect(derivacionSinHorario(v)).toBe(false)
  })

  it('horarioAbierto: activo siempre abre; si no, delega en dentroDeHorario', () => {
    const domingo = lima('2026-11-08T20:00')
    expect(horarioAbierto(domingo, undefined, true)).toBe(true)
    expect(horarioAbierto(domingo, undefined, false)).toBe(false)
    expect(horarioAbierto(DENTRO, undefined, false)).toBe(true)
  })

  it('con la variable activa no encola: deriva fuera de horario', async () => {
    vi.stubEnv('DERIVACION_SIN_HORARIO', 'true')
    try {
      const store = makeStore()
      const fetchFn = okFetch({ ok: true, asesor_id: 42 })
      await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-08T20:00') })
      expect(store.enqueue).not.toHaveBeenCalled()
      expect(fetchFn).toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('fuera de horario', () => {
  it('deja la conversación en cola, sin llamar al PHP, con la nota', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const now = lima('2026-11-08T20:00')
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now })).toBe('en_cola')
    expect(store.enqueue).toHaveBeenCalledWith('conv-1', now, null)
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', NOTA_EN_COLA)
    expect(NOTA_EN_COLA).toBe('Se derivará automáticamente al abrir el horario')
    expect(store.claim).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    // Un segundo traspaso no la duplica.
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now })).toBe('ya_en_cola')
  })

  it('el número que no es de prueba no entra en la cola', async () => {
    const store = makeStore({}, '51999888777')
    const now = lima('2026-11-08T20:00')
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn: okFetch({}), now, numerosPrueba: PRUEBA })).toBe('no_es_prueba')
    expect(store.enqueue).not.toHaveBeenCalled()
  })

  it('sin XLR8_LINEA no deriva ni encola, y lo registra', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const linea of [undefined, '  ']) {
      const env = { url: ENV.url, secret: ENV.secret, linea }
      expect(await derivarAuto('conv-1', { store, env, fetchFn, now: DENTRO })).toBe('sin_linea')
    }
    expect(err).toHaveBeenCalledWith('[derivacion-auto]', expect.stringContaining('XLR8_LINEA'), expect.anything())
    expect(store.loadConversation).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('cola de derivación', () => {
  it('antesDeDerivar (plantilla) corre antes de llamar al PHP', async () => {
    const store = makeStore()
    await store.enqueue('conv-1', lima('2026-11-15T17:00'), null)
    const orden: string[] = []
    const fetchFn = vi.fn(async () => {
      orden.push('php')
      return new Response(JSON.stringify({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const antesDeDerivar = vi.fn(async () => {
      orden.push('plantilla')
    })
    const r = await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-17T10:00'), antesDeDerivar })
    expect(r.derivadas).toBe(1)
    expect(antesDeDerivar).toHaveBeenCalledWith('conv-1')
    expect(orden).toEqual(['plantilla', 'php'])
  })

  it('barrido: encola los chats sin asesor que nunca entraron a la cola', async () => {
    const store = makeStore()
    const viejo = lima('2026-11-14T19:04')
    store.listSinCola = vi.fn(async () => [{ id: 'conv-1', at: viejo }])
    expect(await barrerSinCola(store, lima('2026-11-17T10:00'))).toBe(1)
    // Abiertos con la IA: solo los quietos hace 2 h o más.
    expect(store.listSinCola).toHaveBeenCalledWith(expect.any(Date), 100, lima('2026-11-17T08:00'))
    expect(store.enqueue).toHaveBeenCalledWith('conv-1', viejo, null)
    expect(await store.colaIds()).toEqual(['conv-1'])
    // Ya en cola: no se duplica.
    expect(await barrerSinCola(store, lima('2026-11-17T10:10'))).toBe(0)
  })

  it('domingo 20:00 espera y se deriva el lunes a las 08:00', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-08T20:00') })

    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T07:59') })).toEqual({
      derivadas: 0,
      descartadas: 0,
      enEspera: 0,
    })
    expect(store.listQueue).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()

    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T08:00') })).toEqual({
      derivadas: 1,
      descartadas: 0,
      enEspera: 0,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(await store.colaIds()).toEqual([])
  })

  it('excepción tras reclamar: vuelve a la cola con su asesor y luego se deriva', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const base = store.loadConversation
    store.loadConversation = vi.fn(async (id: string) => {
      const c = await base(id)
      return c ? { ...c, assigned_agent_id: 'user-9' } : c
    })
    const original = store.findAgentByXlr8
    store.findAgentByXlr8 = vi.fn(async () => {
      throw new Error('boom')
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-09T09:00') })).toBe('reintento_php')
    expect(await store.colaIds()).toEqual(['conv-1'])
    store.findAgentByXlr8 = original
    const r = await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T09:01') })
    expect(r.descartadas).toBe(0)
    expect(r.derivadas).toBe(1)
    err.mockRestore()
  })

  it('asesor_ausente: espera a su asesor al final de la cola sin frenar al siguiente', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store.enqueue('suyo', lima('2026-11-09T07:00'), null)
    await store.enqueue('normal', lima('2026-11-09T07:30'), null)
    let n = 0
    const fetchFn = vi.fn(async () => {
      n++
      return new Response(
        JSON.stringify(
          n === 1
            ? { ok: false, motivo: 'asesor_ausente', asesor_id: 42, asesor_nombre: 'Miguel' }
            : { ok: true, asesor_id: 42, asesor_nombre: 'Luis' },
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    const r = await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T09:00') })
    expect(r.derivadas).toBe(1)
    expect(store.assign).toHaveBeenCalledTimes(1)
    expect(store.assign).toHaveBeenCalledWith('normal', 'user-42')
    expect(await store.colaIds()).toEqual(['suyo'])
    expect(store.notas.get('suyo')?.join(' ')).toContain('En espera de su asesor Miguel')
    err.mockRestore()
  })

  it('sin_atc vuelve al final y no frena al siguiente en la misma pasada', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store.enqueue('atc', lima('2026-11-09T07:00'), null)
    await store.enqueue('normal', lima('2026-11-09T07:30'), null)
    let n = 0
    const fetchFn = vi.fn(async () => {
      n++
      return new Response(
        JSON.stringify(n === 1 ? { ok: false, motivo: 'sin_atc' } : { ok: true, asesor_id: 42, asesor_nombre: 'Luis' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    const r = await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T09:00') })
    expect(r.derivadas).toBe(1)
    expect(store.assign).toHaveBeenCalledWith('normal', 'user-42')
    expect(await store.colaIds()).toEqual(['atc'])
    err.mockRestore()
  })

  it('13:20 espera y se deriva a las 14:00', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-03T13:20') })).toBe('en_cola')
    await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-03T13:59') })
    expect(fetchFn).not.toHaveBeenCalled()
    await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-03T14:00') })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('procesa la más antigua primero', async () => {
    const store = makeStore({ claim: vi.fn(async () => true) })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await store.enqueue('nueva', lima('2026-11-08T21:00'), null)
    await store.enqueue('antigua', lima('2026-11-08T19:00'), null)
    await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-09T08:00') })
    const ids = (fetchFn.mock.calls as unknown as [string, RequestInit][]).map(
      ([, init]) => JSON.parse(init.body as string).conversation_id,
    )
    expect(ids).toEqual(['antigua', 'nueva'])
  })

  it('es idempotente: una conversación ya sacada de la cola no se deriva de nuevo', async () => {
    const store = makeStore({ dequeue: vi.fn(async () => null) })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await store.enqueue('conv-1', lima('2026-11-08T20:00'), null)
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })).toEqual({
      derivadas: 0,
      descartadas: 0,
      enEspera: 0,
    })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('asignada por el propio traspaso (mismo asesor que al encolar) se deriva igual', async () => {
    const conv = {
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: 'user-7',
      status: 'pending',
    }
    const store = makeStore({ loadConversation: vi.fn(async () => conv) })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-08T20:00') })).toBe('en_cola')
    expect(store.enqueue).toHaveBeenCalledWith('conv-1', expect.any(Date), 'user-7')
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })).toEqual({
      derivadas: 1,
      descartadas: 0,
      enEspera: 0,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('si el asesor cambió después de encolar, sale de la cola sin derivar', async () => {
    const conv = {
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: 'user-7' as string | null,
      status: 'pending',
    }
    const store = makeStore({ loadConversation: vi.fn(async () => conv) })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-08T20:00') })
    conv.assigned_agent_id = 'user-9' // otro asesor la tomó en el CRM
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })).toEqual({
      derivadas: 0,
      descartadas: 1,
      enEspera: 0,
    })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('si un asesor ya la tomó, sale de la cola sin derivar', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: 'user-9',
        status: 'open',
      })),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await store.enqueue('conv-1', lima('2026-11-08T20:00'), null)
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })).toEqual({
      derivadas: 0,
      descartadas: 1,
      enEspera: 0,
    })
    expect(fetchFn).not.toHaveBeenCalled()
    expect(await store.colaIds()).toEqual([])
  })

  it('si ya no está pending/open, sale de la cola sin derivar', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: null,
        status: 'closed',
      })),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await store.enqueue('conv-1', lima('2026-11-08T20:00'), null)
    expect((await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })).descartadas).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sin XLR8_LINEA la cola queda intacta', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store.enqueue('conv-1', lima('2026-11-08T20:00'), null)
    const env = { url: ENV.url, secret: ENV.secret }
    await procesarColaDerivacion({ store, env, fetchFn: okFetch({}), now: DENTRO })
    expect(store.dequeue).not.toHaveBeenCalled()
    expect(await store.colaIds()).toEqual(['conv-1'])
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('clasificación lead / ATC', () => {
  function bodyDe(fetchFn: ReturnType<typeof okFetch>) {
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    return JSON.parse(init.body as string) as Record<string, unknown>
  }
  const fijo = (c: Clasificacion) => vi.fn<ClasificadorDerivacion>(async () => c)

  it('lead → destino ASESOR y la nota de siempre', async () => {
    const store = makeStore()
    const clasificar = fijo({ tipo: 'lead', motivo: '' })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar })).toBe('asignada')
    expect(clasificar).toHaveBeenCalledWith({ accountId: 'acc-1', conversationId: 'conv-1', numeroExtranjero: false })
    expect(bodyDe(fetchFn)).toMatchObject({ destino: 'ASESOR', motivo_atc: '' })
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', 'Derivado automáticamente a Luis (XLR8)')
  })

  it('origenGoogle: lee el primer mensaje del cliente', () => {
    expect(origenGoogle('Te escribo desde Google')).toBe('Seo')
    expect(origenGoogle('Hola, le escribo desde su página de Google https://sagama-retail.com/')).toBe('Seo')
    expect(origenGoogle('Hola, vi su anuncio de Google')).toBe('Anuncio')
    expect(origenGoogle('Quiero visitar la planta de producción')).toBe('')
    expect(origenGoogle(null)).toBe('')
  })

  it('origenTiktok: lee el primer mensaje; el anuncio de Meta y Google mandan', () => {
    expect(origenTiktok('Vi sus videos en Tiktok, quisiera información ¿Podrían asesorarme ?')).toBe(true)
    expect(origenTiktok('Los vi en TIK TOK')).toBe(true)
    expect(origenTiktok('vengo de tik-tok')).toBe(true)
    expect(origenTiktok('Hola, quiero una cocina')).toBe(false)
    expect(origenTiktok(null)).toBe(false)
    expect(origenTiktok('Vi su TikTok', '120244237692080013')).toBe(false)
    expect(origenTiktok('Vi su anuncio de Google y TikTok')).toBe(false)
  })

  it('cliente que viene de TikTok → el PHP recibe origen_tiktok; los demás no', async () => {
    const enviar = async (mensaje: string) => {
      const store = makeStore({ loadPrimerMensaje: vi.fn().mockResolvedValue(mensaje), loadAdId: vi.fn().mockResolvedValue('') })
      const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
      await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar: fijo({ tipo: 'lead', motivo: '' }) })
      return bodyDe(fetchFn)
    }
    expect(await enviar('Vi sus videos en Tiktok')).toMatchObject({ origen_tiktok: true, codigo_anuncio: '', origen_google: '' })
    expect(await enviar('Hola')).not.toHaveProperty('origen_tiktok')
  })

  it('busca trabajo → destino ATC con el motivo legible', async () => {
    const store = makeStore()
    const clasificar = fijo({ tipo: 'atc', motivo: 'trabajo' })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Atención al cliente' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar })).toBe('asignada')
    expect(bodyDe(fetchFn)).toMatchObject({ destino: 'ATC', motivo_atc: 'Busca trabajo' })
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', 'Derivado automáticamente a ATC (Busca trabajo)')
  })

  it('número extranjero pidiendo para Perú → lead (lo decide la IA)', async () => {
    const store = makeStore()
    // La IA recibe numeroExtranjero=true como contexto y responde lead.
    const clasificar = fijo({ tipo: 'lead', motivo: '' })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar })
    expect(bodyDe(fetchFn)).toMatchObject({ destino: 'ASESOR', motivo_atc: '' })
    expect(esNumeroExtranjero('+1 202 555 0100')).toBe(true)
    expect(esNumeroExtranjero('+51 926 843 129')).toBe(false)
    expect(esNumeroExtranjero('926843129')).toBe(false)
  })

  it('IA caída con número peruano → lead a un asesor, sin alerta ni ATC y sin guardar', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => {
      throw new Error('insufficient_quota')
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar })).toBe('asignada')
    const body = bodyDe(fetchFn)
    expect(body).toMatchObject({ destino: 'ASESOR', motivo_atc: '' })
    expect(body.alerta).toBeUndefined()
    expect(store.saveClasificacion).not.toHaveBeenCalled()
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', 'Derivado automáticamente a Luis (XLR8)')
    expect(err).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('clasificación'), 'insufficient_quota', expect.anything())
    err.mockRestore()
  })

  it('fuera de horario no clasifica (lo hace la cola al derivar)', async () => {
    const store = makeStore()
    const clasificar = fijo({ tipo: 'atc', motivo: 'spam' })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-02T20:00'), clasificar })).toBe('en_cola')
    expect(clasificar).not.toHaveBeenCalled()
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-03T08:00'), clasificar })).toEqual({
      derivadas: 1,
      descartadas: 0,
      enEspera: 0,
    })
    expect(bodyDe(fetchFn)).toMatchObject({ destino: 'ATC', motivo_atc: 'Spam' })
  })
})

describe('número extranjero', () => {
  it('se envía al PHP con todos sus dígitos internacionales, sin el +', () => {
    expect(celularDerivacion('+51 926 843 129')).toBe('926843129')
    expect(celularDerivacion('+1 202 555 0100')).toBe('12025550100')
    expect(celularDerivacion('+34 612 345 678')).toBe('34612345678')
    expect(celularDerivacion('12345678')).toBeNull()
    expect(celularDerivacion('1234567890123456')).toBeNull()
  })

  it('se deriva: la IA recibe extranjero=sí y, si confirma Perú, va como lead', async () => {
    const store = makeStore({}, '+1 202 555 0100')
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, verificarPeru, numerosPrueba: ['12025550100'] }
    expect(await derivarAuto('conv-1', deps)).toBe('asignada')
    expect(store.saveClasificacion).toHaveBeenCalledWith('conv-1', { tipo: 'lead', motivo: '', peru: true })
    expect(clasificar).toHaveBeenCalledWith({ accountId: 'acc-1', conversationId: 'conv-1', numeroExtranjero: true })
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ celular: '12025550100', destino: 'ASESOR', motivo_atc: '' })
  })

  it('lead sin confirmar Perú con OpenAI respondiendo: lead ATC normal, sin alerta', async () => {
    for (const resultado of ['no_claro', 'fuera_de_peru'] as const) {
      const marcarAlertaExtranjero = vi.fn(async () => undefined)
      const marcarAtcExtranjero = vi.fn(async () => undefined)
      const store = makeStore({ marcarAlertaExtranjero, marcarAtcExtranjero }, '+1 202 555 0100')
      const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
      const verificarPeru = vi.fn(async () => resultado)
      const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
      const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, verificarPeru, numerosPrueba: ['12025550100'] }
      expect(await derivarAuto('conv-1', deps)).toBe('asignada')
      const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
      const body = JSON.parse(init.body as string) as Record<string, unknown>
      expect(body).toMatchObject({ destino: 'ATC' })
      expect(body.alerta).toBeUndefined()
      expect(marcarAlertaExtranjero).not.toHaveBeenCalled()
      expect(marcarAtcExtranjero).toHaveBeenCalledWith('conv-1', 'user-42')
    }
  })

  it('verificador caído (OpenAI no responde): alerta para la ATC y queda marcado', async () => {
    for (const verificarPeru of [vi.fn(async () => 'error' as const), vi.fn(async (): Promise<ResultadoPeru> => { throw new Error('x') }), undefined]) {
      const marcarAlertaExtranjero = vi.fn(async () => undefined)
      const store = makeStore({ marcarAlertaExtranjero }, '+1 202 555 0100')
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
      const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc' })
      const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, verificarPeru, numerosPrueba: ['12025550100'] }
      expect(await derivarAuto('conv-1', deps)).toBe('alerta_atc')
      const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
      expect(JSON.parse(init.body as string)).toMatchObject({ destino: 'ATC', alerta: 'extranjero' })
      expect(marcarAlertaExtranjero).toHaveBeenCalledWith('conv-1')
      expect(store.assign).not.toHaveBeenCalled()
      expect(store.appendNote).toHaveBeenCalledWith('conv-1', notaAlertaXlr9('extranjero'))
      err.mockRestore()
    }
  })

  it('dijo que no está en Perú: lead ATC normal sin volver a llamar a OpenAI', async () => {
    const store = makeStore({}, '+507 6123 4567')
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
    const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, numerosPrueba: ['50761234567'] }
    expect(await derivarExtranjeroFueraDePeru('conv-1', deps)).toBe('asignada')
    expect(store.saveClasificacion).toHaveBeenCalledWith('conv-1', { tipo: 'atc', motivo: 'extranjero' })
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body).toMatchObject({ destino: 'ATC' })
    expect(body.alerta).toBeUndefined()
  })

  it('dijo que no está en Perú con una alerta pendiente: la reabre como ATC; ya derivado de otra forma, no aplica', async () => {
    const reabrirAlertaExtranjeroComoAtc = vi.fn(async () => true)
    const enAlerta = makeStore({ reabrirAlertaExtranjeroComoAtc }, '+507 6123 4567')
    vi.mocked(enAlerta.loadConversation)
      .mockResolvedValueOnce({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: null, status: 'pending', derivado_auto_at: '2026-12-01T15:00:00Z', derivacion_clasificacion: { tipo: 'atc', motivo: 'extranjero', alerta: true } })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
    expect(await derivarExtranjeroFueraDePeru('conv-1', { store: enAlerta, env: ENV, fetchFn, now: DENTRO, clasificar, numerosPrueba: ['50761234567'] })).toBe('asignada')
    expect(reabrirAlertaExtranjeroComoAtc).toHaveBeenCalledWith('conv-1')

    const derivado = makeStore({ reabrirAlertaExtranjeroComoAtc: vi.fn(async () => true) }, '+507 6123 4567')
    vi.mocked(derivado.loadConversation)
      .mockResolvedValueOnce({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: 'user-42', status: 'open', derivado_auto_at: '2026-12-01T15:00:00Z', derivacion_clasificacion: { tipo: 'lead', motivo: '' } })
    const sinFetch = okFetch({ ok: true })
    expect(await derivarExtranjeroFueraDePeru('conv-1', { store: derivado, env: ENV, fetchFn: sinFetch, now: DENTRO, numerosPrueba: ['50761234567'] })).toBe('no_aplica')
    expect(sinFetch).not.toHaveBeenCalled()
  })

  it('extranjero con IA caída: alerta extranjero sin llamar al verificador', async () => {
    const store = makeStore({}, '+1 202 555 0100')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => {
      throw new Error('insufficient_quota')
    })
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc' })
    const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, verificarPeru, numerosPrueba: ['12025550100'] }
    expect(await derivarAuto('conv-1', deps)).toBe('alerta_atc')
    expect(verificarPeru).not.toHaveBeenCalled()
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ destino: 'ATC', alerta: 'extranjero' })
    err.mockRestore()
  })

  it('extranjero que busca trabajo: va al usuario ATC sin verificar Perú', async () => {
    const store = makeStore({}, '+1 202 555 0100')
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'atc', motivo: 'trabajo' }))
    const verificarPeru = vi.fn(async () => 'no_claro' as const)
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
    const deps = { store, env: ENV, fetchFn, now: DENTRO, clasificar, verificarPeru, numerosPrueba: ['12025550100'] }
    expect(await derivarAuto('conv-1', deps)).toBe('asignada')
    expect(verificarPeru).not.toHaveBeenCalled()
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(body).toMatchObject({ destino: 'ATC', motivo_atc: 'Busca trabajo' })
    expect(body.alerta).toBeUndefined()
  })

  it('con menos de 9 dígitos queda sin_celular', async () => {
    const store = makeStore({}, '+1 555 0100')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['15550100'] })).toBe('sin_celular')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('el modo prueba sigue cerrado a otros números extranjeros', async () => {
    const store = makeStore({}, '+1 202 555 0100')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: PRUEBA })).toBe('no_es_prueba')
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('cupo lleno (en_espera)', () => {
  const conv = (over: Record<string, unknown> = {}) => ({
    account_id: 'acc-1',
    channel: 'whatsapp',
    contact_id: 'ct-1',
    assigned_agent_id: null,
    status: 'pending',
    ...over,
  })

  it('traspaso en vivo con sin_asesor: deshace el reclamo y entra a la cola con now', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: false, motivo: 'sin_asesor' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('en_espera')
    expect(store.requeue).toHaveBeenCalledWith('conv-1', DENTRO, null)
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', NOTA_EN_ESPERA)
    expect(NOTA_EN_ESPERA).toBe('En espera: todos los asesores tienen el cupo lleno')
    expect(store.assign).not.toHaveBeenCalled()
    expect(await store.colaIds()).toEqual(['conv-1'])
  })

  it('HTTP 503 (ocupado) también vuelve a la cola, con o sin JSON', async () => {
    for (const fetchFn of [
      okFetch({ ok: false, motivo: 'ocupado' }, 503),
      vi.fn(async () => new Response('Service Unavailable', { status: 503 })),
    ]) {
      const store = makeStore()
      expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('en_espera')
      expect(await store.colaIds()).toEqual(['conv-1'])
    }
  })

  it('HTTP 429 con cuerpo HTML (límite del hosting) vuelve a la cola y no queda reclamada', async () => {
    const store = makeStore()
    const fetchFn = vi.fn(
      async () =>
        new Response('<html><body><h1>429 Too Many Requests</h1></body></html>', {
          status: 429,
          headers: { 'Content-Type': 'text/html' },
        }),
    )
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('en_espera')
    expect(store.requeue).toHaveBeenCalledWith('conv-1', DENTRO, null)
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', NOTA_EN_ESPERA)
    expect(store.assign).not.toHaveBeenCalled()
    expect(await store.colaIds()).toEqual(['conv-1'])
  })

  it('HTTP 429 desde la cola: conserva su hora, nota una sola vez y corta la pasada', async () => {
    const store = makeStore()
    const llegada = lima('2026-11-02T07:30')
    await store.enqueue('conv-1', llegada, null)
    await store.enqueue('conv-2', lima('2026-11-02T07:40'), null)
    const fetchFn = vi.fn(async () => new Response('<html>Too Many Requests</html>', { status: 429 }))
    for (const hora of ['10:00', '10:01']) {
      expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima(`2026-11-02T${hora}`) })).toEqual({
        derivadas: 0,
        descartadas: 0,
        enEspera: 1,
      })
      expect(store.requeue).toHaveBeenLastCalledWith('conv-1', llegada, null)
    }
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(store.notas.get('conv-1')).toEqual([NOTA_EN_ESPERA])
  })

  it('desde la cola vuelve con su hora original y la nota se escribe una sola vez', async () => {
    const store = makeStore()
    const llegada = lima('2026-11-02T07:30')
    await store.enqueue('conv-1', llegada, null)
    const fetchFn = okFetch({ ok: false, motivo: 'sin_asesor' })
    for (const hora of ['10:00', '10:01', '10:02']) {
      expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima(`2026-11-02T${hora}`) })).toEqual({
        derivadas: 0,
        descartadas: 0,
        enEspera: 1,
      })
      expect(store.requeue).toHaveBeenLastCalledWith('conv-1', llegada, null)
    }
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(store.notas.get('conv-1')).toEqual([NOTA_EN_ESPERA])

    // Se libera un cupo: la siguiente pasada la deriva.
    const ok = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn: ok, now: lima('2026-11-02T10:03') })).toEqual({
      derivadas: 1,
      descartadas: 0,
      enEspera: 0,
    })
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(await store.colaIds()).toEqual([])
  })

  it('corta la pasada: no llama al PHP por las siguientes', async () => {
    const store = makeStore({ claim: vi.fn(async () => true) })
    await store.enqueue('a', lima('2026-11-02T07:00'), null)
    await store.enqueue('b', lima('2026-11-02T07:10'), null)
    await store.enqueue('c', lima('2026-11-02T07:20'), null)
    const fetchFn = okFetch({ ok: false, motivo: 'sin_asesor' })
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'lead', motivo: '' }))
    expect(await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO, clasificar })).toEqual({
      derivadas: 0,
      descartadas: 0,
      enEspera: 1,
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(clasificar).toHaveBeenCalledTimes(1)
    expect(await store.colaIds()).toEqual(['a', 'b', 'c'])
  })

  it('reutiliza la clasificación guardada (no vuelve a llamar a la IA)', async () => {
    const guardada: { valor: unknown } = { valor: null }
    const store = makeStore({
      loadConversation: vi.fn(async () => conv({ derivacion_clasificacion: guardada.valor })),
      saveClasificacion: vi.fn(async (_id: string, c: Clasificacion) => {
        guardada.valor = c
      }),
    })
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'atc', motivo: 'proveedor' }))
    const lleno = okFetch({ ok: false, motivo: 'sin_asesor' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn: lleno, now: DENTRO, clasificar })).toBe('en_espera')
    expect(store.saveClasificacion).toHaveBeenCalledWith('conv-1', { tipo: 'atc', motivo: 'proveedor' })

    const ok = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
    await procesarColaDerivacion({ store, env: ENV, fetchFn: ok, now: lima('2026-11-02T10:01'), clasificar })
    expect(clasificar).toHaveBeenCalledTimes(1)
    const [, init] = ok.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ destino: 'ATC', motivo_atc: 'Proveedor' })
  })

  it('si la IA falla no guarda la clasificación (se reintenta clasificar)', async () => {
    const store = makeStore()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => {
      throw new Error('timeout')
    })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn: okFetch({ ok: true, asesor_id: 42 }), now: DENTRO, clasificar })
    expect(store.saveClasificacion).not.toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('orden estricto', () => {
  it('con cola no vacía, el traspaso en vivo entra a la cola con now y no llama al PHP', async () => {
    const store = makeStore({ claim: vi.fn(async () => true) })
    await store.enqueue('antigua', lima('2026-11-02T07:00'), null)
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('nueva', { store, env: ENV, fetchFn, now: DENTRO })).toBe('en_cola')
    expect(store.enqueue).toHaveBeenLastCalledWith('nueva', DENTRO, null)
    expect(store.appendNote).toHaveBeenCalledWith('nueva', NOTA_EN_TURNO)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(await store.colaIds()).toEqual(['antigua', 'nueva'])

    await procesarColaDerivacion({ store, env: ENV, fetchFn, now: lima('2026-11-02T10:01') })
    const ids = (fetchFn.mock.calls as unknown as [string, RequestInit][]).map(
      ([, init]) => JSON.parse(init.body as string).conversation_id,
    )
    expect(ids).toEqual(['antigua', 'nueva'])
  })

  it('con la cola vacía se deriva directo como siempre', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(store.hasPendingQueue).toHaveBeenCalledWith('conv-1')
    expect(store.enqueue).not.toHaveBeenCalled()
  })
})

describe('histórico', () => {
  it('derivacion_historica = true envía historico: true al PHP', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: null,
        status: 'pending',
        derivacion_historica: true,
      })),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await store.enqueue('conv-1', lima('2026-11-01T09:00'), null)
    await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ conversation_id: 'conv-1', historico: true })
  })
})

describe('numeroSeDerivara (número que llega tras el traspaso)', () => {
  const env = { url: 'https://x.test/derivar', secret: 's', linea: 'INOX' }
  const prueba = ['51926843129', '926843129']

  it('true: variables configuradas y número permitido por el MODO PRUEBA', () => {
    expect(numeroSeDerivara('51926843129', env, prueba)).toBe(true)
    expect(numeroSeDerivara('+51 926 843 129', env, prueba)).toBe(true)
  })

  it('false: el MODO PRUEBA no permite el número (se reinicia la bienvenida)', () => {
    expect(numeroSeDerivara('51999888777', env, prueba)).toBe(false)
  })

  it('false: faltan DERIVAR_AUTO_URL, DERIVAR_AUTO_SECRET o XLR8_LINEA', () => {
    expect(numeroSeDerivara('51926843129', { ...env, url: '' }, prueba)).toBe(false)
    expect(numeroSeDerivara('51926843129', { ...env, secret: undefined }, prueba)).toBe(false)
    expect(numeroSeDerivara('51926843129', { ...env, linea: ' ' }, prueba)).toBe(false)
  })

  it('false: sin número o con un celular inválido', () => {
    expect(numeroSeDerivara(null, env, prueba)).toBe(false)
    expect(numeroSeDerivara('12345', env, ['12345'])).toBe(false)
  })
})

describe('derivación desde el webhook (soloSinAsesor)', () => {
  it('no toca un chat que ya tiene asesor', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: 'user-7',
        status: 'open',
      })),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { soloSinAsesor: true })).toBe(
      'con_asesor',
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sin asesor deriva normal', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { soloSinAsesor: true })).toBe(
      'asignada',
    )
  })

  it('el perfil "@" (chat sin número) cuenta como sin asesor: deriva y asigna al asesor real', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: 'perfil-arroba',
        status: 'open',
      })),
      esPerfilSinNumero: vi.fn(async (id: string) => id === 'perfil-arroba'),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { soloSinAsesor: true })).toBe(
      'asignada',
    )
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('un asesor real sigue sin tocarse aunque el store sepa de "@"', async () => {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({
        account_id: 'acc-1',
        channel: 'whatsapp',
        contact_id: 'ct-1',
        assigned_agent_id: 'user-7',
        status: 'open',
      })),
      esPerfilSinNumero: vi.fn(async (id: string) => id === 'perfil-arroba'),
    })
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { soloSinAsesor: true })).toBe(
      'con_asesor',
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('conservarNotasDerivacion', () => {
  it('agrega al resumen nuevo las notas de derivación que había', () => {
    const anterior = 'Hola' + '\n' + 'Derivado automáticamente a Luis (XLR8)'
    expect(conservarNotasDerivacion(anterior, 'Resumen del bot')).toBe(
      'Resumen del bot' + '\n' + 'Derivado automáticamente a Luis (XLR8)',
    )
    expect(conservarNotasDerivacion(NOTA_EN_COLA, 'R')).toBe('R' + '\n' + NOTA_EN_COLA)
  })

  it('no repite ni agrega otras líneas', () => {
    expect(conservarNotasDerivacion('Otra cosa', 'R')).toBe('R')
    expect(conservarNotasDerivacion(null, 'R')).toBe('R')
    expect(conservarNotasDerivacion(NOTA_EN_ESPERA, 'R' + '\n' + NOTA_EN_ESPERA)).toBe('R' + '\n' + NOTA_EN_ESPERA)
  })
})

describe('derivacionConfigurada', () => {
  it('true con URL, secreto y línea', () => {
    expect(derivacionConfigurada(ENV)).toBe(true)
  })
  it('false si falta cualquiera', () => {
    expect(derivacionConfigurada({ ...ENV, url: '' })).toBe(false)
    expect(derivacionConfigurada({ ...ENV, secret: undefined })).toBe(false)
    expect(derivacionConfigurada({ ...ENV, linea: ' ' })).toBe(false)
  })
})

describe('cliente con asesor en XLR8 (regla de los 30 días)', () => {
  it('menos de 30 días: chat a su asesor con nota de cliente registrado', async () => {
    const store = makeStore()
    const fetchFn = okFetch({
      ok: false,
      motivo: 'duplicado',
      asesor_id: 42,
      asesor_nombre: 'Pedro',
      fecha_registro: '01/01/2026',
      cliente_de_asesor: true,
    })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(store.notas.get('conv-1')).toEqual(['Cliente ya registrado en XLR8 el 01/01/2026; se mantiene con Pedro'])
  })

  it('30 días o más: lead nuevo para su mismo asesor', async () => {
    const store = makeStore()
    const fetchFn = okFetch({
      ok: true,
      asesor_id: 42,
      asesor_nombre: 'Pedro',
      mismo_asesor: true,
      fecha_registro: '01/01/2026',
    })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(store.notas.get('conv-1')).toEqual([
      'Derivado automáticamente a Pedro (XLR8): su cliente, último registro el 01/01/2026',
    ])
  })

  it('cupo de su asesor lleno: chat asignado ya, lead en cola sin frenar a las demás', async () => {
    const marcar = vi.fn(async () => undefined)
    const store = makeStore({ marcarEsperaAsesor: marcar })
    const fetchFn = okFetch({ ok: false, motivo: 'cupo_asesor', asesor_id: 42, asesor_nombre: 'Pedro' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('espera_asesor')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(marcar).toHaveBeenCalledWith('conv-1', { tipo: 'lead', motivo: '' })
    expect(store.requeue).toHaveBeenCalledWith('conv-1', DENTRO, 'user-42')
    expect(store.notas.get('conv-1')).toEqual([
      'En espera: cliente de Pedro; el lead de XLR8 se registra cuando libere un cupo',
    ])
  })

  it('la cola sigue con las demás cuando una espera a su asesor', async () => {
    const store = makeStore()
    store.loadConversation = vi.fn(async (id: string) => ({
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: id === 'conv-a' ? 'user-42' : null,
      status: 'pending',
    }))
    store.claim = vi.fn(async () => true)
    await store.requeue('conv-a', lima('2026-11-02T08:00'), 'user-42')
    await store.requeue('conv-b', lima('2026-11-02T08:30'), null)
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const id = JSON.parse(String(init?.body)).conversation_id
      const body =
        id === 'conv-a'
          ? { ok: false, motivo: 'cupo_asesor', asesor_id: 42, asesor_nombre: 'Pedro' }
          : { ok: true, asesor_id: 42, asesor_nombre: 'Luis' }
      return new Response(JSON.stringify(body), { status: 200 })
    })
    const r = await procesarColaDerivacion({ store, env: ENV, fetchFn, now: DENTRO })
    expect(r).toEqual({ derivadas: 1, descartadas: 0, enEspera: 1 })
    expect(await store.colaIds()).toEqual(['conv-a'])
  })

  it('las notas nuevas se conservan en un traspaso posterior', () => {
    const anterior = 'Cliente ya registrado en XLR8 el 01/01/2026; se mantiene con Pedro'
    expect(conservarNotasDerivacion(anterior, 'Resumen nuevo')).toBe(`Resumen nuevo\n${anterior}`)
  })
})

describe('extranjero que confirma que es para Perú', () => {
  const EXT = '+39 333 886 6681'
  const conv = (over: Record<string, unknown> = {}) =>
    vi.fn(async () => ({
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: null,
      status: 'open',
      ...over,
    }))
  const lead: Clasificacion = { tipo: 'lead', motivo: '' }

  it('sin asesor y sin confirmar: no deriva', async () => {
    const store = makeStore({ loadConversation: conv() }, EXT)
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const verificarPeru = vi.fn(async () => 'no_claro' as const)
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'sin_confirmar',
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sin asesor y confirma Perú: deriva ya como lead a un asesor', async () => {
    const store = makeStore({ loadConversation: conv() }, EXT)
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Rosa' })
    const clasificar = vi.fn(async () => lead)
    const verificarPeru = vi.fn(async () => 'peru' as const)
    expect(
      await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru, clasificar }),
    ).toBe('asignada')
    expect(store.saveClasificacion).toHaveBeenCalledWith('conv-1', { ...lead, peru: true })
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', NOTA_EXTRANJERO_PERU)
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body.destino).toBe('ASESOR')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('número peruano o con asesor: no aplica y no llama a la IA', async () => {
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const peruano = makeStore({ loadConversation: conv() })
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store: peruano, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    const conAsesor = makeStore({ loadConversation: conv({ assigned_agent_id: 'user-7' }) }, EXT)
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store: conAsesor, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    const yaLead = makeStore({ loadConversation: conv({ derivacion_clasificacion: lead }) }, EXT)
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store: yaLead, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    expect(verificarPeru).not.toHaveBeenCalled()
  })

  it('enviado a ATC por extranjero y luego confirma Perú: se reabre y pasa a un asesor', async () => {
    const marca = { tipo: 'atc', motivo: 'extranjero', atc_user: 'user-atc' }
    const reabrirAtcExtranjero = vi.fn(async () => true)
    const store = makeStore(
      {
        loadConversation: conv({ assigned_agent_id: 'user-atc', derivado_auto_at: '2026-11-24T10:00:00Z', derivacion_clasificacion: marca }),
        reabrirAtcExtranjero,
      },
      EXT,
    )
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Rosa' })
    const verificarPeru = vi.fn(async () => 'peru' as const)
    // Tras reabrir, la conversación guardada ya es lead: no se reclasifica.
    store.loadConversation = vi
      .fn()
      .mockResolvedValueOnce({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: 'user-atc', status: 'open', derivado_auto_at: '2026-11-24T10:00:00Z', derivacion_clasificacion: marca })
      .mockResolvedValue({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: 'user-atc', status: 'open', derivacion_clasificacion: { ...lead, peru: true } })
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'asignada',
    )
    expect(reabrirAtcExtranjero).toHaveBeenCalledWith('conv-1', 'user-atc')
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body.destino).toBe('ASESOR')
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('en ATC pero ya reasignado a mano, o enviado a ATC por otro motivo: no aplica', async () => {
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const marca = { tipo: 'atc', motivo: 'extranjero', atc_user: 'user-atc' }
    const reasignado = makeStore(
      { loadConversation: conv({ assigned_agent_id: 'user-7', derivado_auto_at: 'x', derivacion_clasificacion: marca }) },
      EXT,
    )
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store: reasignado, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    const spam = makeStore(
      { loadConversation: conv({ assigned_agent_id: 'user-atc', derivado_auto_at: 'x', derivacion_clasificacion: { tipo: 'atc', motivo: 'spam' } }) },
      EXT,
    )
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store: spam, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    expect(verificarPeru).not.toHaveBeenCalled()
  })

  it('si el traspaso la reclamó entretanto (ya en ATC), no pisa la marca ni deriva', async () => {
    const marcarLeadSinReclamo = vi.fn(async () => false)
    const store = makeStore({ loadConversation: conv(), marcarLeadSinReclamo }, EXT)
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const verificarPeru = vi.fn(async () => 'peru' as const)
    expect(
      await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru }),
    ).toBe('no_aplica')
    expect(fetchFn).not.toHaveBeenCalled()
    expect(store.saveClasificacion).not.toHaveBeenCalled()
    expect(store.appendNote).not.toHaveBeenCalled()
  })

  it('en ATC pero cerrado: no se reabre', async () => {
    const marca = { tipo: 'atc', motivo: 'extranjero', atc_user: 'user-atc' }
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const store = makeStore(
      { loadConversation: conv({ status: 'closed', assigned_agent_id: 'user-atc', derivado_auto_at: 'x', derivacion_clasificacion: marca }) },
      EXT,
    )
    expect(
      await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru }),
    ).toBe('no_aplica')
    expect(verificarPeru).not.toHaveBeenCalled()
  })

  it('en alerta para la ATC (sin asesor) y luego confirma Perú: se reabre y pasa a un asesor', async () => {
    const marca = { tipo: 'atc', motivo: 'extranjero', alerta: true }
    const reabrirAlertaExtranjero = vi.fn(async () => true)
    const store = makeStore({ reabrirAlertaExtranjero }, EXT)
    store.loadConversation = vi
      .fn()
      .mockResolvedValueOnce({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: null, status: 'open', derivado_auto_at: '2026-11-24T10:00:00Z', derivacion_clasificacion: marca })
      .mockResolvedValue({ account_id: 'acc-1', channel: 'whatsapp', contact_id: 'ct-1', assigned_agent_id: null, status: 'open', derivacion_clasificacion: { ...lead, peru: true } })
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Rosa' })
    const verificarPeru = vi.fn(async () => 'peru' as const)
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'asignada',
    )
    expect(reabrirAlertaExtranjero).toHaveBeenCalledWith('conv-1')
    // Ya confirmado: derivarAuto no vuelve a verificar.
    expect(verificarPeru).toHaveBeenCalledTimes(1)
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body).toMatchObject({ destino: 'ASESOR' })
    expect(store.appendNote).toHaveBeenCalledWith('conv-1', NOTA_EXTRANJERO_PERU)
    expect(alertaExtranjeroDe(marca)).toBe(true)
    expect(alertaExtranjeroDe({ tipo: 'atc', motivo: 'extranjero' })).toBe(false)
  })

  it('en alerta pero la ATC ya lo asignó: no aplica', async () => {
    const verificarPeru = vi.fn(async () => 'peru' as const)
    const store = makeStore(
      { loadConversation: conv({ assigned_agent_id: 'user-7', derivado_auto_at: 'x', derivacion_clasificacion: { tipo: 'atc', motivo: 'extranjero', alerta: true } }) },
      EXT,
    )
    expect(await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, now: DENTRO, numerosPrueba: ['393338866681'], verificarPeru })).toBe(
      'no_aplica',
    )
    expect(verificarPeru).not.toHaveBeenCalled()
  })

  it('al enviarlo a ATC por extranjero guarda el usuario ATC', async () => {
    const marcarAtcExtranjero = vi.fn(async () => undefined)
    const store = makeStore({ marcarAtcExtranjero }, EXT)
    const fetchFn = okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'ATC' })
    const clasificar = vi.fn(async (): Promise<Clasificacion> => ({ tipo: 'atc', motivo: 'extranjero' }))
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, numerosPrueba: ['393338866681'], clasificar })).toBe('asignada')
    expect(marcarAtcExtranjero).toHaveBeenCalledWith('conv-1', 'user-42')
    expect(atcExtranjeroDe({ tipo: 'atc', motivo: 'extranjero', atc_user: 'user-42' })).toBe('user-42')
    expect(atcExtranjeroDe({ tipo: 'atc', motivo: 'extranjero' })).toBeNull()
  })
})

describe('reclasificación tras ATC por spam u otro tema', () => {
  const ATC = 'user-atc'
  const DERIVADO = new Date(DENTRO.getTime() - 60_000)

  function convAtc(motivo = 'spam', extra: Record<string, unknown> = {}) {
    return {
      account_id: 'acc-1',
      channel: 'whatsapp',
      contact_id: 'ct-1',
      assigned_agent_id: ATC as string | null,
      status: 'open',
      derivado_auto_at: DERIVADO.toISOString() as string | null,
      derivacion_clasificacion: { tipo: 'atc', motivo, ...extra } as unknown,
    }
  }

  /** Store con la conversación mutable y los guards atómicos como el real. */
  function storeReclasificable(conv = convAtc()) {
    const store = makeStore({
      loadConversation: vi.fn(async () => ({ ...conv })),
      claim: vi.fn(async () => {
        if (conv.derivado_auto_at) return false
        conv.derivado_auto_at = DENTRO.toISOString()
        return true
      }),
      marcarReclasificacion: vi.fn(async (_id: string, motivo: string) => {
        const c = conv.derivacion_clasificacion as { tipo?: string; motivo?: string; reclasificado?: boolean }
        if (c.tipo !== 'atc' || c.motivo !== motivo || c.reclasificado) return false
        conv.derivacion_clasificacion = { tipo: 'atc', motivo, reclasificado: true }
        return true
      }),
      marcarAlertaReclasificada: vi.fn(async (_id: string, motivo: string) => {
        conv.derivacion_clasificacion = { tipo: 'atc', motivo, reclasificado: true, alerta: 'reclasificado' }
      }),
      usuarioRespondio: vi.fn(async () => false),
      humanoRespondio: vi.fn(async () => false),
    })
    return { store, conv }
  }

  const lead: ClasificadorDerivacion = async () => ({ tipo: 'lead', motivo: '' })
  const conContenido = async () => true

  it('motivoReclasificable: solo spam u otro_tema sin reclasificar', () => {
    expect(motivoReclasificable({ tipo: 'atc', motivo: 'spam' })).toBe('spam')
    expect(motivoReclasificable({ tipo: 'atc', motivo: 'otro_tema' })).toBe('otro_tema')
    expect(motivoReclasificable({ tipo: 'atc', motivo: 'spam', reclasificado: true })).toBeNull()
    expect(motivoReclasificable({ tipo: 'atc', motivo: 'trabajo' })).toBeNull()
    expect(motivoReclasificable({ tipo: 'lead', motivo: '' })).toBeNull()
  })

  it('contenido real dentro de 30 min y ahora es lead: alerta a ATC, sin lead nuevo ni quitar el chat', async () => {
    const { store, conv } = storeReclasificable()
    const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc' })
    const r = await reclasificarAtcSiContenidoReal('conv-1', {
      store,
      env: ENV,
      fetchFn,
      now: DENTRO,
      clasificar: lead,
      contenidoReal: conContenido,
    })
    expect(r).toBe('alerta_atc')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body).toEqual({
      linea: 'LINEA_TEST',
      celular: '926843129',
      nombre: 'Ana',
      codigo_anuncio: '120210000000001',
      conversation_id: 'conv-1',
      destino: 'ATC',
      motivo_atc: MOTIVO_ALERTA_TEXTO.reclasificado,
      alerta: 'reclasificado',
      historico: false,
      origen_google: '',
      espera_desde: DENTRO.toISOString(),
    })
    // Sigue con la ATC y reclamada: no se reasigna, no vuelve a la cola.
    expect(store.assign).not.toHaveBeenCalled()
    expect(store.requeue).not.toHaveBeenCalled()
    expect(store.claim).not.toHaveBeenCalled()
    expect(conv.assigned_agent_id).toBe(ATC)
    expect(conv.derivado_auto_at).toBe(DERIVADO.toISOString())
    expect(conv.derivacion_clasificacion).toEqual({
      tipo: 'atc',
      motivo: 'spam',
      reclasificado: true,
      alerta: 'reclasificado',
    })
    expect(store.notas.get('conv-1')).toEqual([NOTA_RECLASIFICADA])
  })

  it('si el PHP falla o no deja la alerta: nota para la ATC, sin reintentos', async () => {
    for (const fetchFn of [
      okFetch({ error: 'x' }, 500),
      vi.fn(async () => {
        throw new Error('timeout')
      }),
    ]) {
      const { store, conv } = storeReclasificable()
      const r = await reclasificarAtcSiContenidoReal('conv-1', {
        store,
        env: ENV,
        fetchFn: fetchFn as unknown as typeof fetch,
        now: DENTRO,
        clasificar: lead,
        contenidoReal: conContenido,
      })
      expect(['rechazada', 'error_php']).toContain(r)
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(store.requeue).not.toHaveBeenCalled()
      expect(store.assign).not.toHaveBeenCalled()
      expect(store.marcarAlertaReclasificada).not.toHaveBeenCalled()
      expect(conv.assigned_agent_id).toBe(ATC)
      expect(store.notas.get('conv-1')).toEqual([NOTA_RECLASIFICADA_SIN_ALERTA])
    }
  })

  it('la ATC responde mientras la IA reclasifica: no se envía la alerta', async () => {
    const { store } = storeReclasificable()
    const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc' })
    vi.mocked(store.humanoRespondio!).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const r = await reclasificarAtcSiContenidoReal('conv-1', {
      store,
      env: ENV,
      fetchFn,
      now: DENTRO,
      clasificar: lead,
      contenidoReal: conContenido,
    })
    expect(r).toBe('no_aplica')
    expect(fetchFn).not.toHaveBeenCalled()
    expect(store.humanoRespondio).toHaveBeenCalledTimes(2)
  })

  it('una sola vez: un segundo mensaje ya no reclasifica', async () => {
    const { store } = storeReclasificable()
    const clasificar = vi.fn(async (): Promise<Clasificacion> => ({ tipo: 'atc', motivo: 'spam' }))
    const deps = { store, env: ENV, fetchFn: okFetch({}), now: DENTRO, clasificar, contenidoReal: conContenido }
    expect(await reclasificarAtcSiContenidoReal('conv-1', deps)).toBe('sigue_atc')
    expect(await reclasificarAtcSiContenidoReal('conv-1', deps)).toBe('no_aplica')
    expect(clasificar).toHaveBeenCalledTimes(1)
  })

  it('sin contenido real (audio vacío o alucinado) no gasta la reclasificación', async () => {
    const { store } = storeReclasificable()
    const clasificar = vi.fn(lead)
    const deps = { store, env: ENV, now: DENTRO, clasificar, contenidoReal: async () => false }
    expect(await reclasificarAtcSiContenidoReal('conv-1', deps)).toBe('sin_contenido')
    expect(store.marcarReclasificacion).not.toHaveBeenCalled()
    expect(clasificar).not.toHaveBeenCalled()
  })

  it('no aplica pasados 30 min, con otro motivo o si la ATC ya respondió', async () => {
    const tarde = new Date(DERIVADO.getTime() + RECLASIFICAR_VENTANA_MS + 1_000)
    const base = { env: ENV, clasificar: lead, contenidoReal: conContenido }
    expect(
      await reclasificarAtcSiContenidoReal('conv-1', { ...base, store: storeReclasificable().store, now: tarde }),
    ).toBe('no_aplica')
    expect(
      await reclasificarAtcSiContenidoReal('conv-1', {
        ...base,
        store: storeReclasificable(convAtc('trabajo')).store,
        now: DENTRO,
      }),
    ).toBe('no_aplica')
    const { store } = storeReclasificable()
    vi.mocked(store.usuarioRespondio!).mockResolvedValue(true)
    expect(await reclasificarAtcSiContenidoReal('conv-1', { ...base, store, now: DENTRO })).toBe('no_aplica')
    // Cualquier agente humano cuenta, no solo el usuario ATC asignado.
    const otro = storeReclasificable().store
    vi.mocked(otro.humanoRespondio!).mockResolvedValue(true)
    expect(await reclasificarAtcSiContenidoReal('conv-1', { ...base, store: otro, now: DENTRO })).toBe('no_aplica')
    expect(otro.marcarReclasificacion).not.toHaveBeenCalled()
  })
})

describe('Facebook (Messenger) e Instagram', () => {
  function socialConv(channel: 'messenger' | 'instagram', extra: Record<string, unknown> = {}) {
    return {
      account_id: 'acc-1',
      channel,
      contact_id: 'ct-1',
      assigned_agent_id: null as string | null,
      status: 'pending',
      ...extra,
    }
  }
  function socialStore(
    channel: 'messenger' | 'instagram',
    contactPhone: string | null,
    over: Partial<DerivacionStore> = {},
    conv: Record<string, unknown> = {},
  ) {
    return makeStore({
      loadConversation: vi.fn(async () => socialConv(channel, conv)),
      // El contacto social no tiene `phone`: el celular escrito va en contact_phone.
      loadContact: vi.fn(async () => ({ phone: null, name: 'Rosa', contact_phone: contactPhone })),
      ...over,
    })
  }
  function bodyDe(fetchFn: ReturnType<typeof okFetch>, i = 0) {
    const [, init] = fetchFn.mock.calls[i] as unknown as [string, RequestInit]
    return JSON.parse(init.body as string) as Record<string, unknown>
  }
  const resumir = vi.fn(async () => 'Cotización de mesa de trabajo de 2 m para restaurante')

  it('helpers: canal, teléfono y canal_social', () => {
    expect(canalDerivable('whatsapp')).toBe(true)
    expect(canalDerivable(null)).toBe(true)
    expect(canalDerivable('messenger')).toBe(true)
    expect(canalDerivable('instagram')).toBe(true)
    expect(canalDerivable('tiktok')).toBe(false)
    expect(canalSocialPhp('messenger')).toBe('facebook')
    expect(canalSocialPhp('instagram')).toBe('instagram')
    expect(canalSocialPhp('whatsapp')).toBeNull()
    const c = { phone: '51911111111', name: null, contact_phone: '51922222222' }
    expect(telefonoDerivacion('whatsapp', c)).toBe('51911111111')
    expect(telefonoDerivacion('messenger', c)).toBe('51922222222')
    expect(telefonoDerivacion('instagram', { phone: null, name: null })).toBeNull()
  })

  it('Messenger con celular: deriva con el celular escrito, canal_social facebook, resumen y sin código', async () => {
    const store = socialStore('messenger', '+51 926 843 129')
    const fetchFn = okFetch({ ok: true, asesor_id: '42', asesor_nombre: 'Luis Pérez' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, resumir })).toBe('asignada')
    expect(bodyDe(fetchFn)).toEqual({
      linea: 'LINEA_TEST',
      celular: '926843129',
      nombre: 'Rosa',
      codigo_anuncio: '',
      conversation_id: 'conv-1',
      destino: 'ASESOR',
      motivo_atc: '',
      historico: false,
      origen_google: '',
      espera_desde: '2026-11-02T15:00:00.000Z',
      canal_social: 'facebook',
      resumen: 'Cotización de mesa de trabajo de 2 m para restaurante',
    })
    // Sin código de anuncio: no se lee el referral.
    expect(store.loadAdId).not.toHaveBeenCalled()
    // Se asigna al asesor en XLR9 aunque no vea el chat.
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('Instagram → canal_social instagram; sin resumidor, resumen vacío', async () => {
    const store = socialStore('instagram', '926843129')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO })).toBe('asignada')
    expect(bodyDe(fetchFn)).toMatchObject({ canal_social: 'instagram', resumen: '', celular: '926843129' })
  })

  it('el resumidor que falla no frena la derivación', async () => {
    const store = socialStore('instagram', '926843129')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const falla = vi.fn(async () => {
      throw new Error('sin saldo')
    })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, resumir: falla })).toBe('asignada')
    expect(bodyDe(fetchFn)).toMatchObject({ canal_social: 'instagram', resumen: '' })
  })

  it('el perfil "@" cuenta como sin asesor: al llegar el celular se deriva (soloSinAsesor)', async () => {
    const store = socialStore(
      'messenger',
      '926843129',
      { esPerfilSinNumero: vi.fn(async (id: string) => id === 'user-arroba') },
      { assigned_agent_id: 'user-arroba' },
    )
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, resumir }, { soloSinAsesor: true })).toBe(
      'asignada',
    )
    expect(store.assign).toHaveBeenCalledWith('conv-1', 'user-42')
  })

  it('ATC por Facebook: destino ATC con canal_social y resumen', async () => {
    const store = socialStore('messenger', '926843129')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const clasificar = vi.fn<ClasificadorDerivacion>(async () => ({ tipo: 'atc', motivo: 'trabajo' }))
    await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, clasificar, resumir })
    expect(bodyDe(fetchFn)).toMatchObject({ destino: 'ATC', canal_social: 'facebook', codigo_anuncio: '' })
  })

  it('cliente que vuelve con asesor activo: alerta para ATC igual que WhatsApp', async () => {
    const store = socialStore('instagram', '926843129')
    const fetchFn = okFetch({ ok: false, motivo: 'alerta_atc', asesor_id: 42, asesor_nombre: 'Luis' })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, resumir })).toBe('alerta_atc')
    expect(store.assign).not.toHaveBeenCalled()
  })

  it('fuera de horario: a la cola, como WhatsApp', async () => {
    const store = socialStore('messenger', '926843129')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: lima('2026-11-02T20:00'), resumir })).toBe(
      'en_cola',
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('extranjero por Instagram que confirma Perú: se deriva con su celular', async () => {
    const store = socialStore('instagram', '+1 202 555 0100')
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    const verificarPeru = vi.fn(async (): Promise<ResultadoPeru> => 'peru')
    const r = await derivarExtranjeroSiParaPeru('conv-1', { store, env: ENV, fetchFn, now: DENTRO, verificarPeru, resumir })
    expect(r).toBe('asignada')
    expect(bodyDe(fetchFn)).toMatchObject({ celular: '12025550100', canal_social: 'instagram', destino: 'ASESOR' })
  })

  it('WhatsApp no manda canal_social ni resumen aunque haya resumidor', async () => {
    const store = makeStore()
    const fetchFn = okFetch({ ok: true, asesor_id: 42 })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO, resumir })
    const body = bodyDe(fetchFn)
    expect(body).not.toHaveProperty('canal_social')
    expect(body).not.toHaveProperty('resumen')
    expect(body.codigo_anuncio).toBe('120210000000001')
  })
})

describe('intento cortado (el servidor se reinicia al derivar)', () => {
  it('reclama con su turno y cierra el intento, también si el PHP falla', async () => {
    const respuestas = [
      okFetch({ ok: true, asesor_id: 42, asesor_nombre: 'Luis' }),
      okFetch({ ok: false, motivo: 'sin_asesor' }),
      vi.fn(async () => {
        throw new Error('red')
      }),
    ]
    for (const fetchFn of respuestas) {
      const finalizarReclamo = vi.fn(async () => undefined)
      const store = makeStore({ finalizarReclamo })
      const at = lima('2026-11-02T09:00')
      await derivarAuto('conv-1', { store, env: ENV, fetchFn, now: DENTRO }, { desdeCola: { at } })
      expect(store.claim).toHaveBeenCalledWith('conv-1', { turno: at, agente: null })
      expect(finalizarReclamo).toHaveBeenCalledTimes(1)
    }
  })

  it('no cierra el intento de otro proceso', async () => {
    const finalizarReclamo = vi.fn(async () => undefined)
    const store = makeStore({ claim: vi.fn(async () => false), finalizarReclamo })
    expect(await derivarAuto('conv-1', { store, env: ENV, fetchFn: okFetch({}), now: DENTRO })).toBe('ya_derivada')
    expect(finalizarReclamo).not.toHaveBeenCalled()
  })

  it('la cola marca al sacar y cierra también los descartados', async () => {
    const finalizarReclamo = vi.fn(async () => undefined)
    const store = makeStore({ finalizarReclamo })
    await store.enqueue('conv-1', DENTRO, 'otro-asesor')
    await procesarColaDerivacion({ store, env: ENV, fetchFn: okFetch({}), now: DENTRO })
    expect(store.dequeue).toHaveBeenCalledWith('conv-1', DENTRO)
    expect(store.claim).not.toHaveBeenCalled()
    expect(finalizarReclamo).toHaveBeenCalledTimes(1)
  })

  it('devuelve a la cola solo los cortados hace más de 5 minutos', async () => {
    const chat = { id: 'conv-1', turno: DENTRO, actualizadoAt: DENTRO.toISOString(), agente: null }
    const listCortadas = vi.fn(async () => [chat, { ...chat, id: 'conv-2' }])
    const recuperarCortada = vi.fn(async (c: { id: string }) => c.id === 'conv-1')
    const store = makeStore({ listCortadas, recuperarCortada })
    expect(await recuperarCortadas(store, DENTRO)).toBe(1)
    expect(listCortadas).toHaveBeenCalledWith(expect.any(Date), new Date(DENTRO.getTime() - CORTADA_TRAS_MS), 100)
    expect(recuperarCortada).toHaveBeenCalledWith(chat)
  })

  it('si la base falla antes de reclamar, conserva la marca', async () => {
    const finalizarReclamo = vi.fn(async () => undefined)
    const store = makeStore({
      finalizarReclamo,
      loadContact: vi.fn(async () => {
        throw new Error('base caída')
      }),
    })
    await derivarAuto('conv-1', { store, env: ENV, fetchFn: okFetch({}), now: DENTRO }, { desdeCola: { at: DENTRO } })
    expect(finalizarReclamo).not.toHaveBeenCalled()
  })

  // Store real sobre una tabla en memoria que aplica los filtros de verdad.
  describe('store real', () => {
    type Fila = Record<string, unknown>
    function dbFalsa(fila: Fila, sinColumna = false) {
      const from = () => {
        const filtros: ((f: Fila) => boolean)[] = []
        let cambios: Fila | null = null
        let toca = false
        const q: Record<string, unknown> = {}
        const add = (fn: (f: Fila) => boolean, col?: string) => {
          if (col === 'derivacion_en_curso_at') toca = true
          filtros.push(fn)
          return q
        }
        Object.assign(q, {
          select: () => q,
          order: () => q,
          limit: () => q,
          update: (c: Fila) => {
            cambios = c
            if ('derivacion_en_curso_at' in c) toca = true
            return q
          },
          eq: (c: string, v: unknown) => add((f) => f[c] === v, c),
          is: (c: string, v: unknown) => add((f) => (f[c] ?? null) === v, c),
          not: (c: string, _op: string, v: unknown) => add((f) => (f[c] ?? null) !== v, c),
          gte: (c: string, v: string) => add((f) => String(f[c]) >= v, c),
          lte: (c: string, v: string) => add((f) => String(f[c]) <= v, c),
          in: (c: string, v: unknown[]) => add((f) => v.includes(f[c]), c),
          then: (ok: (r: unknown) => unknown) => {
            if (sinColumna && toca) return Promise.resolve(ok({ data: null, error: { code: '42703', message: 'x' } }))
            const pasa = filtros.every((fn) => fn(fila))
            const antes = { ...fila }
            if (pasa && cambios) Object.assign(fila, cambios)
            return Promise.resolve(ok({ data: pasa ? [cambios ? { ...fila } : antes] : [], error: null }))
          },
        })
        return q
      }
      return { from } as unknown as Parameters<typeof supabaseDerivacionStore>[0]
    }
    const fila = (over: Fila = {}): Fila => ({
      id: 'conv-1',
      status: 'pending',
      updated_at: DENTRO.toISOString(),
      derivado_auto_at: null,
      derivacion_pendiente_at: null,
      derivacion_pendiente_agente: null,
      assigned_agent_id: null,
      derivacion_clasificacion: null,
      derivacion_en_curso_at: null,
      ...over,
    })
    const LUEGO = new Date(DENTRO.getTime() + CORTADA_TRAS_MS + 1000)

    it('recupera un chat reclamado en vivo mientras seguía en la cola', async () => {
      const f = fila({ derivacion_pendiente_at: DENTRO.toISOString() })
      const store = supabaseDerivacionStore(dbFalsa(f))
      expect(await store.claim('conv-1', { turno: DENTRO, agente: null })).toBe(true)
      expect(f.derivacion_pendiente_at).toBeNull()
      expect(await recuperarCortadas(store, LUEGO)).toBe(1)
      expect(f).toMatchObject({ derivado_auto_at: null, derivacion_en_curso_at: null })
      expect(f.derivacion_pendiente_at).toBe(DENTRO.toISOString())
    })

    it('recupera un chat en vivo que ya tenía el asesor del traspaso', async () => {
      const f = fila({ assigned_agent_id: 'traspaso', derivacion_pendiente_agente: 'viejo' })
      const store = supabaseDerivacionStore(dbFalsa(f))
      await store.claim('conv-1', { turno: DENTRO, agente: 'traspaso' })
      expect(await recuperarCortadas(store, LUEGO)).toBe(1)
      expect(f.derivacion_pendiente_agente).toBe('traspaso')
    })

    it('recupera un corte entre salir de la cola y reclamar', async () => {
      const f = fila({ derivacion_pendiente_at: DENTRO.toISOString() })
      const store = supabaseDerivacionStore(dbFalsa(f))
      expect(await store.dequeue('conv-1', DENTRO)).toEqual({ agente: null })
      expect(await recuperarCortadas(store, LUEGO)).toBe(1)
    })

    it('no toca los terminados, recientes, cerrados ni tomados por otro asesor', async () => {
      const casos: [Fila, boolean, Date][] = [
        [{}, true, LUEGO],
        [{}, false, DENTRO],
        [{ status: 'closed' }, false, LUEGO],
        [{ assigned_agent_id: 'otro' }, false, LUEGO],
      ]
      for (const [cambio, termina, ahora] of casos) {
        const f = fila()
        const store = supabaseDerivacionStore(dbFalsa(f))
        await store.claim('conv-1', { turno: DENTRO, agente: null })
        Object.assign(f, cambio)
        if (termina) await store.finalizarReclamo?.('conv-1')
        expect(await recuperarCortadas(store, ahora)).toBe(0)
        expect(f.derivado_auto_at).not.toBeNull()
      }
    })

    it('un reclamo se reintenta aunque el chat ya tenga asesor', async () => {
      const f = fila({ assigned_agent_id: 'asesor', derivacion_clasificacion: { tipo: 'atc', motivo: 'reclamo' } })
      const store = supabaseDerivacionStore(dbFalsa(f))
      await store.marcarEnCurso?.('conv-1', DENTRO)
      expect(await recuperarCortadas(store, LUEGO)).toBe(1)
    })

    it('sin la migración 110 funciona como antes', async () => {
      const f = fila({ derivacion_pendiente_at: DENTRO.toISOString() })
      const store = supabaseDerivacionStore(dbFalsa(f, true))
      expect(await store.dequeue('conv-1', DENTRO)).toEqual({ agente: null })
      expect(await store.claim('conv-1', { turno: DENTRO, agente: null })).toBe(true)
      expect(await recuperarCortadas(store, LUEGO)).toBe(0)
    })
  })
})
