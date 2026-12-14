import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/flows/admin-client'

// Lo llama XLR8 (derivacion_cola.php, botón "Cola de derivación" de
// derivacion_auto.php) para mostrar los chats de WhatsApp de esta línea que
// esperan derivación y los que se intentaron derivar pero quedaron sin asesor.
// Solo lectura. Auth: header X-Derivar-Secret = DERIVAR_AUTO_SECRET.

function secretoValido(recibido: string | null): boolean {
  const esperado = process.env.DERIVAR_AUTO_SECRET?.trim()
  if (!esperado || !recibido) return false
  const a = Buffer.from(recibido)
  const b = Buffer.from(esperado)
  return a.length === b.length && timingSafeEqual(a, b)
}

interface FilaConversacion {
  id: string
  status: string | null
  derivacion_pendiente_at: string | null
  derivado_auto_at: string | null
  ai_handoff_summary: string | null
  contacts: { name: string | null; phone: string | null } | { name: string | null; phone: string | null }[] | null
}

/** Última línea de la nota de derivación (la más reciente). */
function ultimaNota(nota: string | null): string {
  const lineas = (nota ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  return lineas.at(-1) ?? ''
}

function aItem(c: FilaConversacion, desde: string | null) {
  const contacto = Array.isArray(c.contacts) ? c.contacts[0] : c.contacts
  return {
    id: c.id,
    nombre: contacto?.name?.trim() ?? '',
    celular: contacto?.phone ?? '',
    desde,
    nota: ultimaNota(c.ai_handoff_summary),
  }
}

const COLUMNAS = 'id, status, derivacion_pendiente_at, derivado_auto_at, ai_handoff_summary, contacts(name, phone)'

export async function GET(request: Request) {
  if (!secretoValido(request.headers.get('x-derivar-secret'))) {
    return NextResponse.json({ ok: false, motivo: 'no_autorizado' }, { status: 401 })
  }
  try {
    const db = supabaseAdmin()
    // En cola: esperan horario, cupo o su turno.
    const cola = await db
      .from('conversations')
      .select(COLUMNAS)
      .not('derivacion_pendiente_at', 'is', null)
      .is('derivado_auto_at', null)
      .order('derivacion_pendiente_at', { ascending: true })
      .limit(200)
    if (cola.error) throw new Error(cola.error.message)

    // Sin asignar tras derivar (últimas 48 h): se intentó derivar y el chat
    // sigue abierto sin asesor (p. ej. alerta para la ATC o una respuesta
    // rara de XLR8).
    const desde48h = new Date(Date.now() - 48 * 3600_000).toISOString()
    const sinAsignar = await db
      .from('conversations')
      .select(COLUMNAS)
      .gte('derivado_auto_at', desde48h)
      .is('assigned_agent_id', null)
      .is('derivacion_pendiente_at', null)
      .in('status', ['open', 'pending'])
      .eq('es_prueba', false)
      .order('derivado_auto_at', { ascending: true })
      .limit(200)
    if (sinAsignar.error) throw new Error(sinAsignar.error.message)

    return NextResponse.json(
      {
        ok: true,
        cola: ((cola.data ?? []) as FilaConversacion[]).map((c) => aItem(c, c.derivacion_pendiente_at)),
        sin_asignar: ((sinAsignar.data ?? []) as FilaConversacion[]).map((c) => aItem(c, c.derivado_auto_at)),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (err) {
    console.error('[cola-derivacion]', err instanceof Error ? err.message : err)
    return NextResponse.json({ ok: false, motivo: 'error' }, { status: 500 })
  }
}
