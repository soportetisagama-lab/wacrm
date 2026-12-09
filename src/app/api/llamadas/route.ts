import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findeLlamadaHabilitada } from '@/lib/finde-llamada/horario'
import { listarLlamadasHoy, puedeVerTodas } from '@/lib/finde-llamada/llamadas'

/**
 * GET → llamadas de hoy (flujo de fin de semana, lib/finde-llamada).
 * El asesor ve las suyas; líderes, jefe de línea, gerencia y
 * administradores, todas. Sin FINDE_LLAMADA=1 responde { activo: false }
 * sin tocar la base de datos.
 */
export async function GET() {
  try {
    const { accountId, userId, role } = await requireRole('agent')
    if (!findeLlamadaHabilitada()) {
      return NextResponse.json({ activo: false, todas: false, llamadas: [] })
    }
    const db = supabaseAdmin()
    const todas = await puedeVerTodas(db, accountId, userId, role)
    const llamadas = await listarLlamadasHoy(db, accountId, userId, todas)
    return NextResponse.json({ activo: true, todas, llamadas })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) console.error('[api/llamadas]', err)
    return res
  }
}
