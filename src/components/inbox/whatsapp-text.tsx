import { Fragment, type ReactNode } from "react";

// Formato de WhatsApp en las burbujas: *negrita*, _cursiva_, ~tachado~ y
// ```monoespaciado```. Mismas reglas que WhatsApp: el marcador va pegado
// al texto (sin espacio adentro), no cruza saltos de línea y no se activa
// en medio de una palabra (p. ej. 2*3*4 o nombre_de_archivo quedan igual).
const FORMATO =
  /```([\s\S]+?)```|(^|[^\p{L}\p{N}*_~])([*_~])(?!\s)([^\n]*?[^\s\n])\3(?=$|[^\p{L}\p{N}*_~])/gu;

function formatear(texto: string, clave: string): ReactNode[] {
  const out: ReactNode[] = [];
  let ultimo = 0;
  let i = 0;
  for (const m of texto.matchAll(FORMATO)) {
    const inicio = m.index ?? 0;
    const prefijo = m[2] ?? "";
    if (inicio + prefijo.length > ultimo) out.push(texto.slice(ultimo, inicio + prefijo.length));
    const k = `${clave}-${i++}`;
    if (m[1] !== undefined) {
      out.push(
        <code key={k} className="font-mono text-[0.95em]">
          {m[1]}
        </code>,
      );
    } else {
      const interior = formatear(m[4], k);
      if (m[3] === "*") out.push(<strong key={k} className="font-semibold">{interior}</strong>);
      else if (m[3] === "_") out.push(<em key={k}>{interior}</em>);
      else out.push(<s key={k}>{interior}</s>);
    }
    ultimo = inicio + m[0].length;
  }
  if (ultimo < texto.length) out.push(texto.slice(ultimo));
  return out;
}

/** Texto de un mensaje con el formato de WhatsApp aplicado. */
export function WhatsAppText({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return <Fragment>{formatear(text, "wa")}</Fragment>;
}
