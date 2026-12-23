'use client';

import { useEffect, useRef, useState } from 'react';
import { MessageCircleOff, RotateCcw, TreePine } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  minutoAIso,
  PASOS_NAVIDAD,
  RESPUESTAS_LIBRES,
  simularNavidad,
  TEXTO_RECORDATORIO,
  type EventoNavidad,
} from '@/lib/navidad/secuencia';
import { Burbuja, type MensajePrueba } from './probar-bot-chat';

// Prueba de los mensajes de Navidad: se avanza del 25 al 27 de diciembre
// tocando los botones como cliente. Corre solo en el navegador: no se
// envía ni se guarda nada.

/** Termina en "a. m." o "p. m.": no agregar otro punto después. */
function fechaHora(minuto: number): string {
  return new Date(minutoAIso(minuto)).toLocaleString('es-PE', {
    timeZone: 'America/Lima',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function aMinutos(hora: string): number {
  const [h, m] = hora.split(':').map(Number);
  return h * 60 + m;
}

function aMensaje(e: EventoNavidad, id: string): MensajePrueba {
  const base: MensajePrueba = {
    id,
    tipo: 'nota',
    sender_type: 'sistema',
    content_type: 'text',
    content_text: null,
    media_url: null,
    filename: null,
    interactive_payload: null,
    interactive_reply_id: null,
    ai_generated: false,
    created_at: minutoAIso(e.minuto),
  };
  switch (e.tipo) {
    case 'mensaje':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'bot',
        content_type: PASOS_NAVIDAD[e.paso].imagen ? 'image' : 'interactive',
        media_url: PASOS_NAVIDAD[e.paso].imagen ?? null,
        interactive_payload: PASOS_NAVIDAD[e.paso].mensaje,
      };
    case 'recordatorio':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'bot',
        content_type: 'interactive',
        interactive_payload: { ...PASOS_NAVIDAD[e.paso].mensaje, body: TEXTO_RECORDATORIO },
      };
    case 'cliente':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'customer',
        content_type: e.botonId ? 'interactive' : 'text',
        content_text: e.texto,
        interactive_reply_id: e.botonId,
      };
    case 'respuesta':
      return { ...base, tipo: 'mensaje', sender_type: 'bot', content_text: e.texto };
    case 'silencio':
      return { ...base, content_text: '[Prueba] El cliente no respondió.' };
    case 'cerrado':
      return {
        ...base,
        content_text: `[Prueba] ${fechaHora(e.minuto)} Desde aquí no le podemos escribir, pero el mensaje sigue en su WhatsApp. Si responde, el chat se vuelve a abrir 24 horas.`,
      };
  }
}

export function ProbarNavidad() {
  const [hora, setHora] = useState('16:00');
  const [respuestas, setRespuestas] = useState<(string | null)[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);

  const { eventos, pasoActivo, cerrado, cierre, llegaAlLunes } = simularNavidad(aMinutos(hora), respuestas);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [respuestas]);

  const responder = (r: string | null) => setRespuestas((prev) => [...prev, r]);

  // Los botones de un mensaje ya respondido no hacen nada.
  const tocar = (id: string) => {
    if (pasoActivo === null) return;
    if (!PASOS_NAVIDAD[pasoActivo].mensaje.buttons.some((b) => b.id === id)) return;
    responder(id);
  };

  return (
    <div className="flex h-[calc(100dvh-14rem)] min-h-[28rem] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <TreePine className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">Mensajes del 25 al 27 de diciembre</p>
            <p className="text-xs text-muted-foreground">Modo prueba: nada sale por WhatsApp</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="navidad-hora" className="text-xs text-muted-foreground">
            El cliente escribió el 24 a las
          </label>
          <Input
            id="navidad-hora"
            type="time"
            value={hora}
            onChange={(e) => {
              if (!e.target.value) return;
              setHora(e.target.value);
              setRespuestas([]);
            }}
            className="w-32"
          />
          <Button variant="outline" size="sm" onClick={() => setRespuestas([])}>
            <RotateCcw className="mr-1.5 h-4 w-4" /> Reiniciar
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 space-y-2 overflow-y-auto bg-muted/30 px-3 py-4 sm:px-6">
        {eventos.map((e, i) => (
          <div key={i} className="space-y-2">
            {((e.tipo === 'mensaje' && !PASOS_NAVIDAD[e.paso].seguimiento) ||
              e.tipo === 'recordatorio') && (
              <p className="pt-2 text-center text-xs font-medium text-muted-foreground first-letter:uppercase">
                {fechaHora(e.minuto)}
              </p>
            )}
            <Burbuja
              m={aMensaje(e, `navidad-${i}`)}
              onOpcion={(op) => tocar(op.id)}
              onAbrirLista={() => {}}
            />
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-4 py-3">
        <p className="text-sm text-foreground">
          {pasoActivo !== null
            ? cerrado
              ? 'El cliente todavía puede responder y el chat se vuelve a abrir. Pruébalo:'
              : 'Toca un botón del mensaje o responde con otra cosa. Todo mantiene el chat abierto 24 horas más:'
            : llegaAlLunes
              ? `✅ El chat llega abierto al lunes. El asesor puede escribirle hasta el ${fechaHora(cierre)}`
              : `⚠️ El chat se cierra antes de que vuelvan los asesores: ${fechaHora(cierre)} Si el cliente vuelve a escribir, se abre otra vez.`}
        </p>
        {pasoActivo !== null && (
          <div className="flex flex-wrap items-center gap-2">
            {RESPUESTAS_LIBRES.map((l) => (
              <Button key={l.id} variant="outline" size="sm" onClick={() => responder(l.id)}>
                {l.title}
              </Button>
            ))}
            {!cerrado && (
              <Button variant="outline" size="sm" onClick={() => responder(null)}>
                <MessageCircleOff className="mr-1.5 h-4 w-4" /> No responde
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
