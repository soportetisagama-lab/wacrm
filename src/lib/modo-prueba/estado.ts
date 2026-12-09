// ============================================================
// Modo prueba ("Probar bot"): estado compartido, sin imports de Node.
//
// El simulador (/probar-bot) ejecuta el motor real de flujos y la IA
// dentro de un contexto AsyncLocalStorage (lib/modo-prueba/servidor.ts).
// Mientras ese contexto está activo, todo efecto real queda bloqueado:
// los envíos a Meta devuelven un id falso y el mensaje solo se guarda en
// la BD, y la derivación, alertas, push, webhooks y Meta CAPI no corren.
//
// Este archivo no importa `node:async_hooks` a propósito: lo importan
// módulos que también llegan al navegador (p. ej. whatsapp/meta-api por
// INTERACTIVE_LIMITS). El AsyncLocalStorage real lo crea y lo registra en
// globalThis el módulo de servidor; aquí solo se lee. Si nunca se creó,
// no hay ningún contexto de prueba en este proceso: enModoPrueba() es false.
// ============================================================

export interface ContextoPrueba {
  /** Conversación de prueba que se está simulando (para las notas). */
  conversationId: string | null
  /**
   * "Simular fin de semana" del simulador: instante (ISO) que el flujo de
   * fin de semana (lib/finde-llamada) toma como "ahora". Null/ausente =
   * se usa la hora real y el interruptor FINDE_LLAMADA.
   */
  findeSimulado?: string | null
}

interface AlsLike {
  getStore(): ContextoPrueba | undefined
}

/** Clave global del AsyncLocalStorage (una sola instancia por proceso). */
export const CLAVE_ALS_PRUEBA = Symbol.for('wacrm.modoPrueba.als')

function als(): AlsLike | undefined {
  return (globalThis as Record<symbol, unknown>)[CLAVE_ALS_PRUEBA] as AlsLike | undefined
}

/** Contexto de prueba activo, o null fuera del simulador. */
export function contextoPrueba(): ContextoPrueba | null {
  return als()?.getStore() ?? null
}

/** True mientras corre el simulador "Probar bot" (efectos reales bloqueados). */
export function enModoPrueba(): boolean {
  return contextoPrueba() !== null
}

/** True si la fila (contacto o conversación) está marcada como de prueba (migración 101). */
export function esFilaPrueba(row: unknown): boolean {
  return (
    typeof row === 'object' &&
    row !== null &&
    (row as { es_prueba?: unknown }).es_prueba === true
  )
}

/** Id de mensaje falso para un envío simulado (nunca sale a Meta). */
export function idMensajePrueba(): string {
  return `prueba-${globalThis.crypto.randomUUID()}`
}

/** Error que lanza cualquier operación real que no tiene simulación. */
export class BloqueadoEnPruebaError extends Error {
  constructor(operacion: string) {
    super(`[Prueba] Bloqueado en modo prueba: ${operacion}`)
    this.name = 'BloqueadoEnPruebaError'
  }
}

/** Lanza si estamos en modo prueba. Para operaciones sin simulación posible. */
export function bloquearEnPrueba(operacion: string): void {
  if (enModoPrueba()) throw new BloqueadoEnPruebaError(operacion)
}

/** Hosts a los que se permite llamar en modo prueba: la BD (Supabase) y OpenAI. */
export function hostPermitidoEnPrueba(url: string, supabaseUrl: string | undefined): boolean {
  let host: string
  try {
    host = new URL(url).host
  } catch {
    return false
  }
  if (host === 'api.openai.com') return true
  if (supabaseUrl) {
    try {
      if (host === new URL(supabaseUrl).host) return true
    } catch {
      // URL de Supabase mal configurada: no se permite nada más.
    }
  }
  return false
}

// ---- Notas del simulador ----------------------------------------------

export const NOTA_DERIVACION_AUTO = 'Aquí se derivaría automáticamente a un asesor (XLR8).'
export const NOTA_DERIVACION_EXTRANJERO = 'Aquí se revisaría el número extranjero para derivarlo a un asesor o a ATC.'
export const NOTA_DERIVACION_FUERA_PERU = 'Aquí se derivaría a ATC (cliente fuera de Perú).'
export const NOTA_RECLASIFICACION = 'Aquí se reclasificaría el chat enviado a ATC.'
export const NOTA_TRASPASO = 'Aquí el bot pasaría el chat a un asesor (traspaso).'

/** Texto final de una nota del simulador. */
export function textoNotaPrueba(texto: string): string {
  return `[Prueba] ${texto}`
}
