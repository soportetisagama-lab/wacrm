'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Bot, CalendarClock, FlaskConical, List, Loader2, RotateCcw, Send, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';

// Simulador "Probar bot": el administrador escribe como cliente y el bot
// real responde (flujos + IA) sin enviar nada por WhatsApp. El servidor
// procesa en segundo plano; aquí se consulta la conversación cada pocos
// segundos para mostrar las respuestas, también las que llegan tarde
// (espera de ráfaga, recordatorios).

export interface MensajePrueba {
  id: string;
  tipo: 'mensaje' | 'nota';
  sender_type: 'customer' | 'agent' | 'bot' | 'sistema';
  content_type: string;
  content_text: string | null;
  media_url: string | null;
  filename: string | null;
  interactive_payload: InteractiveMessagePayload | null;
  interactive_reply_id: string | null;
  ai_generated: boolean;
  created_at: string;
}

type Opcion = { id: string; title: string };

/** Consulta rápida mientras se espera la respuesta del bot; lenta el resto del tiempo. */
const POLL_RAPIDO_MS = 1500;
const POLL_LENTO_MS = 5000;
/** Tiempo máximo de espera "rápida" tras enviar (ráfaga de la IA + modelo). */
const ESPERA_MAX_MS = 45_000;
/** Preferencia "Simular fin de semana" (solo en este navegador). */
const CLAVE_SIMULAR_FINDE = 'wacrm:probar-bot:simular-finde';

function hora(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function ProbarBotChat() {
  const [mensajes, setMensajes] = useState<MensajePrueba[]>([]);
  const [cargando, setCargando] = useState(true);
  const [texto, setTexto] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [esperandoDesde, setEsperandoDesde] = useState<number | null>(null);
  const [faltaMigracion, setFaltaMigracion] = useState<string | null>(null);
  const [confirmarReinicio, setConfirmarReinicio] = useState(false);
  const [reiniciando, setReiniciando] = useState(false);
  const [lista, setLista] = useState<MensajePrueba | null>(null);
  // "Simular fin de semana": activa el flujo de fin de semana (saludo
  // corto, datos y hora de la llamada del lunes) solo en esta prueba.
  const [simularFinde, setSimularFinde] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const ultimoConteo = useRef(0);

  const cargar = useCallback(async () => {
    try {
      const res = await fetch('/api/probar-bot', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.falta_migracion) setFaltaMigracion(String(data.error ?? ''));
        return;
      }
      setFaltaMigracion(null);
      const lista = (data?.mensajes ?? []) as MensajePrueba[];
      setMensajes(lista);
      // Llegó algo del bot (o una nota) después del último envío: deja de esperar rápido.
      const ultimo = lista[lista.length - 1];
      if (ultimo && ultimo.sender_type !== 'customer') setEsperandoDesde(null);
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      try {
        setSimularFinde(localStorage.getItem(CLAVE_SIMULAR_FINDE) === '1');
      } catch {
        // Sin localStorage: queda apagado.
      }
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

  const cambiarSimularFinde = (v: boolean) => {
    setSimularFinde(v);
    try {
      localStorage.setItem(CLAVE_SIMULAR_FINDE, v ? '1' : '0');
    } catch {
      // Solo es una preferencia local.
    }
  };

  useEffect(() => {
    const rapido = esperandoDesde !== null && Date.now() - esperandoDesde < ESPERA_MAX_MS;
    const id = window.setInterval(
      () => {
        if (document.visibilityState !== 'visible') return;
        if (esperandoDesde !== null && Date.now() - esperandoDesde >= ESPERA_MAX_MS) {
          setEsperandoDesde(null);
        }
        void cargar();
      },
      rapido ? POLL_RAPIDO_MS : POLL_LENTO_MS,
    );
    return () => window.clearInterval(id);
  }, [cargar, esperandoDesde]);

  useEffect(() => {
    if (mensajes.length !== ultimoConteo.current) {
      ultimoConteo.current = mensajes.length;
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    }
  }, [mensajes]);

  const enviar = useCallback(
    async (body: { text: string } | { reply_id: string; reply_title: string }) => {
      if (enviando) return;
      setEnviando(true);
      const visible = 'text' in body ? body.text : body.reply_title;
      const temporal: MensajePrueba = {
        id: `temp-${Date.now()}`,
        tipo: 'mensaje',
        sender_type: 'customer',
        content_type: 'text' in body ? 'text' : 'interactive',
        content_text: visible,
        media_url: null,
        filename: null,
        interactive_payload: null,
        interactive_reply_id: 'reply_id' in body ? body.reply_id : null,
        ai_generated: false,
        created_at: new Date().toISOString(),
      };
      setMensajes((prev) => [...prev, temporal]);
      try {
        const res = await fetch('/api/probar-bot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, simular_finde: simularFinde }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setMensajes((prev) => prev.filter((m) => m.id !== temporal.id));
          if (data?.falta_migracion) setFaltaMigracion(String(data.error ?? ''));
          toast.error(data?.error ?? 'No se pudo enviar el mensaje de prueba.');
          if ('text' in body) setTexto(body.text);
          return;
        }
        setEsperandoDesde(Date.now());
        void cargar();
      } catch {
        setMensajes((prev) => prev.filter((m) => m.id !== temporal.id));
        toast.error('No se pudo enviar el mensaje de prueba.');
      } finally {
        setEnviando(false);
      }
    },
    [cargar, enviando, simularFinde],
  );

  const enviarTexto = () => {
    const t = texto.trim();
    if (!t) return;
    setTexto('');
    void enviar({ text: t });
  };

  const tocarOpcion = (op: Opcion) => {
    setLista(null);
    void enviar({ reply_id: op.id, reply_title: op.title });
  };

  const reiniciar = async () => {
    setReiniciando(true);
    try {
      const res = await fetch('/api/probar-bot', { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? 'No se pudo reiniciar la prueba.');
        return;
      }
      setMensajes([]);
      setEsperandoDesde(null);
      setConfirmarReinicio(false);
      toast.success('Prueba reiniciada. Escribe un mensaje para ver la bienvenida.');
    } finally {
      setReiniciando(false);
    }
  };

  const esperando = esperandoDesde !== null;

  return (
    <div className="flex h-[calc(100dvh-14rem)] min-h-[28rem] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      {/* Cabecera del chat */}
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Bot className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-foreground">Bot de WhatsApp</p>
            <p className="truncate text-xs text-muted-foreground">
              {esperando ? 'Escribiendo…' : 'Modo prueba: nada sale por WhatsApp'}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <label
            className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
            title="Prueba el flujo de sábado 12:30 a lunes 8:00 (saludo corto, datos y hora de la llamada) como si fuera sábado 15:00. Solo en esta prueba."
          >
            <Switch
              checked={simularFinde}
              onCheckedChange={(v) => cambiarSimularFinde(!!v)}
              aria-label="Simular fin de semana"
            />
            <span className="hidden sm:inline">Simular fin de semana</span>
            <CalendarClock className="h-4 w-4 sm:hidden" />
          </label>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConfirmarReinicio(true)}
            disabled={reiniciando}
          >
            <RotateCcw className="mr-1.5 h-4 w-4" /> Reiniciar
          </Button>
        </div>
      </div>

      {simularFinde && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-700 dark:text-amber-300">
          Simulando fin de semana (sábado 15:00): el bot envía el saludo corto, pide los datos y la hora para
          llamar el lunes. Reinicia la prueba para verlo desde el saludo.
        </div>
      )}

      {faltaMigracion && (
        <div className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {faltaMigracion} Pide que se ejecute antes de usar el simulador.
        </div>
      )}

      {/* Mensajes */}
      <div ref={scrollRef} className="flex-1 space-y-2 overflow-y-auto bg-muted/30 px-3 py-4 sm:px-6">
        {cargando ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : mensajes.length === 0 ? (
          <div className="mx-auto flex h-full max-w-sm flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
            <FlaskConical className="h-8 w-8 text-primary" />
            <p className="font-medium text-foreground">Escribe como si fueras un cliente</p>
            <p>
              Por ejemplo &quot;Hola&quot;. Verás la bienvenida, los menús y las respuestas
              de la IA tal como las recibe un cliente. Toca los botones y las listas
              para seguir el flujo.
            </p>
          </div>
        ) : (
          mensajes.map((m) => (
            <Burbuja key={m.id} m={m} onOpcion={tocarOpcion} onAbrirLista={setLista} />
          ))
        )}
        {esperando && (
          <div className="flex justify-start">
            <div className="flex items-center gap-1.5 rounded-2xl rounded-tl-sm bg-card px-3 py-2 text-xs text-muted-foreground shadow-sm">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> El bot está respondiendo…
            </div>
          </div>
        )}
      </div>

      {/* Composer */}
      <form
        className="flex items-end gap-2 border-t border-border bg-card px-3 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          enviarTexto();
        }}
      >
        <textarea
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              enviarTexto();
            }
          }}
          rows={1}
          maxLength={4096}
          placeholder="Escribe un mensaje como cliente…"
          className="max-h-32 min-h-10 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button type="submit" size="icon" disabled={enviando || !texto.trim()} aria-label="Enviar">
          {enviando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </Button>
      </form>

      {/* Lista interactiva */}
      <Dialog open={lista !== null} onOpenChange={(open) => !open && setLista(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {lista?.interactive_payload?.kind === 'list'
                ? lista.interactive_payload.button_label
                : 'Opciones'}
            </DialogTitle>
            <DialogDescription>Toca una opción para responder.</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-3 overflow-y-auto">
            {lista?.interactive_payload?.kind === 'list' &&
              lista.interactive_payload.sections.map((sec, i) => (
                <div key={`${sec.title ?? ''}-${i}`} className="space-y-1">
                  {sec.title && (
                    <p className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {sec.title}
                    </p>
                  )}
                  {sec.rows.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => tocarOpcion({ id: row.id, title: row.title })}
                      className="w-full rounded-lg border border-border px-3 py-2 text-left transition-colors hover:bg-accent"
                    >
                      <span className="block text-sm font-medium text-foreground">{row.title}</span>
                      {row.description && (
                        <span className="block text-xs text-muted-foreground">{row.description}</span>
                      )}
                    </button>
                  ))}
                </div>
              ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Confirmación de reinicio (modal propio, sin confirm del navegador) */}
      <Dialog open={confirmarReinicio} onOpenChange={setConfirmarReinicio}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>¿Reiniciar la prueba?</DialogTitle>
            <DialogDescription>
              Se borra esta conversación de prueba (mensajes, estado del flujo y memoria).
              Al escribir de nuevo verás otra vez la bienvenida.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmarReinicio(false)} disabled={reiniciando}>
              Cancelar
            </Button>
            <Button onClick={() => void reiniciar()} disabled={reiniciando}>
              {reiniciando ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <RotateCcw className="mr-1.5 h-4 w-4" />}
              Reiniciar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function Burbuja({
  m,
  onOpcion,
  onAbrirLista,
}: {
  m: MensajePrueba;
  onOpcion: (op: Opcion) => void;
  onAbrirLista: (m: MensajePrueba) => void;
}) {
  if (m.tipo === 'nota') {
    return (
      <div className="flex justify-center py-1">
        <p className="max-w-[90%] rounded-lg border border-dashed border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-center text-xs text-amber-700 dark:text-amber-300">
          {m.content_text}
        </p>
      </div>
    );
  }

  const cliente = m.sender_type === 'customer';
  const payload = !cliente ? m.interactive_payload : null;
  const cuerpo = payload?.body ?? m.content_text;

  return (
    <div className={cn('flex', cliente ? 'justify-end' : 'justify-start')}>
      <div className={cn('flex max-w-[85%] flex-col gap-1 sm:max-w-[70%]', cliente ? 'items-end' : 'items-start')}>
        <div
          className={cn(
            'rounded-2xl px-3 py-2 text-sm shadow-sm',
            cliente
              ? 'rounded-tr-sm bg-primary text-primary-foreground'
              : 'rounded-tl-sm bg-card text-foreground',
            m.id.startsWith('temp-') && 'opacity-70',
          )}
        >
          {payload?.header && <p className="mb-1 font-semibold">{payload.header}</p>}
          {m.media_url && m.content_type === 'image' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={m.media_url} alt="" className="mb-1 max-h-64 rounded-lg object-cover" />
          )}
          {m.media_url && m.content_type === 'sticker' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={m.media_url} alt="Sticker" className="mb-1 h-32 w-32 object-contain" />
          )}
          {m.media_url && m.content_type === 'audio' && (
            <audio controls src={m.media_url} className="mb-1 h-10 w-64 max-w-full" />
          )}
          {m.media_url && !['image', 'sticker', 'audio'].includes(m.content_type) && (
            <a
              href={m.media_url}
              target="_blank"
              rel="noreferrer"
              className="mb-1 block text-xs underline"
            >
              {m.filename || `Archivo (${m.content_type})`}
            </a>
          )}
          {cliente && m.interactive_reply_id && (
            <span className="mb-0.5 block text-[10px] uppercase tracking-wide opacity-80">↩ Opción tocada</span>
          )}
          {cuerpo && <p className="whitespace-pre-wrap break-words">{cuerpo}</p>}
          {payload?.footer && <p className="mt-1 text-xs text-muted-foreground">{payload.footer}</p>}
          <p className={cn('mt-1 flex items-center justify-end gap-1 text-[10px]', cliente ? 'opacity-80' : 'text-muted-foreground')}>
            {m.ai_generated && (
              <span className="inline-flex items-center gap-0.5 font-medium text-primary">
                <Sparkles className="h-3 w-3" /> IA
              </span>
            )}
            {hora(m.created_at)}
          </p>
        </div>

        {payload?.kind === 'buttons' && (
          <div className="flex w-full flex-col gap-1">
            {payload.buttons.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => onOpcion({ id: b.id, title: b.title })}
                className="w-full rounded-xl border border-border bg-card px-3 py-1.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-accent"
              >
                {b.title}
              </button>
            ))}
          </div>
        )}
        {payload?.kind === 'list' && (
          <button
            type="button"
            onClick={() => onAbrirLista(m)}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-accent"
          >
            <List className="h-4 w-4" /> {payload.button_label}
          </button>
        )}
      </div>
    </div>
  );
}
