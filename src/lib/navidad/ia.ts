import { MENSAJE_31, PASOS_NAVIDAD, RESPUESTA_PROVINCIA } from './secuencia'

// ============================================================
// Instrucciones de la IA para los mensajes de Año Nuevo. Se agregan al
// prompt de la cuenta: mismo conocimiento y mismas reglas (nunca
// precios) que el bot de WhatsApp.
// ============================================================

const LIMA = '[[LIMA]]'
const PROVINCIA = '[[PROVINCIA]]'

export function contextoNavidad(
  paso: number | null,
  ubicacionConocida: boolean,
  provincia = false,
): string {
  if (provincia) {
    return [
      'Holiday period (overrides any conflicting instruction above):',
      'This customer is outside Lima and Callao and was already told that we do not ship to or work in provinces. Never offer or promise an advisor, a call, a quotation, a shipment or a visit, and do not ask about their project.',
      'Reply to what they said in one or two short, kind sentences, with one New Year emoji.',
      `Only if they now say that the project or delivery is in Lima or Callao: say we will gladly help, ask what they need, and add the marker ${LIMA} at the very end.`,
    ].join('\n')
  }
  const partes = [
    'Holiday period (overrides any conflicting instruction above):',
    'No advisor is available from December 31, 2026 to January 3, 2027. They are back on Monday, January 4, 2027, from 8:00 a.m. Never say an advisor will write or call before that date, and never say you are transferring the chat now. If the customer asks for an advisor, tell them one will attend them on Monday, January 4.',
    'First respond to what the customer actually said, sent or asked, using only the business information you have. Be warm and brief (at most three short sentences), and include one or two New Year emojis such as 🎆 🎉 ✨.',
    'The goal is to keep the customer engaged. Never end the conversation.',
    `We only serve Lima and Callao. If the customer says (including by naming a city) that their project or delivery is outside them, add the marker ${PROVINCIA} at the very end. A customer from a province whose project is in Lima or Callao is served normally: do not add it.`,
  ]
  if (paso === null) {
    partes.push(
      'In this reply also thank them for writing and say that a specialized advisor ("un asesor especializado") will be available on Monday, January 4.',
      ubicacionConocida
        ? 'You already know whether they are in Lima or in a province: do not ask again.'
        : `You do not know yet whether the customer is in Lima or in a province. If this message tells you (including by naming a city or district), acknowledge it, do not ask again, and add the marker ${LIMA} or ${PROVINCIA} at the very end. Otherwise make this your only question, at the end: "¿Estás en Lima o en provincia?". Buttons with "${MENSAJE_31.buttons.map((b) => b.title).join('" and "')}" are shown below your message automatically.`,
    )
  } else {
    const { body, buttons } = PASOS_NAVIDAD[paso].mensaje
    partes.push(
      `The last question sent to the customer was: "${body.replace(/\s+/g, ' ')}" with the options: ${buttons.map((b) => b.title).join(', ')}. If their message answers it, confirm their answer. If not, respond to them and ask at most one short question about their project. Do not list the options.`,
    )
  }
  return partes.join('\n')
}

export interface RespuestaIa {
  texto: string
  /** El cliente dijo si está en Lima o en provincia. */
  ubicacion: boolean
  /** Está en provincia: no se le atiende. */
  provincia: boolean
}

/** Moneda: se bloquea aunque el monto venga en letras ("dos mil soles"). */
const MONEDA_RE =
  /\bus\s*\d|(?<![a-záéíóúñ])s\s*\/\s*\.?\s*(?!n\b)|\$|€|\b(?:soles|sol|lucas|d[oó]lar(?:es)?|usd|pen)\b|(?<!\b100\s*)%|\bpor\s*ciento\b/i

/** Cifra de 3 o más dígitos (o "mil", "cientos") poco después de una palabra de precio. */
const PRECIO_CON_CIFRA_RE =
  /\b(?:cuestan?|costar[ií]an?|costar[aá]n?|cost[oó]s?|precios?|salen?|valen?|desde|inversi[oó]n|total|tarifas?|presupuesto|cotizaci[oó]n(?:es)?)(?![a-záéíóúñ])[^.?!\n]{0,60}?(?:\b(?!20[23]\d\b)\d(?:[.,]?\d){2,}(?![\d.,]*\d)(?!\s*(?:mm|cm|m|m2|m²|mts?|metros?|litros?|lts?|l|kg|kilos?|w|watts?|personas|platos)\b)|\b(?:mil|cien|cientos|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos)\b)/i

/** "Cuesta 90" o "está en 1500": el verbo basta aunque la cifra sea corta. */
const VERBO_CON_CIFRA_RE =
  /\b(?:(?:cuestan?|costar[ií]an?|costar[aá]n?|valen?|salen?)\s+(?:(?:a|en|unos|unas|como|solo|aproximadamente|desde)\s+){0,2}\d{2,}|est[aá]n?\s+(?:a|en)\s+(?!20[23]\d\b)\d{3,})(?![\d.,]*\d)(?!\s*(?:mm|cm|m|m2|m²|mts?|metros?|litros?|lts?|l|kg|kilos?|w|watts?|personas|platos|d[ií]as)\b)/i

/**
 * Un monto, no la palabra: "un asesor preparará tu cotización" o "en 2027"
 * son respuestas normales (hasPrice, pensado para lo que se aprende, las bloquea).
 */
export function daMonto(texto: string): boolean {
  const limpio = texto.replace(/[*_~]/g, '').replace(/\baprox\./gi, 'aprox')
  return MONEDA_RE.test(limpio) || PRECIO_CON_CIFRA_RE.test(limpio) || VERBO_CON_CIFRA_RE.test(limpio)
}

/** Limpia las marcas internas. Null si no queda texto o si da un monto. */
export function leerRespuestaIa(crudo: string, yaEnProvincia = false): RespuestaIa | null {
  // La despedida es siempre la misma: no depende de lo que redacte la IA.
  if (!yaEnProvincia && crudo.includes(PROVINCIA)) {
    return { texto: RESPUESTA_PROVINCIA, ubicacion: true, provincia: true }
  }
  const lima = crudo.includes(LIMA) && !crudo.includes(PROVINCIA)
  const texto = crudo
    .replace(/\[\[[^\]]*\]\]/g, '')
    .trim()
    .slice(0, 1000)
  if (!texto || daMonto(texto)) return null
  return { texto, ubicacion: lima, provincia: false }
}
