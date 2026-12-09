import { AsyncLocalStorage } from 'node:async_hooks'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CLAVE_ALS_PRUEBA,
  BloqueadoEnPruebaError,
  contextoPrueba,
  enModoPrueba,
  esFilaPrueba,
  hostPermitidoEnPrueba,
  textoNotaPrueba,
  type ContextoPrueba,
} from './estado'

// ============================================================
// Modo prueba, lado servidor: crea el AsyncLocalStorage, instala la red
// de seguridad sobre fetch y guarda las notas del simulador.
// Ver lib/modo-prueba/estado.ts para el diseño.
// ============================================================

const CLAVE_FETCH_PRUEBA = Symbol.for('wacrm.modoPrueba.fetch')

function alsPrueba(): AsyncLocalStorage<ContextoPrueba> {
  const g = globalThis as Record<symbol, unknown>
  let als = g[CLAVE_ALS_PRUEBA] as AsyncLocalStorage<ContextoPrueba> | undefined
  if (!als) {
    als = new AsyncLocalStorage<ContextoPrueba>()
    g[CLAVE_ALS_PRUEBA] = als
  }
  return als
}

function urlDe(input: unknown): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  if (typeof input === 'object' && input !== null && 'url' in input) {
    return String((input as { url: unknown }).url)
  }
  return ''
}

/**
 * Red de seguridad: dentro del modo prueba, cualquier fetch a un host que
 * no sea Supabase u OpenAI se rechaza (Meta, TikTok, XLR8, webhooks de
 * clientes, otras líneas…). Fuera del modo prueba no cambia nada. Se
 * instala una sola vez por proceso.
 */
export function instalarRedPrueba(): void {
  const g = globalThis as Record<symbol, unknown>
  if (g[CLAVE_FETCH_PRUEBA]) return
  const original = globalThis.fetch
  if (typeof original !== 'function') return
  const conRed = function fetchConRedPrueba(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    if (enModoPrueba()) {
      const url = urlDe(input)
      if (!hostPermitidoEnPrueba(url, process.env.NEXT_PUBLIC_SUPABASE_URL)) {
        let host = url
        try {
          host = new URL(url).host
        } catch {
          // se informa la URL tal cual
        }
        console.warn('[modo prueba] fetch bloqueado:', host)
        return Promise.reject(new BloqueadoEnPruebaError(`fetch a ${host}`))
      }
    }
    return original(input, init)
  }
  // Conserva las marcas que Next.js pone en su fetch (p. ej. __nextPatched)
  // para que no lo vuelva a envolver.
  Object.assign(conRed, original)
  globalThis.fetch = conRed as typeof fetch
  g[CLAVE_FETCH_PRUEBA] = true
}

/** Ejecuta `fn` en modo prueba: ningún efecto real sale del servidor. */
export function runEnModoPrueba<T>(ctx: ContextoPrueba, fn: () => T): T {
  instalarRedPrueba()
  return alsPrueba().run(ctx, fn)
}

/**
 * Mensaje entrante REAL (webhook de Meta) de un contacto marcado como de
 * prueba: solo puede pasar si un cliente real escribe desde un celular
 * reservado del simulador (51 900 000 0NN). Se quita la marca al contacto
 * y a sus conversaciones para que nunca quede oculto ni sin respuesta.
 * Devuelve true si desmarcó. Nunca lanza; sin la migración 101 la fila no
 * trae es_prueba y no hace nada.
 */
export async function desmarcarPruebaSiEntranteReal(
  db: SupabaseClient,
  contact: { id?: unknown; es_prueba?: unknown } | null | undefined,
): Promise<boolean> {
  if (enModoPrueba() || !esFilaPrueba(contact) || typeof contact?.id !== 'string') return false
  const id = contact.id
  console.warn('[modo prueba] mensaje real de un contacto de prueba: se quita la marca', { contactId: id })
  try {
    const c = await db.from('contacts').update({ es_prueba: false }).eq('id', id)
    if (c.error) console.warn('[modo prueba] no se pudo desmarcar el contacto:', c.error.message)
    const v = await db.from('conversations').update({ es_prueba: false }).eq('contact_id', id)
    if (v.error) console.warn('[modo prueba] no se pudo desmarcar la conversación:', v.error.message)
  } catch (err) {
    console.warn('[modo prueba] no se pudo desmarcar:', err)
  }
  contact.es_prueba = false
  return true
}

/**
 * True si la conversación es la del simulador (contexto activo sobre ella
 * o `conversations.es_prueba`). Nunca lanza: sin la migración 101 la
 * columna no existe y devuelve false.
 */
export async function esConversacionPrueba(
  db: SupabaseClient,
  conversationId: string | null | undefined,
): Promise<boolean> {
  if (enModoPrueba()) return true
  if (!conversationId) return false
  try {
    const { data, error } = await db
      .from('conversations')
      .select('es_prueba')
      .eq('id', conversationId)
      .maybeSingle()
    if (error) return false
    return esFilaPrueba(data)
  } catch {
    return false
  }
}

/**
 * Ids de conversaciones de prueba dentro de `ids`. Sirve para sacarlas de
 * reportes y del aprendizaje. Nunca lanza: si falla (o falta la migración
 * 101) devuelve un conjunto vacío y no se excluye nada.
 */
export async function conversacionesPrueba(
  db: SupabaseClient,
  ids: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>()
  if (ids.length === 0) return out
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const lote = ids.slice(i, i + 200)
      const { data, error } = await db
        .from('conversations')
        .select('id, es_prueba')
        .in('id', lote)
        .eq('es_prueba', true)
      if (error || !Array.isArray(data)) return new Set()
      for (const row of data as { id?: unknown; es_prueba?: unknown }[]) {
        if (row.es_prueba === true && typeof row.id === 'string') out.add(row.id)
      }
    }
  } catch {
    return new Set()
  }
  return out
}

/**
 * Guarda una nota del simulador ("[Prueba] Aquí se derivaría…") que se
 * muestra en el chat de prueba. No es un mensaje: no entra al contexto
 * de la IA ni al inbox. No repite una nota idéntica en la misma
 * conversación (salvo `repetir`). Nunca lanza.
 */
export async function registrarNotaPrueba(
  db: SupabaseClient,
  conversationId: string | null | undefined,
  texto: string,
  opciones: { repetir?: boolean } = {},
): Promise<void> {
  const id = conversationId ?? contextoPrueba()?.conversationId ?? null
  if (!id) return
  const nota = textoNotaPrueba(texto)
  try {
    const { data: previa } = opciones.repetir
      ? { data: null }
      : await db.from('prueba_bot_notas').select('id').eq('conversation_id', id).eq('texto', nota).limit(1)
    if (Array.isArray(previa) && previa.length > 0) return
    const { error } = await db.from('prueba_bot_notas').insert({ conversation_id: id, texto: nota })
    if (error) console.warn('[modo prueba] no se pudo guardar la nota:', error.message)
  } catch (err) {
    console.warn('[modo prueba] no se pudo guardar la nota:', err)
  }
}
