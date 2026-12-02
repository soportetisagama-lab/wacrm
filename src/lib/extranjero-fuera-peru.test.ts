import { describe, expect, it } from 'vitest'
import { DESPEDIDA_EXTRANJERO_FUERA_PERU, enPausaFueraDePeru } from './extranjero-fuera-peru'
import { NOTA_EXTRANJERO_FUERA_PERU, conservarNotasDerivacion } from './derivacion-auto'
import { parseResultadoPeru } from './derivacion-clasificar'
import { isPeruNoticeNode } from './flows/engine'

describe('extranjero que no está en Perú', () => {
  it('el verificador tiene tres resultados de la IA y "error" si la salida no es válida', () => {
    expect(parseResultadoPeru({ resultado: 'peru' })).toBe('peru')
    expect(parseResultadoPeru({ resultado: 'fuera_de_peru' })).toBe('fuera_de_peru')
    expect(parseResultadoPeru({ resultado: 'no_claro' })).toBe('no_claro')
    expect(parseResultadoPeru({ resultado: 'quizas' })).toBe('error')
    expect(parseResultadoPeru(null)).toBe('error')
  })

  it('reconoce el aviso "Sí, estoy en Perú" (un solo botón)', () => {
    const aviso = { node_type: 'send_buttons', config: { buttons: [{ reply_id: 'si', title: 'Sí, estoy en Perú' }] } }
    expect(isPeruNoticeNode(aviso as never)).toBe(true)
    const menu = { node_type: 'send_buttons', config: { buttons: [{ reply_id: 'a', title: 'Cotizar' }] } }
    expect(isPeruNoticeNode(menu as never)).toBe(false)
    const dos = { node_type: 'send_buttons', config: { buttons: [{ reply_id: 'a', title: 'Perú' }, { reply_id: 'b', title: 'Otro' }] } }
    expect(isPeruNoticeNode(dos as never)).toBe(false)
    expect(isPeruNoticeNode(null)).toBe(false)
  })

  it('el bot queda en pausa solo con la nota y la IA apagada', () => {
    expect(enPausaFueraDePeru({ ai_autoreply_disabled: true, ai_handoff_summary: `x\n${NOTA_EXTRANJERO_FUERA_PERU}` })).toBe(true)
    expect(enPausaFueraDePeru({ ai_autoreply_disabled: false, ai_handoff_summary: NOTA_EXTRANJERO_FUERA_PERU })).toBe(false)
    expect(enPausaFueraDePeru({ ai_autoreply_disabled: true, ai_handoff_summary: 'otra nota' })).toBe(false)
    expect(enPausaFueraDePeru(null)).toBe(false)
  })

  it('la nota se conserva cuando se reescribe el resumen del chat', () => {
    expect(conservarNotasDerivacion(NOTA_EXTRANJERO_FUERA_PERU, 'Nuevo resumen')).toContain(NOTA_EXTRANJERO_FUERA_PERU)
  })

  it('la despedida no habla de precios ni usa voseo', () => {
    expect(DESPEDIDA_EXTRANJERO_FUERA_PERU).toMatch(/solo atendemos pedidos dentro de Perú/)
    expect(DESPEDIDA_EXTRANJERO_FUERA_PERU).not.toMatch(/precio|S\/|podés|necesitás/i)
  })
})
