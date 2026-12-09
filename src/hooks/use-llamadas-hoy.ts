'use client';

import { useCallback, useEffect, useState } from 'react';

// Llamadas de hoy del flujo de fin de semana (lib/finde-llamada), para el
// panel "Llamadas de hoy", la etiqueta "📞 Llamar 10:00" de la Bandeja y
// el ítem del menú. Si el servidor responde { activo: false }
// (FINDE_LLAMADA apagado) deja de consultar.

export interface LlamadaHoy {
  id: string;
  conversation_id: string;
  contact_id: string;
  nombre: string;
  telefono: string | null;
  hora_programada: string;
  hora: string;
  estado: 'pendiente' | 'llamado' | 'escalado';
  asignado_a: string | null;
  asesor: string | null;
  resumen: string;
  avisado_at: string | null;
  escalado_at: string | null;
  llamado_at: string | null;
}

const CADA_MS = 60_000;

export function useLlamadasHoy() {
  const [activo, setActivo] = useState(false);
  const [todas, setTodas] = useState(false);
  const [llamadas, setLlamadas] = useState<LlamadaHoy[]>([]);
  const [cargando, setCargando] = useState(true);
  const [apagado, setApagado] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const res = await fetch('/api/llamadas', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { activo?: boolean; todas?: boolean; llamadas?: LlamadaHoy[] };
      setActivo(data.activo === true);
      setTodas(data.todas === true);
      setLlamadas(data.llamadas ?? []);
      if (data.activo !== true) setApagado(true);
    } catch {
      // Sin red: se reintenta en la próxima vuelta.
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => {
    const primera = window.setTimeout(() => void cargar(), 0);
    return () => window.clearTimeout(primera);
  }, [cargar]);

  useEffect(() => {
    if (apagado) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void cargar();
    }, CADA_MS);
    return () => window.clearInterval(id);
  }, [apagado, cargar]);

  return { activo, todas, llamadas, cargando, recargar: cargar };
}
