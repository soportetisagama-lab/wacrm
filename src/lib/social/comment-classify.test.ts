import { describe, expect, it } from 'vitest'

import {
  DEFAULT_HIDE_WORDS,
  cleanHideWords,
  decideComment,
  matchHideWord,
  parseClassificationAnswer,
  type CommentCategory,
} from './comment-classify'

const sure = (category: CommentCategory) => ({ category, sure: true })

describe('matchHideWord', () => {
  const match = (text: string) => matchHideWord(text, DEFAULT_HIDE_WORDS)
  it('ignores case, accents and stretched letters', () => {
    expect(match('ESTAFA total')).toBe('estafa')
    expect(match('son unos LADRON')).toBe('ladrón')
    expect(match('putaaaa')).toBe('puta')
    expect(match('¿No es estafa?')).toBe('estafa')
  })
  it('matches whole words and phrases only', () => {
    expect(match('una disputa por el computador')).toBeNull()
    expect(match('la concha  tu madre')).toBe('concha tu madre')
    expect(match('¿Tienen planchas?')).toBeNull()
  })
  it('keeps ñ apart from n and double letters apart from single ones', () => {
    expect(matchHideWord('un cono de acero', ['coño'])).toBeNull()
    expect(matchHideWord('pero quiero', ['perro'])).toBeNull()
  })
  it('treats the word as text, not as a pattern', () => {
    expect(matchHideWord('hola', ['h.la'])).toBeNull()
    expect(matchHideWord('usa c++ (ya)', ['c++ (ya)'])).toBe('c++ (ya)')
  })
})

describe('cleanHideWords', () => {
  it('trims and removes duplicates', () => {
    expect(cleanHideWords([' Estafa ', 'estafa', '', 'mal  servicio'])).toEqual(['Estafa', 'mal servicio'])
    expect(cleanHideWords([])).toEqual([])
  })
  it('refuses what is not a usable list', () => {
    expect(cleanHideWords('estafa')).toBeNull()
    expect(cleanHideWords([1])).toBeNull()
    expect(cleanHideWords(['?'])).toBeNull()
    expect(cleanHideWords(['x'.repeat(41)])).toBeNull()
    expect(cleanHideWords(Array.from({ length: 201 }, (_, i) => `p${i}`))).toBeNull()
  })
})

describe('decideComment', () => {
  it('follows the approved table', () => {
    const row = (c: CommentCategory) => {
      const d = decideComment(sure(c), null)
      return [d.hide, d.dm, d.alert, d.asToday]
    }
    expect(row('insulto')).toEqual([true, false, null, false])
    expect(row('spam')).toEqual([true, false, null, false])
    expect(row('reclamo')).toEqual([true, false, 'reclamo', false])
    expect(row('duda')).toEqual([true, true, null, false])
    expect(row('critica')).toEqual([true, true, null, false])
    expect(row('consulta')).toEqual([false, true, null, false])
    expect(decideComment(sure('consulta'), null).publicReply).toBe(true)
    expect(decideComment(sure('critica'), null).publicReply).toBe(false)
    expect(row('elogio')).toEqual([false, false, null, true])
    expect(row('otro')).toEqual([false, false, null, true])
  })
  it('a listed word always hides', () => {
    expect(decideComment(sure('elogio'), 'puta')).toMatchObject({ hide: true, dm: false })
    expect(decideComment(sure('duda'), 'estafa')).toMatchObject({ hide: true, dm: true })
    expect(decideComment(sure('consulta'), 'estafa')).toMatchObject({ hide: true, dm: true, publicReply: false })
    expect(decideComment(null, 'estafa')).toMatchObject({ hide: true, alert: 'sin_ia' })
  })
  it('without a clear answer nothing is hidden: message and alert', () => {
    expect(decideComment(null, null)).toMatchObject({ hide: false, dm: true, alert: 'sin_ia' })
    expect(decideComment({ category: 'insulto', sure: false }, null)).toMatchObject({
      hide: false,
      dm: true,
      alert: 'dudoso',
    })
  })
})

describe('parseClassificationAnswer', () => {
  it('accepts only the closed list', () => {
    expect(parseClassificationAnswer({ categoria: 'reclamo', seguro: true })).toEqual(sure('reclamo'))
    expect(parseClassificationAnswer({ categoria: 'borrar', seguro: true })).toBeNull()
    expect(parseClassificationAnswer(null)).toBeNull()
  })
})

describe('complaints are never written to in private', () => {
  it('whether the AI is sure or not, with or without a listed word', () => {
    for (const sure of [true, false]) {
      for (const word of [null, 'estafa']) {
        expect(decideComment({ category: 'reclamo', sure }, word).dm).toBe(false)
      }
    }
    // A probable complaint is hidden like a clear one.
    expect(decideComment({ category: 'reclamo', sure: false }, null)).toMatchObject({ hide: true, alert: 'reclamo' })
  })
})
