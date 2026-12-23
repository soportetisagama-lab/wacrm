// Detecta Lima o provincia sin IA, para cuando la IA no responde.

const LIMA_RE =
  /\b(?:lima|callao|ventanilla|miraflores|san isidro|surco|surquillo|san borja|la molina|barranco|chorrillos|san miguel|magdalena|pueblo libre|jesus maria|lince|brena|la victoria|ate|santa anita|el agustino|san luis|san juan de lurigancho|sjl|san juan de miraflores|sjm|villa el salvador|villa maria del triunfo|vmt|los olivos|san martin de porres|smp|independencia|comas|carabayllo|puente piedra|ancon|santa rosa|rimac|lurin|pachacamac|chaclacayo|lurigancho|chosica|huachipa|bellavista|la perla)\b/

const PROVINCIA_RE =
  /\b(?:provincia|amazonas|ancash|apurimac|arequipa|ayacucho|cajamarca|cusco|cuzco|huancavelica|huanuco|ica|junin|la libertad|lambayeque|loreto|madre de dios|moquegua|pasco|piura|puno|san martin(?! de porres)|tacna|tumbes|ucayali|trujillo|chiclayo|iquitos|pucallpa|huancayo|huaraz|chimbote|juliaca|tarapoto|sullana|talara|paita|jaen|huacho|huaral|barranca|canete|chincha|pisco|nazca|ilo|abancay|puerto maldonado|moyobamba|tingo maria|chachapoyas|satipo|la merced|chanchamayo|tarma|jauja)\b/

/** "Av. Arequipa" o "jr. Cusco" son calles, no ciudades. */
const CALLE_RE = /\b(?:av|avenida|jr|jiron|ca|calle|psje|pasaje|urb|urbanizacion)\.?\s+\S+(?:\s+\d+)?/g

export function detectarUbicacion(texto: string): 'lima' | 'provincia' | null {
  const t = texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(CALLE_RE, ' ')
  const lima = LIMA_RE.test(t)
  const provincia = PROVINCIA_RE.test(t)
  if (lima === provincia) return null
  return lima ? 'lima' : 'provincia'
}
