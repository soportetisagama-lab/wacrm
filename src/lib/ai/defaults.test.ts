import { describe, it, expect } from 'vitest'
import {
  buildSystemPrompt,
  HANDOFF_SENTINEL,
  looksLikeNotLeadReply,
  NO_PRICES_GUIDANCE,
  NO_PROVINCE_SHIPPING_GUIDANCE,
  NOT_LEAD_SENTINEL,
  REPLY_LANGUAGE_GUIDANCE,
} from './defaults'
import { buildExtractionPrompt } from './schema'
import { buildNudgePrompt } from './nudge'
import type { AiDocument } from './types'

const DOCUMENTS: AiDocument[] = [
  {
    key: 'catalogo',
    label: 'Catálogo de productos',
    media_type: 'document',
    media_url: 'https://storage.example/catalogo.pdf',
  },
]

describe('buildSystemPrompt', () => {
  it('teaches the handoff sentinel only in auto_reply mode', () => {
    const autoReply = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(autoReply).toContain(HANDOFF_SENTINEL)

    const draft = buildSystemPrompt({ userPrompt: null, mode: 'draft' })
    expect(draft).not.toContain(HANDOFF_SENTINEL)
  })

  it('never lets the city alone trigger a quote handoff: the product comes first', () => {
    const autoReply = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(autoReply).toContain('wanting "una cotización" or "cotizar" alone is not knowing what they need')
    expect(autoReply).toContain('ask for it first, before the city')
    expect(autoReply).toContain('Knowing only the city is never enough to hand off for a quote')
  })

  it('includes the business context only when provided', () => {
    const withCtx = buildSystemPrompt({ userPrompt: 'Somos una ferretería.', mode: 'draft' })
    expect(withCtx).toContain('Somos una ferretería.')

    const withoutCtx = buildSystemPrompt({ userPrompt: null, mode: 'draft' })
    expect(withoutCtx).not.toContain('Business context and instructions')
  })

  it('includes knowledge base excerpts only when provided', () => {
    const withKnowledge = buildSystemPrompt({
      userPrompt: null,
      mode: 'draft',
      knowledge: ['Returns accepted within 30 days.'],
    })
    expect(withKnowledge).toContain('Returns accepted within 30 days.')

    const withoutKnowledge = buildSystemPrompt({ userPrompt: null, mode: 'draft' })
    expect(withoutKnowledge).not.toContain('Knowledge base')
  })

  it('lists the document catalog + the send-document marker only in auto_reply mode', () => {
    const autoReply = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      documents: DOCUMENTS,
    })
    expect(autoReply).toContain('catalogo: Catálogo de productos')
    expect(autoReply).toContain('[[SEND_DOCUMENT:<key>]]')

    // Draft is reviewed by a human before sending — never taught this,
    // even if documents were passed.
    const draft = buildSystemPrompt({ userPrompt: null, mode: 'draft', documents: DOCUMENTS })
    expect(draft).not.toContain('SEND_DOCUMENT')
    expect(draft).not.toContain('Catálogo de productos')
  })

  it('omits the document section entirely when there is no catalog configured', () => {
    const noDocs = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(noDocs).not.toContain('SEND_DOCUMENT')

    const emptyDocs = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply', documents: [] })
    expect(emptyDocs).not.toContain('SEND_DOCUMENT')
  })
})

describe('no prices — business rule: the bot never quotes a price', () => {
  const priceyContext = 'Mesa de acero inox: S/ 1,200. Descuento 10% por volumen.'

  it('the auto-reply prompt forbids prices last, after the business context and the knowledge base', () => {
    const prompt = buildSystemPrompt({
      userPrompt: priceyContext,
      mode: 'auto_reply',
      knowledge: ['Lista de precios: lavadero S/ 800'],
    })
    expect(prompt).toContain(NO_PRICES_GUIDANCE)
    expect(prompt.endsWith(NO_PRICES_GUIDANCE)).toBe(true)
    expect(prompt.indexOf(NO_PRICES_GUIDANCE)).toBeGreaterThan(prompt.indexOf('S/ 800'))
    // Prices are no longer something to look up in the knowledge base.
    expect(prompt).not.toContain('(prices,')
    expect(prompt).not.toContain('(a price,')
  })

  it('the draft prompt (suggested to the advisor) also forbids prices, last', () => {
    const draft = buildSystemPrompt({
      userPrompt: priceyContext,
      mode: 'draft',
      knowledge: ['Lista de precios: lavadero S/ 800'],
    })
    expect(draft.endsWith(NO_PRICES_GUIDANCE)).toBe(true)
  })

  it('the rule says: no prices, amounts or discounts even from the knowledge base; an advisor prepares the quote; keep gathering data', () => {
    expect(NO_PRICES_GUIDANCE).toMatch(/never give prices, amounts/)
    expect(NO_PRICES_GUIDANCE).toMatch(/discounts/)
    expect(NO_PRICES_GUIDANCE).toMatch(/knowledge base/)
    expect(NO_PRICES_GUIDANCE).toMatch(/advisor will prepare their quotation/)
    expect(NO_PRICES_GUIDANCE).toMatch(/keep gathering the details of their project/)
  })

  it('collect_ai (extraction) and the nudge prompts carry it too, after the business context', () => {
    const extraction = buildExtractionPrompt({
      fields: [{ key: 'equipos', label: 'Equipos', required: true }],
      knownValues: {},
      systemContext: priceyContext,
    })
    expect(extraction.endsWith(NO_PRICES_GUIDANCE)).toBe(true)

    const nudge = buildNudgePrompt(priceyContext)
    expect(nudge.endsWith(NO_PRICES_GUIDANCE)).toBe(true)
  })
})

describe('reply language — Spanish by default, audio never switches it', () => {
  // Real case: a noise/spam voice note came back from Whisper as Korean
  // and the old "reply in the same language" rule made the bot answer in Korean.
  it('the shared rule defaults to Spanish and ignores transcriptions', () => {
    expect(REPLY_LANGUAGE_GUIDANCE).toContain('always reply in neutral Spanish by default')
    expect(REPLY_LANGUAGE_GUIDANCE).toContain('clearly WRITES a text message')
    expect(REPLY_LANGUAGE_GUIDANCE).toContain('voice-note transcription never changes the reply language')
  })

  it('every customer-facing prompt carries it and none mirrors the language blindly', () => {
    const prompts = [
      buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' }),
      buildSystemPrompt({ userPrompt: null, mode: 'draft' }),
      buildNudgePrompt(null),
    ]
    for (const p of prompts) {
      expect(p).toContain(REPLY_LANGUAGE_GUIDANCE)
      expect(p).not.toContain('same language the customer is writing in')
    }
    const extraction = buildExtractionPrompt({ fields: [], knownValues: {} })
    expect(extraction).toContain('reply in neutral Spanish')
    expect(extraction).toContain('never because of an audio transcription')
    expect(extraction).not.toContain('same language the customer is writing in')
  })
})

describe('not a lead — job seekers, suppliers, spam are routed, not kept by the bot', () => {
  it('auto-reply teaches the [[NO_LEAD]] marker; drafts do not', () => {
    expect(buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })).toContain(NOT_LEAD_SENTINEL)
    expect(buildSystemPrompt({ userPrompt: null, mode: 'draft' })).not.toContain(NOT_LEAD_SENTINEL)
  })

  it('collect_ai teaches not_lead', () => {
    expect(buildExtractionPrompt({ fields: [], knownValues: {} })).toContain('not_lead')
  })

  it('detects replies that turn the customer away from sales', () => {
    expect(looksLikeNotLeadReply('Las vacantes se publican en nuestras redes oficiales.')).toBe(true)
    expect(looksLikeNotLeadReply('Puedes enviar tu currículum a nuestras redes.')).toBe(true)
    expect(looksLikeNotLeadReply('Este WhatsApp es solo para consultas comerciales.')).toBe(true)
    expect(looksLikeNotLeadReply('Por ahora no trabajamos con nuevos proveedores.')).toBe(true)
  })

  it('does not flag normal sales replies', () => {
    expect(looksLikeNotLeadReply('¿En qué ciudad necesitas la mesa de trabajo?')).toBe(false)
    expect(looksLikeNotLeadReply('Claro, fabricamos campanas extractoras a medida.')).toBe(false)
    expect(looksLikeNotLeadReply('Un asesor te enviará la cotización.')).toBe(false)
  })
})

describe('Castor — no shipping to provinces', () => {
  const shippingContext = 'Hacemos envíos a todo el Perú por Shalom.'

  it('every customer-facing prompt carries the rule after the business context, right before the price rule', () => {
    const prompts = [
      buildSystemPrompt({ userPrompt: shippingContext, mode: 'auto_reply', knowledge: ['Enviamos a provincia'] }),
      buildSystemPrompt({ userPrompt: shippingContext, mode: 'draft' }),
      buildExtractionPrompt({
        fields: [{ key: 'equipos', label: 'Equipos', required: true }],
        knownValues: {},
        systemContext: shippingContext,
      }),
      buildNudgePrompt(shippingContext),
    ]
    for (const p of prompts) {
      expect(p).toContain(NO_PROVINCE_SHIPPING_GUIDANCE)
      expect(p.indexOf(NO_PROVINCE_SHIPPING_GUIDANCE)).toBeGreaterThan(p.indexOf(shippingContext))
      expect(p.endsWith(NO_PRICES_GUIDANCE)).toBe(true)
    }
  })

  it('the rule says no shipping to provinces nor through agencies', () => {
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/does NOT ship to provinces/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/Shalom, Olva/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/Lima Metropolitana AND Callao/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/Ventanilla/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/never invent them/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/does NOT do jobs in provinces/)
    expect(NO_PROVINCE_SHIPPING_GUIDANCE).toMatch(/does NOT sell melamine on its own/)
  })
})
