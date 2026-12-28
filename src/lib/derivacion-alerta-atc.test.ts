import { describe, expect, it, vi } from 'vitest'

import {
  asignarDesdeAlertaAtc,
  chatDisponible,
  leerAlertaAtc,
  notaDerivadoPorAtc,
  notaOtroCanal,
  pedidoDelResumen,
  type AlertaAtcInput,
  type AlertaAtcStore,
  type ChatDelCliente,
} from './derivacion-alerta-atc'

function store(over: Partial<AlertaAtcStore> = {}): AlertaAtcStore {
  return {
    loadConversation: vi.fn(async (id: string) =>
      id === 'conv-1' || id === 'conv-2' ? { account_id: 'acc', channel: 'whatsapp', contact_id: 'k' } : null,
    ),
    findAgentByXlr8: vi.fn(async (_acc: string, id: number) => (id === 7 ? 'user-7' : null)),
    assign: vi.fn(async () => true),
    appendNote: vi.fn(async () => undefined),
    findConversationByCelular: vi.fn(async () => 'conv-2'),
    listChatsDelCelular: vi.fn(async () => []),
    tomarChat: vi.fn(async () => true),
    ...over,
  }
}

const base: AlertaAtcInput = {
  conversationId: 'conv-1',
  celular: '961522577',
  asesorId: 7,
  asesorNombre: 'Patricia',
  antesDe: 'Daniela',
  mismoAsesor: false,
}

describe('leerAlertaAtc', () => {
  it('acepta el cuerpo del PHP', () => {
    expect(leerAlertaAtc({ conversation_id: 'conv-1', celular: '961522577', asesor_id: '7', asesor_nombre: 'Patricia', antes_de: 'Daniela' })).toEqual(base)
  })
  it('rechaza sin asesor o sin chat ni celular', () => {
    expect(leerAlertaAtc({ conversation_id: 'conv-1' })).toBeNull()
    expect(leerAlertaAtc({ asesor_id: 7, celular: '12' })).toBeNull()
  })
})

describe('asignarDesdeAlertaAtc', () => {
  it('asigna por conversation_id y deja la nota', async () => {
    const s = store()
    expect(await asignarDesdeAlertaAtc(s, base)).toEqual({ ok: true, conversationId: 'conv-1' })
    expect(s.assign).toHaveBeenCalledWith('conv-1', 'user-7')
    expect(s.appendNote).toHaveBeenCalledWith('conv-1', 'Derivado por ATC a Patricia (XLR8), antes cliente de Daniela')
  })

  it('sin conversation_id busca por celular', async () => {
    const s = store()
    expect(await asignarDesdeAlertaAtc(s, { ...base, conversationId: '' })).toEqual({ ok: true, conversationId: 'conv-2' })
    expect(s.findConversationByCelular).toHaveBeenCalledWith('961522577')
  })

  it('sin chat responde sin_conversacion', async () => {
    const s = store({ findConversationByCelular: vi.fn(async () => null) })
    expect(await asignarDesdeAlertaAtc(s, { ...base, conversationId: 'x' })).toEqual({ ok: false, motivo: 'sin_conversacion' })
  })

  it('sin usuario con ese ID XLR8 no asigna', async () => {
    const s = store()
    expect(await asignarDesdeAlertaAtc(s, { ...base, asesorId: 99 })).toEqual({ ok: false, motivo: 'sin_usuario' })
    expect(s.assign).not.toHaveBeenCalled()
  })

  it('nota para su mismo asesor', () => {
    expect(notaDerivadoPorAtc({ ...base, mismoAsesor: true, antesDe: '' })).toBe('Derivado por ATC a su mismo asesor Patricia (XLR8)')
  })
})

describe('otros chats del mismo celular', () => {
  const chat = (over: Partial<ChatDelCliente>): ChatDelCliente => ({
    id: 'x',
    channel: 'messenger',
    asignado: 'arroba',
    sinAsesor: true,
    agenteEnCola: undefined,
    derivado: false,
    reservado: false,
    resumen: '',
    ...over,
  })

  it('solo toma los que nadie atiende', () => {
    expect(chatDisponible(chat({}))).toBe(true)
    expect(chatDisponible(chat({ asignado: null }))).toBe(true)
    // En cola, con el mismo asignado que al encolar.
    expect(chatDisponible(chat({ sinAsesor: false, asignado: 'atc', agenteEnCola: 'atc' }))).toBe(true)
    // Alguien lo tomó después de encolar.
    expect(chatDisponible(chat({ sinAsesor: false, asignado: 'user-9', agenteEnCola: 'atc' }))).toBe(false)
    expect(chatDisponible(chat({ sinAsesor: false, asignado: 'user-9' }))).toBe(false)
    expect(chatDisponible(chat({ sinAsesor: false, asignado: 'atc', agenteEnCola: 'atc', derivado: true }))).toBe(false)
    expect(chatDisponible(chat({ reservado: true }))).toBe(false)
  })

  it('pasa Facebook al asesor y avisa en su WhatsApp, sin tocar el de otro asesor', async () => {
    const s = store({
      listChatsDelCelular: vi.fn(async () => [
        chat({ id: 'conv-1', channel: 'instagram', asignado: 'user-7', sinAsesor: false, derivado: true }),
        chat({ id: 'fb', agenteEnCola: 'arroba', resumen: '📋 Celular: 986403652\nProducto: cocina\nEn cola: se derivará automáticamente por orden de llegada' }),
        chat({ id: 'wa', channel: 'whatsapp', asignado: 'user-7', sinAsesor: false, derivado: true }),
        chat({ id: 'ajeno', channel: 'whatsapp', asignado: 'user-9', sinAsesor: false, derivado: true }),
      ]),
    })
    expect(await asignarDesdeAlertaAtc(s, base)).toEqual({ ok: true, conversationId: 'conv-1' })
    expect(s.listChatsDelCelular).toHaveBeenCalledWith('acc', '961522577')
    expect(vi.mocked(s.tomarChat).mock.calls.map(([c, u]) => [c.id, u])).toEqual([['fb', 'user-7']])
    const notas = vi.mocked(s.appendNote).mock.calls
    expect(notas).toContainEqual(['wa', 'El cliente también escribió por Facebook (Producto: cocina). Respóndele por aquí.'])
    expect(notas).toContainEqual(['wa', 'El cliente también escribió por Instagram. Respóndele por aquí.'])
    expect(notas.some(([id]) => id === 'ajeno')).toBe(false)
  })

  it('si el chat cambió mientras tanto, no deja notas', async () => {
    const s = store({ listChatsDelCelular: vi.fn(async () => [chat({ id: 'fb' })]), tomarChat: vi.fn(async () => false) })
    await asignarDesdeAlertaAtc(s, base)
    expect(s.appendNote).toHaveBeenCalledTimes(1)
  })

  it('un error en los otros chats no afecta al de la alerta', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const s = store({ listChatsDelCelular: vi.fn(async () => { throw new Error('x') }) })
    expect(await asignarDesdeAlertaAtc(s, base)).toEqual({ ok: true, conversationId: 'conv-1' })
    error.mockRestore()
  })

  it('el pedido sale sin notas internas ni celular', () => {
    expect(pedidoDelResumen('📋 Celular: 986403652\nProducto: cocina\nCiudad: Juanjui\nPendiente: medidas\n📱 Celular del cliente: +51986403652\nSe derivará automáticamente al abrir el horario\nNo se pudo derivar: el XLR8 no respondió. Derívalo a mano.\nDerivado por ATC a X (XLR8)')).toBe('Producto: cocina; Ciudad: Juanjui')
    expect(notaOtroCanal({ channel: 'whatsapp', resumen: '' })).toBeNull()
  })
})
