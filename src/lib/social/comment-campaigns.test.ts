import { describe, expect, it } from 'vitest'

import { CAMPAIGN_TEMPLATES, nextDay } from './campaign-templates'
import { limaDay, parseCampaign, pickCampaign, type CommentCampaign } from './comment-campaigns'
import { commentReplyTextError } from './comments'

const NOW = Date.parse('2026-12-22T15:00:00Z')
const parse = (raw: unknown) => parseCampaign(raw, commentReplyTextError)

function campaign(overrides: Partial<CommentCampaign> = {}): CommentCampaign {
  return {
    id: 'k-1',
    name: 'Navidad',
    keywords: ['navidad', 'año nuevo'],
    public_text: 'pub',
    private_text: 'priv',
    starts_on: null,
    ends_on: '2026-12-25',
    enabled: true,
    ...overrides,
  }
}

describe('pickCampaign', () => {
  it.each(['NAVIDAD', 'Info de la campaña de Navidad!!', 'para AÑO NUEVO por favor'])('matches "%s"', (text) => {
    expect(pickCampaign([campaign()], text, NOW)?.id).toBe('k-1')
  })

  it.each(['info', 'navidadeño', '', null])('ignores %s', (text) => {
    expect(pickCampaign([campaign()], text, NOW)).toBeNull()
  })

  it('off or out of its dates: nothing', () => {
    expect(pickCampaign([campaign({ enabled: false })], 'navidad', NOW)).toBeNull()
    expect(pickCampaign([campaign({ ends_on: '2026-12-21' })], 'navidad', NOW)).toBeNull()
    expect(pickCampaign([campaign({ starts_on: '2026-12-23' })], 'navidad', NOW)).toBeNull()
  })

  it('the last day runs until midnight in Lima', () => {
    expect(pickCampaign([campaign()], 'navidad', Date.parse('2026-12-26T04:59:00Z'))).not.toBeNull()
    expect(pickCampaign([campaign()], 'navidad', Date.parse('2026-12-26T05:00:00Z'))).toBeNull()
  })

  it('the first of the list wins', () => {
    expect(pickCampaign([campaign({ id: 'new' }), campaign()], 'navidad', NOW)?.id).toBe('new')
  })
})

describe('parseCampaign', () => {
  const good = { name: ' Navidad ', keywords: [' navidad ', 'NAVIDAD', ''], public_text: 'Hola', private_text: 'Hola', starts_on: '', ends_on: '2026-12-25', enabled: true }

  it('cleans what it saves', () => {
    expect(parse(good)).toEqual({
      value: { ...good, name: 'Navidad', keywords: ['navidad'], starts_on: null },
    })
  })

  it.each([
    ['no name', { name: ' ' }],
    ['no words', { keywords: [''] }],
    ['a word of only symbols', { keywords: ['?'] }],
    ['too many words', { keywords: Array.from({ length: 31 }, (_, i) => `w${i}`) }],
    ['empty text', { private_text: ' ' }],
    ['a price', { private_text: 'Todo a S/ 500' }],
    ['an advisor promise', { private_text: 'Un asesor te llamará' }],
    ['an unfilled part', { private_text: 'Estamos en [escribe la dirección].' }],
    ['a day that does not exist', { ends_on: '2026-02-31' }],
    ['dates the wrong way round', { starts_on: '2026-12-26' }],
  ])('refuses %s', (_, patch) => {
    expect(parse({ ...good, ...patch })).toHaveProperty('error')
  })

  it.each([null, 'x', []])('refuses %s', (raw) => expect(parse(raw)).toHaveProperty('error'))
})

describe('templates', () => {
  it.each(CAMPAIGN_TEMPLATES.map((t) => [t.key, t] as const))('%s can be saved once filled in', (_, tpl) => {
    const filled = { ...tpl, private_text: tpl.private_text.replace(/\[.*\]/, 'av. Nicolás Ayllón 11654, Ate') }
    expect(parse({ ...filled, enabled: true })).toHaveProperty('value')
  })

  it('ends on the next time that day comes', () => {
    expect(nextDay('12-25', limaDay(NOW))).toBe('2026-12-25')
    expect(nextDay('01-06', limaDay(NOW))).toBe('2027-01-06')
  })
})
