import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findeLlamadaHabilitada } from '@/lib/finde-llamada/horario'
import { marcarLlamado } from '@/lib/finde-llamada/llamadas'

/** POST → "Ya llamé" (asesor asignado, líder o administrador). */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { accountId, userId, role } = await requireRole('agent')
    if (!findeLlamadaHabilitada()) {
      return NextResponse.json({ error: 'Las llamadas programadas no están activas.' }, { status: 404 })
    }
    const { id } = await params
    const r = await marcarLlamado(supabaseAdmin(), accountId, userId, role, id)
    if (r === 'no_encontrada') return NextResponse.json({ error: 'No se encontró la llamada.' }, { status: 404 })
    if (r === 'sin_permiso') return NextResponse.json({ error: 'Esta llamada no es tuya.' }, { status: 403 })
    return NextResponse.json({ ok: true })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) console.error('[api/llamadas/llamado]', err)
    return res
  }
}
