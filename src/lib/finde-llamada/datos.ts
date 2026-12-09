// ============================================================
// Flujo de fin de semana: datos del cliente y textos del bot (puro).
// La extracción con IA (solo OpenAI) vive en ./ia.ts.
// ============================================================

import { horaLegible, nombreDia } from './horario'

export interface DatosFinde {
  nombre: string | null
  /** Busca un producto puntual o un proyecto (equipar un local, obra…). */
  tipo: 'producto' | 'proyecto' | null
  /** Qué producto o proyecto, en pocas palabras. */
  detalle: string | null
  rubro: string | null
  ubicacion: 'lima' | 'provincia' | null
  /** Ciudad si la dijo (útil en provincia). */
  ciudad: string | null
}

export const DATOS_VACIOS: DatosFinde = {
  nombre: null,
  tipo: null,
  detalle: null,
  rubro: null,
  ubicacion: null,
  ciudad: null,
}

/** Los cuatro datos que se piden: nombre, producto|proyecto, rubro, Lima|provincia. */
export type DatoPedido = 'nombre' | 'tipo' | 'rubro' | 'ubicacion'
export const DATOS_PEDIDOS: readonly DatoPedido[] = ['nombre', 'tipo', 'rubro', 'ubicacion']

function limpio(v: unknown, max = 80): string | null {
  if (typeof v !== 'string') return null
  const t = v.replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, max) : null
}

/** Normaliza lo que devuelve la IA (o cualquier JSON) a DatosFinde. */
export function datosDe(raw: unknown): DatosFinde {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const tipo = r.tipo === 'producto' || r.tipo === 'proyecto' ? r.tipo : null
  const ubic = typeof r.ubicacion === 'string' ? r.ubicacion.toLowerCase() : ''
  return {
    nombre: limpio(r.nombre, 60),
    tipo,
    detalle: limpio(r.detalle, 120),
    rubro: limpio(r.rubro, 60),
    ubicacion: ubic === 'lima' || ubic === 'provincia' ? ubic : null,
    ciudad: limpio(r.ciudad, 60),
  }
}

/** Une lo ya sabido con lo nuevo: lo nuevo solo rellena o corrige con un valor no vacío. */
export function unirDatos(previos: DatosFinde, nuevos: DatosFinde): DatosFinde {
  const out = { ...previos }
  for (const k of Object.keys(nuevos) as (keyof DatosFinde)[]) {
    const v = nuevos[k]
    if (v !== null) (out as Record<string, unknown>)[k] = v
  }
  return out
}

export function datosFaltantes(d: DatosFinde): DatoPedido[] {
  return DATOS_PEDIDOS.filter((k) => d[k] === null)
}

function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
}

/**
 * Respaldo sin IA (IA apagada, caída o sin OpenAI): reconoce lo más
 * evidente. El nombre no se adivina sin IA salvo "soy X" / "me llamo X".
 */
export function extraerDatosSinIa(texto: string): DatosFinde {
  const t = normalizar(texto)
  const d: DatosFinde = { ...DATOS_VACIOS }
  if (/\b(provincia|arequipa|trujillo|piura|cusco|chiclayo|huancayo|ica|tacna|puno|cajamarca|chimbote|iquitos|pucallpa|ayacucho|huanuco|tumbes|juliaca|moquegua|huaraz)\b/.test(t)) {
    d.ubicacion = 'provincia'
  } else if (/\b(lima|callao)\b/.test(t)) {
    d.ubicacion = 'lima'
  }
  if (/\bproyecto\b|\bimplementar\b|\bequipar\b|\bobra\b/.test(t)) d.tipo = 'proyecto'
  else if (/\bproducto\b|\bcotizar\b|\bcomprar\b|\bbusco\b|\bnecesito\b/.test(t)) d.tipo = 'producto'
  const nombre = texto.match(/\b(?:soy|me llamo|mi nombre es)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)?)/i)
  if (nombre) d.nombre = nombre[1].trim()
  return d
}

// ---- ¿Clasificar el mensaje? -------------------------------------------------

/**
 * Señal de no cliente en el mensaje mismo (busca trabajo, ofrece algo,
 * publicidad, enlaces). Solo decide si vale la pena llamar al clasificador.
 */
export function senalNoCliente(texto: string): boolean {
  const t = normalizar(texto)
  return (
    /\b(trabaj\w*|chamb\w*|empleo\w*|cv|curricul\w*|practicas|practicante\w*|vacante\w*|postul\w*|proveed\w*|ofrezco|ofrecemos|ofrecerles|alianza\w*|socio\w*|publicidad|bitcoin|cripto\w*|inversion\w*)\b/.test(t) ||
    /https?:\/\/|www\./.test(t)
  )
}

/**
 * Respuesta corta (hasta 4 palabras) a lo que el bot acaba de preguntar
 * (nombre, rubro, Lima o provincia, celular, hora): "jimmy", "bodega",
 * "lima", "a las 10". Sin señal de no cliente no se clasifica: la
 * conversación anterior no debe sacarla como caso ATC.
 */
export function respuestaCortaSinSenal(texto: string): boolean {
  const t = texto.replace(/\s+/g, ' ').trim()
  if (!t || t.length > 40 || t.split(' ').length > 4) return false
  return !senalNoCliente(t)
}

/**
 * Nombre suelto ("jimmy", "Ana María") cuando el bot pidió el nombre y la
 * extracción no reconoció nada: una o dos palabras solo con letras.
 */
export function nombreSuelto(texto: string): string | null {
  const t = texto.replace(/\s+/g, ' ').trim()
  if (!/^[A-Za-zÁÉÍÓÚÑÜáéíóúñü]{2,20}( [A-Za-zÁÉÍÓÚÑÜáéíóúñü]{2,20})?$/.test(t)) return null
  if (/\b(hola|buenas?|buenos|gracias|ok|si|no|dias|tardes|noches|lima|provincia|callao)\b/.test(normalizar(t))) return null
  return t
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
}

// ---- Textos del bot (español neutro, con "tú") -----------------------------

export const TEXTO_SALUDO =
  '¡Hola! 👋 Gracias por escribir a SAGAMA Retail. Para atenderte mejor, cuéntanos: tu nombre, si buscas un producto o un proyecto, tu rubro y si eres de Lima o provincia.'

const ETIQUETA_FALTANTE: Record<DatoPedido, string> = {
  nombre: 'tu nombre',
  tipo: 'si buscas un producto o un proyecto',
  rubro: 'tu rubro',
  ubicacion: 'si eres de Lima o provincia',
}

function lista(partes: string[]): string {
  if (partes.length <= 1) return partes.join('')
  return `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`
}

/** Repregunta única por los datos que faltan. */
export function textoPedirFaltantes(faltan: DatoPedido[]): string {
  return `Gracias. Para completar, cuéntanos también ${lista(faltan.map((k) => ETIQUETA_FALTANTE[k]))}.`
}

/** Primer mensaje que ya trae algunos datos: saludo pidiendo solo lo que falta. */
export function textoSaludoFaltantes(faltan: DatoPedido[]): string {
  return `¡Hola! 👋 Gracias por escribir a SAGAMA Retail. Para atenderte mejor, cuéntanos también ${lista(faltan.map((k) => ETIQUETA_FALTANTE[k]))}.`
}

export function textoPreguntaHora(fecha: string): string {
  const dia = nombreDia(fecha)
  return `¡Gracias! El ${dia} desde las 8:00 a. m. un asesor se comunicará contigo. ¿A qué hora te conviene que te llamemos?`
}

export const TEXTO_REPREGUNTA_HORA =
  '¿Nos indicas una hora aproximada? Por ejemplo: 9:00 a. m., 11:30 a. m. o 3:00 p. m. Atendemos de 8:00 a. m. a 5:00 p. m.'

/** Cierre de toda confirmación: el cambio de hora ya funciona (se reprograma). */
export const TEXTO_OTRA_HORA = 'Si prefieres otra hora, escríbenos.'

/** " al 987 654 321" si dio otro número para la llamada. */
function alNumero(telefono: string | null | undefined): string {
  if (!telefono) return ''
  const d = telefono.replace(/\D/g, '').slice(-9)
  return ` al ${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`
}

export function textoConfirmacion(fecha: string, minutos: number, telefono?: string | null): string {
  return `Listo, te llamaremos${alNumero(telefono)} el ${nombreDia(fecha)} a las ${horaLegible(minutos)} 🙌 ${TEXTO_OTRA_HORA}`
}

export function textoConfirmacionAjustada(fecha: string, minutos: number, telefono?: string | null): string {
  return `Nuestro horario de llamadas es de 8:00 a. m. a 5:00 p. m. (almuerzo de 12:45 a 2:00 p. m.). Te proponemos el ${nombreDia(fecha)} a las ${horaLegible(minutos)}${alNumero(telefono) ? `, te llamaremos${alNumero(telefono)}` : ''} 🙌 ${TEXTO_OTRA_HORA}`
}

export function textoConfirmacionPorDefecto(fecha: string, minutos: number, telefono?: string | null): string {
  return textoConfirmacion(fecha, minutos, telefono)
}

export function textoReprogramada(fecha: string, minutos: number, telefono?: string | null): string {
  return `Listo, cambiamos tu llamada: te llamaremos${alNumero(telefono)} el ${nombreDia(fecha)} a las ${horaLegible(minutos)} 🙌`
}

export function textoRecordatorio(fecha: string, minutos: number, telefono?: string | null): string {
  return `Te llamaremos${alNumero(telefono)} el ${nombreDia(fecha)} a las ${horaLegible(minutos)} 🙌 ${TEXTO_OTRA_HORA}`
}

/** Pregunta por el precio: nunca se da; lo cotiza el asesor. */
export function textoPrecio(fecha: string): string {
  return `Los precios y la cotización te los dará un asesor el ${nombreDia(fecha)} 🙌`
}

/** Quiere que lo llamen ya / hoy / hablar con una persona ahora. */
export function textoLlamarYa(fecha: string): string {
  return `Nuestro equipo atiende de lunes a viernes desde las 8:00 a. m. El ${nombreDia(fecha)} un asesor se comunicará contigo.`
}

export function textoNoLlamada(fecha: string): string {
  return `Entendido, no te llamaremos. El ${nombreDia(fecha)} desde las 8:00 a. m. un asesor te escribirá por este chat 🙌`
}

export const TEXTO_CANCELADO = 'Entendido, gracias por avisarnos. Si más adelante necesitas algo, escríbenos por aquí 🙌'

export const TEXTO_INSULTO = 'Lamentamos la molestia. Queremos ayudarte.'

export const TEXTO_OTRO_IDIOMA = '¡Hola! Te atendemos en español 🙂'

/** La IA no pudo responder una pregunta a mitad del flujo. */
export function textoPreguntaParaAsesor(fecha: string): string {
  return `Esa consulta te la responde un asesor el ${nombreDia(fecha)}.`
}

/** Resumen de una línea para notas y el panel. */
export function resumenDatos(d: DatosFinde): string {
  const partes = [
    d.nombre ?? 'sin nombre',
    d.tipo ? `${d.tipo}${d.detalle ? `: ${d.detalle}` : ''}` : d.detalle,
    d.rubro,
    d.ubicacion === 'lima' ? 'Lima' : d.ubicacion === 'provincia' ? `Provincia${d.ciudad ? ` (${d.ciudad})` : ''}` : null,
  ].filter((p): p is string => Boolean(p))
  return partes.join(' · ')
}
