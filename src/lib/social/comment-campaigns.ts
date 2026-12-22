// ============================================================
// Comment campaigns (migration 106): "if the comment says 'navidad',
// answer with these texts instead of the general ones". They only choose
// the texts: whether, when and how often a comment is answered is decided
// in ./comments, as always.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { cleanHideWords, matchHideWord } from './comment-classify'

export const MAX_CAMPAIGNS = 50
export const MAX_CAMPAIGN_KEYWORDS = 30
export const MAX_CAMPAIGN_NAME = 60

export interface CommentCampaign {
  id: string
  name: string
  keywords: string[]
  public_text: string
  private_text: string
  /** Lima calendar days (YYYY-MM-DD), both included. Null = no limit. */
  starts_on: string | null
  ends_on: string | null
  enabled: boolean
}

export type CampaignInput = Omit<CommentCampaign, 'id'>

const COLUMNS = 'id, name, keywords, public_text, private_text, starts_on, ends_on, enabled'

export function limaDay(now: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date(now))
}

/** Newest first. Null when they can't be read (before migration 106). */
export async function listCampaigns(db: SupabaseClient, accountId: string): Promise<CommentCampaign[] | null> {
  const { data, error } = await db
    .from('social_comment_campaigns')
    .select(COLUMNS)
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[comment-campaigns] not read:', error.message)
    return null
  }
  return (data ?? []) as CommentCampaign[]
}

/** The newest running campaign with one of its words in the comment. */
export function pickCampaign(
  campaigns: readonly CommentCampaign[],
  text: string | null | undefined,
  now: number,
): CommentCampaign | null {
  if (!text?.trim()) return null
  const today = limaDay(now)
  return (
    campaigns.find(
      (c) =>
        c.enabled &&
        (!c.starts_on || c.starts_on <= today) &&
        (!c.ends_on || c.ends_on >= today) &&
        matchHideWord(text, c.keywords) !== null,
    ) ?? null
  )
}

export async function findCampaign(
  db: SupabaseClient,
  accountId: string,
  text: string | null | undefined,
  now: number,
): Promise<CommentCampaign | null> {
  if (!text?.trim()) return null
  return pickCampaign((await listCampaigns(db, accountId)) ?? [], text, now)
}

function parseDay(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? value : undefined
}

/** Validates what the admin sends. `textError` is ./comments' own check. */
export function parseCampaign(
  raw: unknown,
  textError: (text: string) => string | null,
): { value: CampaignInput } | { error: string } {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>

  const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim() : ''
  if (!name || name.length > MAX_CAMPAIGN_NAME) {
    return { error: `Escribe un nombre de hasta ${MAX_CAMPAIGN_NAME} caracteres.` }
  }

  const keywords = cleanHideWords(input.keywords)
  if (!keywords || keywords.length === 0 || keywords.length > MAX_CAMPAIGN_KEYWORDS) {
    return { error: `Escribe entre 1 y ${MAX_CAMPAIGN_KEYWORDS} palabras o frases, de 40 caracteres como máximo.` }
  }

  const texts: string[] = []
  for (const value of [input.public_text, input.private_text]) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (!text) return { error: 'Los textos no pueden quedar vacíos.' }
    if (/\[[^\]]*\]/.test(text)) return { error: 'Completa la parte del texto que está entre corchetes.' }
    const problem = textError(text)
    if (problem) return { error: problem }
    texts.push(text)
  }

  const starts_on = parseDay(input.starts_on)
  const ends_on = parseDay(input.ends_on)
  if (starts_on === undefined || ends_on === undefined) return { error: 'Revisa las fechas.' }
  if (starts_on && ends_on && ends_on < starts_on) {
    return { error: 'La fecha final no puede ser anterior a la inicial.' }
  }

  return {
    value: {
      name,
      keywords,
      public_text: texts[0],
      private_text: texts[1],
      starts_on,
      ends_on,
      enabled: input.enabled === true,
    },
  }
}
