'use client';

import { useEffect, useRef, useState } from 'react';
import { ImageIcon, Loader2, MessageCircleOff, Mic, Paperclip, RotateCcw, Send, Smile, Square, PartyPopper } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  diaActual,
  historialChat,
  irAlDia,
  MENSAJE_31,
  mensajePlantilla,
  minutoAIso,
  PASOS_NAVIDAD,
  simularNavidad,
  TEXTO_RECORDATORIO,
  type AccionCliente,
  type EventoNavidad,
  type MensajeLibre,
  type TipoLibre,
} from '@/lib/navidad/secuencia';
import { Burbuja, type MensajePrueba } from './burbuja';

// Prueba de los mensajes de Año Nuevo: se avanza del 1 al 3 de enero
// respondiendo como cliente con botones, texto, imágenes, audios o
// stickers. Nada sale por WhatsApp ni se guarda; los textos, imágenes y
// audios pasan por la IA (/api/probar-bot/navidad) para responderlos.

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

const DIAS = [
  { dia: 31, nombre: 'Jue 31' },
  { dia: 32, nombre: 'Vie 1' },
  { dia: 33, nombre: 'Sáb 2' },
  { dia: 34, nombre: 'Dom 3' },
];

function aMinutos(hora: string): number {
  const [h, m] = hora.split(':').map(Number);
  return h * 60 + m;
}

const CONTENIDO: Record<TipoLibre, string> = {
  texto: 'text',
  imagen: 'image',
  audio: 'audio',
  sticker: 'sticker',
};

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
    case 'pregunta31':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'bot',
        content_type: 'interactive',
        interactive_payload: { ...MENSAJE_31, body: e.texto },
        ai_generated: e.ia,
      };
    case 'plantilla':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'bot',
        content_type: PASOS_NAVIDAD[e.paso].imagen ? 'image' : 'interactive',
        media_url: PASOS_NAVIDAD[e.paso].imagen ?? null,
        interactive_payload: mensajePlantilla(e.paso),
      };
    case 'sinEnvio':
      return {
        ...base,
        content_text: `[Prueba] ${fechaHora(e.minuto)} El chat está cerrado y hoy no se envía nada. La próxima plantilla sale el domingo 3.`,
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
        content_type: 'interactive',
        content_text: e.boton.title,
        interactive_reply_id: e.boton.id,
      };
    case 'libre':
      return {
        ...base,
        tipo: 'mensaje',
        sender_type: 'customer',
        content_type: CONTENIDO[e.mensaje.tipo],
        content_text: e.mensaje.texto ?? null,
        media_url: e.mensaje.url ?? null,
      };
    case 'respuesta':
      return { ...base, tipo: 'mensaje', sender_type: 'bot', content_text: e.texto, ai_generated: e.ia === true };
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
  const [acciones, setAcciones] = useState<AccionCliente[]>([]);
  /** Cambia al reiniciar: descarta el texto y la grabación en curso. */
  const [sesion, setSesion] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Archivos abiertos en el navegador, para liberarlos al reiniciar o salir. */
  const urls = useRef<string[]>([]);
  const contador = useRef(0);

  const inicio = aMinutos(hora);
  const { eventos, fase, paso, ubicacion, provincia, cierre, llegaAlLunes } = simularNavidad(inicio, acciones);
  const hoy = diaActual(acciones, inicio);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [acciones]);

  useEffect(() => {
    const abiertas = urls;
    return () => abiertas.current.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  const agregar = (a: AccionCliente) => setAcciones((prev) => [...prev, a]);

  /** Muestra el mensaje y pide la respuesta a la IA. Si falla, queda la respuesta fija. */
  const enviarMensaje = async (mensaje: MensajeLibre, archivo?: Blob) => {
    if (fase === 'pensando') return;
    // El bot de WhatsApp tampoco lee los stickers.
    if (mensaje.tipo === 'sticker') {
      agregar(mensaje);
      return;
    }
    const id = ++contador.current;
    const nuevo: MensajeLibre = { ...mensaje, id, pendiente: true };
    const sim = simularNavidad(inicio, [...acciones, nuevo]);
    agregar(nuevo);

    let cambios: Partial<MensajeLibre> = {};
    try {
      const historial = historialChat(sim.eventos);
      const form = new FormData();
      form.set(
        'datos',
        JSON.stringify({
          paso: sim.paso,
          minuto: sim.eventos.at(-1)?.minuto ?? inicio,
          ubicacion,
          provincia,
          // El archivo va aparte: su lugar en el historial lo pone el servidor.
          historial: archivo ? historial.slice(0, -1) : historial,
        }),
      );
      if (archivo) form.set('archivo', archivo);
      const res = await fetch('/api/probar-bot/navidad', { method: 'POST', body: form });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new Error(data?.error);
      cambios = {
        ...(data.texto ? { respuesta: data.texto, ubicacion: data.ubicacion, provincia: data.provincia } : {}),
        ...(data.transcripcion ? { texto: data.transcripcion } : {}),
      };
    } catch (err) {
      toast.error(`${(err instanceof Error && err.message) || 'La IA no respondió.'} Se usó la respuesta fija.`);
    }
    // Si se reinició mientras tanto, el mensaje ya no está y no cambia nada.
    setAcciones((prev) =>
      prev.map((a) =>
        typeof a === 'object' && a?.id === id ? { ...a, ...cambios, pendiente: false } : a,
      ),
    );
  };

  const enviarArchivo = (tipo: TipoLibre, archivo: Blob) => {
    const url = URL.createObjectURL(archivo);
    urls.current.push(url);
    void enviarMensaje({ tipo, url }, archivo);
  };

  const reiniciar = () => {
    urls.current.forEach((u) => URL.revokeObjectURL(u));
    urls.current = [];
    setAcciones([]);
    setSesion((n) => n + 1);
  };

  // Solo responden los botones del último mensaje.
  const tocar = (id: string) => {
    if (fase === 'pensando' || (provincia && paso !== null)) return;
    const { buttons } = paso === null ? MENSAJE_31 : PASOS_NAVIDAD[paso].mensaje;
    if (buttons.some((b) => b.id === id)) agregar(id);
  };

  const aviso = {
    inicio: 'Es 31 de diciembre. Escribe el primer mensaje como cliente y después cambia de día arriba.',
    pensando: 'El bot está leyendo el mensaje…',
    esperando: 'Toca un botón o escribe lo que quieras: todo mantiene el chat abierto 24 horas más.',
    cerrado: 'El chat está cerrado porque el cliente no respondió. Escribe y se vuelve a abrir, o cambia de día arriba.',
    plantilla: 'El chat está cerrado, pero la plantilla sí le llegó. Toca un botón o escribe y se abre 24 horas.',
    respondio: `✅ Chat abierto hasta el ${fechaHora(cierre)} Puedes escribir más o cambiar de día arriba.`,
    provincia: 'Castor no atiende provincia: el cliente ya no recibe más mensajes. Si escribe que su proyecto es en Lima, la prueba continúa.',
    fin: llegaAlLunes
      ? `✅ El chat llega abierto al lunes. El asesor puede escribirle hasta el ${fechaHora(cierre)}`
      : `⚠️ El chat se cierra antes de que vuelvan los asesores: ${fechaHora(cierre)} Si el cliente vuelve a escribir, se abre otra vez.`,
  }[fase];

  return (
    <div className="flex h-[calc(100dvh-14rem)] min-h-[28rem] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <PartyPopper className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">Mensajes del 31 de diciembre al 3 de enero</p>
            <p className="text-xs text-muted-foreground">Modo prueba: nada sale por WhatsApp</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="navidad-hora" className="text-xs text-muted-foreground">
            El cliente escribe el 31 a las
          </label>
          <Input
            id="navidad-hora"
            type="time"
            value={hora}
            onChange={(e) => {
              if (!e.target.value) return;
              setHora(e.target.value);
              reiniciar();
            }}
            className="w-32"
          />
          <Button variant="outline" size="sm" onClick={reiniciar}>
            <RotateCcw className="mr-1.5 h-4 w-4" /> Reiniciar
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2" role="group" aria-label="Día de la prueba">
        {DIAS.map(({ dia, nombre }) => (
          <Button
            key={dia}
            size="sm"
            variant={dia === hoy ? 'default' : 'outline'}
            aria-pressed={dia === hoy}
            disabled={fase === 'pensando' || (fase === 'inicio' && dia !== hoy) || (fase === 'provincia' && dia > hoy)}
            onClick={() => dia !== hoy && setAcciones((prev) => irAlDia(prev, inicio, dia))}
          >
            {nombre}
          </Button>
        ))}
      </div>

      <div ref={scrollRef} className="flex-1 space-y-2 overflow-y-auto bg-muted/30 px-3 py-4 sm:px-6">
        {fase === 'inicio' && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
            <PartyPopper className="h-8 w-8 text-primary" />
            <p className="font-medium text-foreground">Jueves 31 de diciembre: chat abierto</p>
            <p>Escribe abajo como si fueras el cliente.</p>
          </div>
        )}
        {eventos.map((e, i) => (
          <div key={i} className="space-y-2">
            {(i === 0 ||
              (e.tipo === 'mensaje' && !PASOS_NAVIDAD[e.paso].seguimiento) ||
              e.tipo === 'plantilla' ||
              e.tipo === 'recordatorio') && (
              <p className="pt-2 text-center text-xs font-medium text-muted-foreground first-letter:uppercase">
                {fechaHora(e.minuto)}
                {e.tipo === 'plantilla' && ' · Plantilla con costo (chat cerrado)'}
              </p>
            )}
            <Burbuja
              m={aMensaje(e, `navidad-${i}`)}
              onOpcion={(op) => tocar(op.id)}
              onAbrirLista={() => {}}
            />
          </div>
        ))}
        {fase === 'pensando' && (
          <div className="flex w-fit items-center gap-1.5 rounded-2xl rounded-tl-sm bg-card px-3 py-2 text-xs text-muted-foreground shadow-sm">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> El bot está respondiendo…
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-border bg-card px-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-foreground">{aviso}</p>
          {(fase === 'esperando' || fase === 'plantilla') && (
            <Button variant="outline" size="sm" onClick={() => agregar(null)}>
              <MessageCircleOff className="mr-1.5 h-4 w-4" /> No responde
            </Button>
          )}
        </div>
        <BarraCliente
          key={sesion}
          ocupado={fase === 'pensando'}
          onMensaje={(m) => void enviarMensaje(m)}
          onArchivo={enviarArchivo}
        />
      </div>
    </div>
  );
}

/** Barra para escribir como cliente: texto, imagen, sticker y audio propios. */
function BarraCliente({
  ocupado,
  onMensaje,
  onArchivo,
}: {
  /** La IA está respondiendo: se puede escribir, pero no enviar. */
  ocupado: boolean;
  onMensaje: (m: MensajeLibre) => void;
  onArchivo: (tipo: TipoLibre, archivo: Blob) => void;
}) {
  const [texto, setTexto] = useState('');
  const [grabando, setGrabando] = useState(false);
  const grabador = useRef<MediaRecorder | null>(null);
  /** Mientras se pide el permiso del micrófono, otro toque no abre una segunda grabación. */
  const iniciando = useRef(false);
  const montado = useRef(true);
  // El día puede cambiar mientras se graba: el audio usa la versión actual.
  const alTerminar = useRef(onArchivo);
  useEffect(() => {
    alTerminar.current = onArchivo;
  }, [onArchivo]);

  useEffect(() => {
    montado.current = true;
    return () => {
      montado.current = false;
      if (grabador.current?.state === 'recording') grabador.current.stop();
    };
  }, []);

  const enviar = () => {
    const t = texto.trim();
    if (!t || ocupado) return;
    setTexto('');
    onMensaje({ tipo: 'texto', texto: t });
  };

  const elegir = (tipo: TipoLibre) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const archivo = e.target.files?.[0];
    e.target.value = '';
    if (!archivo) return;
    const esperado = tipo === 'audio' ? 'audio/' : 'image/';
    if (!archivo.type.startsWith(esperado)) {
      toast.error(tipo === 'audio' ? 'Elige un archivo de audio.' : 'Elige una imagen.');
      return;
    }
    onArchivo(tipo, archivo);
  };

  const grabar = async () => {
    if (grabador.current) {
      if (grabador.current.state === 'recording') grabador.current.stop();
      return;
    }
    if (iniciando.current) return;
    iniciando.current = true;
    let stream: MediaStream | null = null;
    const soltarMicrofono = () => stream?.getTracks().forEach((t) => t.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!montado.current) {
        soltarMicrofono();
        return;
      }
      const rec = new MediaRecorder(stream);
      const partes: Blob[] = [];
      rec.ondataavailable = (e) => partes.push(e.data);
      rec.onstop = () => {
        soltarMicrofono();
        grabador.current = null;
        if (!montado.current) return;
        setGrabando(false);
        const audio = new Blob(partes, { type: rec.mimeType });
        if (audio.size > 0) alTerminar.current('audio', audio);
      };
      grabador.current = rec;
      rec.start();
      setGrabando(true);
    } catch {
      soltarMicrofono();
      grabador.current = null;
      toast.error('No se pudo usar el micrófono. Permite el acceso o adjunta un audio.');
    } finally {
      iniciando.current = false;
    }
  };

  return (
    <form
      className="flex items-end gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        enviar();
      }}
    >
      <BotonArchivo etiqueta="Enviar imagen" accept="image/*" disabled={ocupado || grabando} onChange={elegir('imagen')}>
        <ImageIcon className="h-5 w-5" />
      </BotonArchivo>
      <BotonArchivo
        etiqueta="Enviar sticker"
        disabled={ocupado || grabando}
        accept="image/webp,image/png,image/gif"
        onChange={elegir('sticker')}
      >
        <Smile className="h-5 w-5" />
      </BotonArchivo>
      <BotonArchivo etiqueta="Adjuntar audio" accept="audio/*" disabled={ocupado || grabando} onChange={elegir('audio')}>
        <Paperclip className="h-5 w-5" />
      </BotonArchivo>
      <textarea
        value={texto}
        onChange={(e) => setTexto(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            enviar();
          }
        }}
        rows={1}
        maxLength={4096}
        disabled={grabando}
        aria-label="Mensaje como cliente"
        placeholder={grabando ? 'Grabando… toca el cuadrado para enviar' : 'Escribe un mensaje como cliente…'}
        className="max-h-32 min-h-10 min-w-0 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {texto.trim() ? (
        <Button type="submit" size="icon" disabled={ocupado} aria-label="Enviar" title="Enviar">
          <Send className="h-4 w-4" />
        </Button>
      ) : (
        <Button
          type="button"
          size="icon"
          disabled={ocupado}
          variant={grabando ? 'destructive' : 'default'}
          onClick={() => void grabar()}
          aria-label={grabando ? 'Terminar y enviar audio' : 'Grabar audio'}
          title={grabando ? 'Terminar y enviar audio' : 'Grabar audio'}
        >
          {grabando ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
        </Button>
      )}
    </form>
  );
}

function BotonArchivo({
  etiqueta,
  accept,
  disabled,
  onChange,
  children,
}: {
  etiqueta: string;
  accept: string;
  disabled: boolean;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  children: React.ReactNode;
}) {
  return (
    <label
      title={etiqueta}
      className="flex h-10 w-9 shrink-0 cursor-pointer items-center has-disabled:pointer-events-none has-disabled:opacity-50 justify-center rounded-lg text-muted-foreground transition-colors focus-within:ring-2 focus-within:ring-ring hover:bg-accent hover:text-foreground"
    >
      <input type="file" accept={accept} disabled={disabled} onChange={onChange} aria-label={etiqueta} className="sr-only" />
      {children}
    </label>
  );
}
