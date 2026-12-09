import type { SupabaseClient } from '@supabase/supabase-js'

// ============================================================
// Líderes que reciben el escalado de las llamadas no hechas.
//
// LIDERES_LLAMADA: lista separada por comas de ids de usuario (uuid) o
// nombres tal como figuran en Perfiles. Por defecto, los líderes de
// Retail: "Miguel Flores,Lucero Ramos" (se buscan por nombre).
// ============================================================

export const LIDERES_POR_DEFECTO = ['Miguel Flores', 'Lucero Ramos']

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function lideresConfig(env: Record<string, string | undefined> = process.env): string[] {
  const raw = (env.LIDERES_LLAMADA ?? '').trim()
  if (!raw) return [...LIDERES_POR_DEFECTO]
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface PerfilLider {
  user_id: string
  full_name: string | null
}

/**
 * Ids de los líderes: los uuid se usan tal cual; un nombre coincide con
 * el perfil cuyo nombre completo contiene todas sus palabras (sin tildes
 * ni mayúsculas): "Miguel Flores" ↔ "Miguel Ángel Flores Díaz".
 */
export function resolverLideres(entradas: readonly string[], perfiles: readonly PerfilLider[]): PerfilLider[] {
  const out = new Map<string, PerfilLider>()
  for (const e of entradas) {
    if (UUID.test(e)) {
      const p = perfiles.find((x) => x.user_id === e)
      out.set(e, p ?? { user_id: e, full_name: null })
      continue
    }
    const palabras = normalizar(e).split(' ')
    for (const p of perfiles) {
      const nombre = ` ${normalizar(p.full_name ?? '')} `
      if (palabras.every((w) => nombre.includes(` ${w} `))) out.set(p.user_id, p)
    }
  }
  return [...out.values()]
}

/** Líderes de la cuenta (perfiles reales). Nunca lanza. */
export async function cargarLideres(db: SupabaseClient, accountId: string): Promise<PerfilLider[]> {
  try {
    const { data, error } = await db
      .from('profiles')
      .select('user_id, full_name')
      .eq('account_id', accountId)
    if (error) throw error
    return resolverLideres(lideresConfig(), (data ?? []) as PerfilLider[])
  } catch (err) {
    console.error('[finde-llamada] no se pudieron cargar los líderes:', err)
    return []
  }
}
