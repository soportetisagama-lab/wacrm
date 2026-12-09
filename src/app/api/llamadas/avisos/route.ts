import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findeLlamadaHabilitada } from '@/lib/finde-llamada/horario'
import { avisosLlamadas } from '@/lib/finde-llamada/llamadas'

/**
 * GET → avisos del CRM del usuario: "Llamar ahora a …" (asesor) y
 * llamadas escaladas sin hacer (líderes, LIDERES_LLAMADA). Sin
 * FINDE_LLAMADA=1 responde { activo: false }.
 */
export async function GET() {
  try {
    const { accountId, userId } = await requireRole('agent')
    if (!findeLlamadaHabilitada()) return NextResponse.json({ activo: false, avisos: [] })
    const avisos = await avisosLlamadas(supabaseAdmin(), accountId, userId)
    return NextResponse.json({ activo: true, avisos })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) console.error('[api/llamadas/avisos]', err)
    return res
  }
}
