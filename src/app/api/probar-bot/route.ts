import { NextResponse, after } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  FaltaMigracionPruebaError,
  guardarEntradaPrueba,
  listarMensajesPrueba,
  obtenerSesionPrueba,
  procesarEntradaPrueba,
  reiniciarPrueba,
  type EntradaPrueba,
} from '@/lib/probar-bot/simulador'
import { registrarNotaPrueba } from '@/lib/modo-prueba/servidor'

/**
 * Simulador "Probar bot" (solo administradores). Ver lib/probar-bot/simulador.ts.
 *
 *   GET    → mensajes y notas de la conversación de prueba del administrador.
 *   POST   → { text } o { reply_id, reply_title } (+ simular_finde opcional:
 *            prueba el flujo de fin de semana, lib/finde-llamada): el "cliente" escribe o toca
 *            un botón / fila de lista. Responde al instante; el bot procesa
 *            en segundo plano (con su espera de ráfaga) y el chat lo lee
 *            consultando GET.
 *   DELETE → Reiniciar: borra la conversación de prueba completa.
 *
 * Todo con el cliente service role: la conversación de prueba está oculta
 * por RLS para cualquier usuario (migración 101).
 */

// La IA espera la ráfaga (hasta ~15 s) y luego llama al modelo.
export const maxDuration = 60

const MAX_TEXTO = 4096

function errorResponse(err: unknown): NextResponse {
  if (err instanceof FaltaMigracionPruebaError) {
    return NextResponse.json({ error: err.message, falta_migracion: true }, { status: 503 })
  }
  const res = toErrorResponse(err)
  if (res.status !== 500) return res
  console.error('[probar-bot]', err)
  return NextResponse.json(
    { error: err instanceof Error ? err.message : 'Error inesperado' },
    { status: 500 },
  )
}

export async function GET() {
  try {
    const { accountId, userId } = await requireRole('admin')
    const db = supabaseAdmin()
    const sesion = await obtenerSesionPrueba(db, accountId, userId, false)
    if (!sesion) return NextResponse.json({ conversation_id: null, mensajes: [] })
    const mensajes = await listarMensajesPrueba(db, sesion.conversationId)
    return NextResponse.json({ conversation_id: sesion.conversationId, mensajes })
  } catch (err) {
    return errorResponse(err)
  }
}

function leerEntrada(body: unknown): EntradaPrueba | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  if (typeof b.reply_id === 'string' && b.reply_id.trim()) {
    const title = typeof b.reply_title === 'string' ? b.reply_title : ''
    return { kind: 'interactive', replyId: b.reply_id.slice(0, 256), replyTitle: title.slice(0, 256) }
  }
  if (typeof b.text === 'string' && b.text.trim()) {
    return { kind: 'text', text: b.text.slice(0, MAX_TEXTO) }
  }
  return null
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const body: unknown = await request.json().catch(() => null)
    const entrada = leerEntrada(body)
    const simularFinde =
      typeof body === 'object' && body !== null && (body as Record<string, unknown>).simular_finde === true
    if (!entrada) {
      return NextResponse.json({ error: 'Escribe un mensaje o toca una opción.' }, { status: 400 })
    }
    const db = supabaseAdmin()
    const sesion = await obtenerSesionPrueba(db, accountId, userId, true)
    if (!sesion) throw new Error('No se pudo iniciar la prueba.')
    const meta = await guardarEntradaPrueba(db, sesion, entrada)
    after(() =>
      procesarEntradaPrueba(db, sesion, entrada, meta, { simularFinde }).catch((err: unknown) => {
        console.error('[probar-bot] procesamiento falló:', err)
        // Que el chat de prueba no se quede en "El bot está respondiendo…".
        return registrarNotaPrueba(db, sesion.conversationId, 'Falló el procesamiento de este mensaje: revisa los logs del servidor.', {
          repetir: true,
        })
      }),
    )
    return NextResponse.json({ ok: true, conversation_id: sesion.conversationId })
  } catch (err) {
    return errorResponse(err)
  }
}

export async function DELETE() {
  try {
    const { accountId, userId } = await requireRole('admin')
    await reiniciarPrueba(supabaseAdmin(), accountId, userId)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return errorResponse(err)
  }
}
