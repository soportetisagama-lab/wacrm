// ============================================================
// Flujo de fin de semana: qué quiere el cliente con este mensaje, por
// reglas (sin IA). Lo que las reglas reconocen manda sobre la IA (son
// casos donde un error cuesta caro: cancelar, no llamar, precios). Lo
// demás lo decide la IA (./ia.ts). Puro: se prueba sin I/O.
// ============================================================

import type { DatoPedido } from './datos'

export type IntencionFinde =
  /** Da sus datos o responde lo que se le preguntó. */
  | 'datos'
  /** Solo saluda o acusa recibo: "hola", "info", "ok", "gracias", 👍. */
  | 'saludo'
  /** Pregunta el precio o cuánto cuesta. */
  | 'precio'
  /** Pregunta otra cosa (horario, ubicación, catálogo, envíos…). */
  | 'pregunta'
  /** Quiere que lo llamen ya, hoy, o hablar con una persona ahora. */
  | 'llamar_ya'
  /** No quiere llamada: prefiere que le escriban. */
  | 'no_llamada'
  /** Ya no lo necesita / ya compró / cancela. */
  | 'cancelar'
  /** Pregunta a qué hora lo llaman (con la llamada ya programada). */
  | 'consulta_llamada'
  /** Insulta o está molesto. */
  | 'insulto'

export const INTENCIONES: readonly IntencionFinde[] = [
  'datos',
  'saludo',
  'precio',
  'pregunta',
  'llamar_ya',
  'no_llamada',
  'cancelar',
  'consulta_llamada',
  'insulto',
]

export function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const CANCELAR =
  /\b(ya no (lo |la |los |las )?(necesito|necesitamos|quiero|queremos|requiero|me interesa|es necesario)|ya no,? gracias|ya no gracias|ya (lo |la |los |las )?compre|ya (lo |la |los |las )?compramos|ya (lo |la )?consegui|ya me atendieron|cancel(a|ar|en|o|e)\b|olvidalo|olviden(lo)?|ya no me llamen|no gracias,? ya)\b/

const NO_LLAMADA =
  /\b(no me llamen|no (quiero|deseo|necesito) (que me llamen|llamadas?|una llamada)|no puedo (contestar|hablar|atender) (llamadas|por telefono)|prefiero (que me escriban|por (aqui|este medio|whatsapp|wsp|chat|mensajes?|escrito))|escribanme (por aqui|por whatsapp|por este medio|nomas|mejor)|mejor (por|por aqui|escribanme)|solo (por )?(whatsapp|wsp|mensajes?|chat|escrito)|por (aqui|whatsapp|wsp|chat|escrito) (nomas|nada mas|mejor)|sin llamadas?)\b/

const LLAMAR_YA =
  /\b(llam\w* (me )?(ya|ahora|ahorita|hoy)|(ahora|ahorita|hoy) mismo|urgente|urge|hablar con (una persona|alguien|un asesor|una asesora|un humano|un vendedor|una vendedora)|quiero (un|una) (asesor|asesora|persona|humano)|me (pueden|podrian) llamar (hoy|ahora|ya)|atiend\w* (hoy|ahora)|hay alguien (ahi|atendiendo)|(este|hoy) (sabado|domingo)|en este momento)\b/

const PRECIO =
  /\b(cuanto (cuesta|cuestan|sale|salen|vale|valen|es|esta|estan|cobran|seria|costaria)|que precio|precios?|costos?|cuanto me (sale|cobran|costaria)|tarifas?|presupuesto|(me )?pasas? (el )?precio|en cuanto (esta|sale|lo dejan))\b/

const CONSULTA_LLAMADA =
  /\b((a )?que hora me (llaman|llamaran|van a llamar|contactan|contactaran)|cuando me (llaman|llamaran|van a llamar|contactan|contactaran|escriben)|me van a llamar|sigue (en pie )?(la|mi) llamada)\b/

const INSULTO =
  /\b(mierda|carajo|estafa\w*|ladron\w*|idiota\w*|imbecil\w*|cojud\w*|huevon\w*|webon\w*|ctm|conchatumadre|conchasumadre|csm|pendej\w*|basura|inutil\w*|malditos?|jodan(se)?)\b/

/** Solo saludo, acuse o emoji: no trae datos ni pregunta nada. */
export function esSoloSaludo(texto: string): boolean {
  const t = normalizar(texto)
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, ' ')
    .replace(/[!¡?¿.,;:)(*~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return true
  return /^((hola|holi|ola|buenas|buenos dias|buenas tardes|buenas noches|buen dia|info|informacion|mas info|ok|oka|okey|okay|ya|listo|dale|gracias|muchas gracias|si|sii|bueno|perfecto|genial|de acuerdo|entendido|claro|vale|a ver|hey|alo)\s?)+$/.test(t)
}

const INGLES = /\b(hello|hi there|please|how much|i want|i need|i would like|thank you|thanks|good (morning|afternoon|evening)|can you|do you)\b/

/** Escrito en inglés (lo más común después del español). */
export function esOtroIdioma(texto: string): boolean {
  return INGLES.test(normalizar(texto))
}

/**
 * Intención que las reglas reconocen con seguridad, o null (entonces
 * decide la IA). El orden importa: cancelar y no llamar antes que el resto.
 */
export function intencionPorReglas(texto: string): IntencionFinde | null {
  const t = normalizar(texto)
  if (!t) return null
  if (CANCELAR.test(t)) return 'cancelar'
  if (NO_LLAMADA.test(t)) return 'no_llamada'
  if (CONSULTA_LLAMADA.test(t)) return 'consulta_llamada'
  if (PRECIO.test(t)) return 'precio'
  if (LLAMAR_YA.test(t)) return 'llamar_ya'
  if (INSULTO.test(t)) return 'insulto'
  if (esSoloSaludo(t)) return 'saludo'
  return null
}

const NO_DA: readonly [RegExp, DatoPedido][] = [
  [/\bnombre\b/, 'nombre'],
  [/\b(rubro|negocio|empresa|giro)\b/, 'rubro'],
  [/\b(ubicacion|ciudad|distrito|donde (estoy|vivo)|de donde soy|lima o provincia)\b/, 'ubicacion'],
]

/**
 * Datos que dice que no quiere dar: "prefiero no dar mi nombre",
 * "no te voy a decir mi rubro". Se sigue sin ellos y no se vuelven a pedir.
 */
export function datosQueNoDa(texto: string): DatoPedido[] {
  const t = normalizar(texto)
  if (!/\b(prefiero no|no (quiero|deseo|puedo) (dar|decir|compartir|pasar)|no (te|les) (doy|dire|digo|voy a (dar|decir))|sin (dar )?(mi )?nombre|reservo|eso no|no es necesario)\b/.test(t)) {
    return []
  }
  return NO_DA.filter(([re]) => re.test(t)).map(([, k]) => k)
}
