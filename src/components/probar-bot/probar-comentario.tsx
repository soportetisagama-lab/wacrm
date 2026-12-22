'use client';

import { useState } from 'react';
import { BellRing, EyeOff, Loader2, Lock, MessageCircle, RotateCcw, Send } from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

// Prueba del agente de comentarios de Facebook / Instagram: se escribe un
// comentario como cliente y se ve lo que haría el agente real. El servidor
// no publica, no oculta, no guarda y no avisa a nadie.

interface Resultado {
  categoria: string | null;
  seguro: boolean;
  palabra: string | null;
  oculto: boolean;
  respuesta_publica: string | null;
  mensaje_interno: string | null;
  aviso: string | null;
}

interface Prueba {
  id: number;
  texto: string;
  resultado: Resultado | null;
}

const EJEMPLOS = [
  '¿Tienen planchas?',
  'Está caro',
  '¿No es estafa?',
  'Estafa, no me entregaron',
  '¡Qué buen trabajo!',
  'Gana dinero desde casa, escríbeme',
];

const CATEGORIA: Record<string, string> = {
  insulto: 'Insulto',
  spam: 'Spam',
  reclamo: 'Reclamo',
  duda: 'Duda',
  critica: 'Crítica',
  consulta: 'Consulta',
  elogio: 'Elogio',
  otro: 'Otro',
};

function textoAviso(aviso: string): string {
  if (aviso === 'reclamo') return 'Reclamo: avisa al Community Manager.';
  if (aviso === 'dudoso') return 'No está claro: avisa al Community Manager para que lo revise.';
  return 'La IA no respondió: avisa al Community Manager para que lo revise.';
}

export function ProbarComentario() {
  const [texto, setTexto] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [pruebas, setPruebas] = useState<Prueba[]>([]);

  async function probar(valor: string) {
    const comentario = valor.trim();
    if (!comentario || enviando) return;
    const id = Date.now();
    setEnviando(true);
    setTexto('');
    setPruebas((prev) => [{ id, texto: comentario, resultado: null }, ...prev]);
    try {
      const res = await fetch('/api/probar-bot/comentario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: comentario }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new Error(data?.error);
      setPruebas((prev) => prev.map((p) => (p.id === id ? { ...p, resultado: data } : p)));
    } catch (err) {
      setPruebas((prev) => prev.filter((p) => p.id !== id));
      setTexto(comentario);
      toast.error((err instanceof Error && err.message) || 'No se pudo probar el comentario.');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      <p className="text-sm text-muted-foreground">
        Escribe un comentario como si fueras un cliente en una publicación. No se publica, no se
        oculta y no se avisa a nadie: solo ves lo que haría el agente encendido.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void probar(texto);
        }}
      >
        <Input
          value={texto}
          maxLength={2000}
          onChange={(e) => setTexto(e.target.value)}
          placeholder="Escribe un comentario…"
          aria-label="Comentario de prueba"
        />
        <Button type="submit" disabled={enviando || !texto.trim()}>
          {enviando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          Probar
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        {EJEMPLOS.map((e) => (
          <Button key={e} variant="outline" size="sm" disabled={enviando} onClick={() => void probar(e)}>
            {e}
          </Button>
        ))}
        {pruebas.length > 0 && (
          <Button variant="ghost" size="sm" disabled={enviando} onClick={() => setPruebas([])}>
            <RotateCcw className="h-4 w-4" />
            Limpiar
          </Button>
        )}
      </div>

      <ul className="space-y-3">
        {pruebas.map(({ id, texto: comentario, resultado: r }) => (
          <li key={id} className="rounded-xl border border-border bg-background p-4">
            <div className={cn('rounded-2xl bg-muted px-3 py-2', r?.oculto && 'opacity-60')}>
              <p className="text-xs font-semibold text-foreground">Cliente de prueba</p>
              <p className="text-sm break-words text-foreground">{comentario}</p>
            </div>
            {!r ? (
              <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Revisando…
              </p>
            ) : (
              <div className="mt-3 space-y-2 text-sm">
                {r.respuesta_publica && (
                  <div className="ml-6 rounded-2xl bg-primary/10 px-3 py-2">
                    <p className="flex items-center gap-1 text-xs font-semibold text-foreground">
                      <MessageCircle className="h-3 w-3" /> Respuesta pública
                    </p>
                    <p className="break-words text-foreground">{r.respuesta_publica}</p>
                  </div>
                )}
                {r.mensaje_interno && (
                  <div className="ml-6 rounded-2xl border border-primary/30 px-3 py-2">
                    <p className="flex items-center gap-1 text-xs font-semibold text-foreground">
                      <Lock className="h-3 w-3" /> Mensaje interno
                    </p>
                    <p className="break-words text-foreground">{r.mensaje_interno}</p>
                  </div>
                )}
                {r.aviso && (
                  <p className="flex items-center gap-2 text-foreground">
                    <BellRing className="h-4 w-4 text-destructive" /> {textoAviso(r.aviso)}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <Badge variant={r.oculto ? 'destructive' : 'default'}>
                    {r.oculto && <EyeOff className="h-3 w-3" />}
                    {r.oculto ? 'Oculto' : 'Visible'}
                  </Badge>
                  <Badge variant="secondary">
                    {r.categoria ? (CATEGORIA[r.categoria] ?? r.categoria) : 'Sin clasificar'}
                  </Badge>
                  {r.palabra && <span className="text-xs">Tiene la palabra “{r.palabra}”</span>}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
