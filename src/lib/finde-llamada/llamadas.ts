import type { SupabaseClient } from '@supabase/supabase-js'
import { hasMinRole, type AccountRole } from '@/lib/auth/roles'
import { datosDe } from './datos'
import {
  accionLlamada,
  findeLlamadaHabilitada,
  horaCortaDe,
  instanteLima,
  partesLima,
  type EstadoLlamada,
} from './horario'
import { cargarLideres } from './lideres'

// ============================================================
// Llamadas programadas (migración 102): cron de avisos/escalado, panel
// "Llamadas de hoy", avisos del CRM y "Ya llamé". Todo apagado sin
// FINDE_LLAMADA=1.
// ============================================================

type Db = SupabaseClient

const LOG = '[llamadas]'

export interface LlamadaVista {
  id: string
  conversation_id: string
  contact_id: string
  nombre: string
  telefono: string | null
  hora_programada: string
  /** "10:00" (hora de Lima) */
  hora: string
  estado: EstadoLlamada
  asignado_a: string | null
  asesor: string | null
  resumen: string
  datos: ReturnType<typeof datosDe>
  avisado_at: string | null
  escalado_at: string | null
  llamado_at: string | null
}

function faltaTabla(err: { code?: string; message?: string } | null): boolean {
  return !!err && (err.code === '42P01' || err.code === 'PGRST205' || /llamadas_programadas/.test(err.message ?? ''))
}

// ---- Cron ------------------------------------------------------------------

const g = globalThis as { __wacrmLlamadas?: { corriendo: boolean; ultima: number } }

/**
 * Cada pasada del cron de flujos (≈1 min): avisa al asesor cuando llega la
 * hora y escala a los líderes a los 15 min sin "Ya llamé" (o de inmediato
 * si el chat no tiene asesor). Nunca lanza.
 */
export async function runLlamadasSiToca(db: Db, now: Date = new Date()): Promise<void> {
  if (!findeLlamadaHabilitada()) return
  const s = (g.__wacrmLlamadas ??= { corriendo: false, ultima: 0 })
  if (s.corriendo || now.getTime() - s.ultima < 45_000) return
  s.corriendo = true
  s.ultima = now.getTime()
  try {
    const { data, error } = await db
      .from('llamadas_programadas')
      .select('id, estado, hora_programada, avisado_at, asignado_a, conversation:conversations(assigned_agent_id)')
      .eq('estado', 'pendiente')
      .lte('hora_programada', now.toISOString())
      .limit(200)
    if (error) {
      if (!faltaTabla(error)) console.error(LOG, error.message)
      return
    }
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const conv = (Array.isArray(row.conversation) ? row.conversation[0] : row.conversation) as
        | { assigned_agent_id: string | null }
        | null
      const asesor = conv?.assigned_agent_id ?? null
      const ll = {
        estado: row.estado as EstadoLlamada,
        hora_programada: String(row.hora_programada),
        avisado_at: (row.avisado_at as string | null) ?? null,
        asignado_a: (row.asignado_a as string | null) ?? null,
      }
      const accion = accionLlamada(ll, now, asesor ?? ll.asignado_a)
      if (!accion) continue
      const ahora = now.toISOString()
      const cambios =
        accion === 'avisar'
          ? { asignado_a: asesor ?? ll.asignado_a, avisado_at: ahora, updated_at: ahora }
          : { estado: 'escalado', escalado_at: ahora, asignado_a: asesor ?? ll.asignado_a, updated_at: ahora }
      const { error: upErr } = await db
        .from('llamadas_programadas')
        .update(cambios)
        .eq('id', String(row.id))
        .eq('estado', 'pendiente')
      if (upErr) console.error(LOG, accion, upErr.message)
      else console.log(LOG, accion, row.id)
    }
  } catch (err) {
    console.error(LOG, err)
  } finally {
    s.corriendo = false
  }
}

// ---- Lectura para la interfaz ---------------------------------------------

export async function esLiderLlamadas(db: Db, accountId: string, userId: string): Promise<boolean> {
  return (await cargarLideres(db, accountId)).some((l) => l.user_id === userId)
}

/** Líderes, jefe de línea, gerencia y administradores ven todas las llamadas. */
export async function puedeVerTodas(db: Db, accountId: string, userId: string, role: AccountRole): Promise<boolean> {
  return hasMinRole(role, 'jefe_linea') || (await esLiderLlamadas(db, accountId, userId))
}

async function aVista(db: Db, rows: Record<string, unknown>[]): Promise<LlamadaVista[]> {
  const ids = [...new Set(rows.map((r) => r.asignado_a).filter((v): v is string => typeof v === 'string'))]
  const nombres = new Map<string, string>()
  if (ids.length) {
    const { data } = await db.from('profiles').select('user_id, full_name').in('user_id', ids)
    for (const p of (data ?? []) as { user_id: string; full_name: string | null }[]) {
      if (p.full_name) nombres.set(p.user_id, p.full_name)
    }
  }
  return rows.map((r) => {
    const contacto = (Array.isArray(r.contact) ? r.contact[0] : r.contact) as
      | { name: string | null; phone: string | null }
      | null
    const datos = datosDe(r.datos)
    const asignado = (r.asignado_a as string | null) ?? null
    return {
      id: String(r.id),
      conversation_id: String(r.conversation_id),
      contact_id: String(r.contact_id),
      nombre: contacto?.name || datos.nombre || contacto?.phone || 'Cliente',
      telefono: contacto?.phone ?? null,
      hora_programada: String(r.hora_programada),
      hora: horaCortaDe(new Date(String(r.hora_programada))),
      estado: r.estado as EstadoLlamada,
      asignado_a: asignado,
      asesor: asignado ? (nombres.get(asignado) ?? null) : null,
      resumen: [datos.tipo, datos.detalle, datos.rubro, datos.ubicacion === 'lima' ? 'Lima' : datos.ubicacion === 'provincia' ? 'Provincia' : null]
        .filter(Boolean)
        .join(' · '),
      datos,
      avisado_at: (r.avisado_at as string | null) ?? null,
      escalado_at: (r.escalado_at as string | null) ?? null,
      llamado_at: (r.llamado_at as string | null) ?? null,
    }
  })
}

const SELECT_VISTA =
  'id, conversation_id, contact_id, hora_programada, estado, asignado_a, datos, avisado_at, escalado_at, llamado_at, contact:contacts(name, phone), conversation:conversations(assigned_agent_id)'

/**
 * Llamadas de hoy (hora de Lima), ordenadas por hora. El asesor ve las
 * suyas (asignadas o de chats que tiene asignados); los líderes y
 * administradores, todas.
 */
export async function listarLlamadasHoy(
  db: Db,
  accountId: string,
  userId: string,
  todas: boolean,
  now: Date = new Date(),
): Promise<LlamadaVista[]> {
  const hoy = partesLima(now).fecha
  const { data, error } = await db
    .from('llamadas_programadas')
    .select(SELECT_VISTA)
    .eq('account_id', accountId)
    .gte('hora_programada', instanteLima(hoy, 0).toISOString())
    .lt('hora_programada', new Date(instanteLima(hoy, 0).getTime() + 24 * 60 * 60_000).toISOString())
    .order('hora_programada', { ascending: true })
    .limit(500)
  if (error) {
    if (faltaTabla(error)) return []
    throw new Error(error.message)
  }
  const rows = ((data ?? []) as Record<string, unknown>[]).filter((r) => {
    if (todas) return true
    const conv = (Array.isArray(r.conversation) ? r.conversation[0] : r.conversation) as
      | { assigned_agent_id: string | null }
      | null
    return r.asignado_a === userId || conv?.assigned_agent_id === userId
  })
  return aVista(db, rows)
}

export interface AvisoLlamada {
  id: string
  tipo: 'llamar' | 'escalada'
  nombre: string
  hora: string
  conversation_id: string
  asesor: string | null
}

/** Avisos del CRM para el usuario: "Llamar ahora" (asesor) y escaladas (líderes). */
export async function avisosLlamadas(db: Db, accountId: string, userId: string): Promise<AvisoLlamada[]> {
  const avisos: AvisoLlamada[] = []
  const { data: mias, error } = await db
    .from('llamadas_programadas')
    .select(SELECT_VISTA)
    .eq('account_id', accountId)
    .eq('estado', 'pendiente')
    .eq('asignado_a', userId)
    .not('avisado_at', 'is', null)
    .limit(20)
  if (error) {
    if (faltaTabla(error)) return []
    throw new Error(error.message)
  }
  for (const v of await aVista(db, (mias ?? []) as Record<string, unknown>[])) {
    avisos.push({ id: v.id, tipo: 'llamar', nombre: v.nombre, hora: v.hora, conversation_id: v.conversation_id, asesor: v.asesor })
  }
  if (await esLiderLlamadas(db, accountId, userId)) {
    const { data: esc } = await db
      .from('llamadas_programadas')
      .select(SELECT_VISTA)
      .eq('account_id', accountId)
      .eq('estado', 'escalado')
      .gte('escalado_at', new Date(Date.now() - 24 * 60 * 60_000).toISOString())
      .limit(20)
    for (const v of await aVista(db, (esc ?? []) as Record<string, unknown>[])) {
      avisos.push({ id: v.id, tipo: 'escalada', nombre: v.nombre, hora: v.hora, conversation_id: v.conversation_id, asesor: v.asesor })
    }
  }
  return avisos
}

/** "Ya llamé": el asesor asignado, un líder o un administrador. */
export async function marcarLlamado(
  db: Db,
  accountId: string,
  userId: string,
  role: AccountRole,
  id: string,
): Promise<'ok' | 'no_encontrada' | 'sin_permiso'> {
  const { data, error } = await db
    .from('llamadas_programadas')
    .select('id, asignado_a, estado, conversation:conversations(assigned_agent_id)')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) return 'no_encontrada'
  const row = data as Record<string, unknown>
  const conv = (Array.isArray(row.conversation) ? row.conversation[0] : row.conversation) as
    | { assigned_agent_id: string | null }
    | null
  const propia = row.asignado_a === userId || conv?.assigned_agent_id === userId
  if (!propia && !(await puedeVerTodas(db, accountId, userId, role))) return 'sin_permiso'
  const ahora = new Date().toISOString()
  const { error: upErr } = await db
    .from('llamadas_programadas')
    .update({ estado: 'llamado', llamado_at: ahora, llamado_por: userId, updated_at: ahora })
    .eq('id', id)
  if (upErr) throw new Error(upErr.message)
  return 'ok'
}
