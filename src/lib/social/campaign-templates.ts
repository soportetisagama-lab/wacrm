// Starting points for a comment campaign. The texts go to customers, so
// they are always in Spanish and name no product: they fit every line.
// What is between [brackets] must be filled in before saving.

export interface CampaignTemplate {
  key: 'navidad' | 'anioNuevo' | 'fiestasPatrias' | 'ubicacion'
  name: string
  keywords: string[]
  public_text: string
  private_text: string
  /** Last day, MM-DD. */
  endsOn?: string
}

export const CAMPAIGN_TEMPLATES: readonly CampaignTemplate[] = [
  {
    key: 'navidad',
    name: 'Navidad',
    keywords: ['navidad', 'nabidad', 'navida', 'navid', 'navideño', 'navideña'],
    public_text: '¡Hola! Te escribimos por mensaje privado. ¡Felices fiestas! 🎄',
    private_text:
      '¡Hola! 🎄 Esta Navidad, dale a tu negocio el mejor regalo: empezarlo o renovarlo. Si te interesa, ¿nos compartes tu número de celular para contactarte?',
    endsOn: '12-25',
  },
  {
    key: 'anioNuevo',
    name: 'Año Nuevo',
    keywords: ['año nuevo', 'fin de año'],
    public_text: '¡Hola! Te escribimos por mensaje privado. ¡Feliz Año Nuevo! 🎉',
    private_text:
      '¡Hola! 🎉 Empieza el año renovando tu negocio. Si te interesa, ¿nos compartes tu número de celular para contactarte?',
    endsOn: '01-06',
  },
  {
    key: 'fiestasPatrias',
    name: 'Fiestas Patrias',
    keywords: ['fiestas patrias', '28 de julio', 'patrias'],
    public_text: '¡Hola! Te escribimos por mensaje privado. ¡Felices Fiestas Patrias! 🇵🇪',
    private_text:
      '¡Hola! 🇵🇪 En estas Fiestas Patrias, dale un nuevo impulso a tu negocio. Si te interesa, ¿nos compartes tu número de celular para contactarte?',
    endsOn: '07-31',
  },
  {
    key: 'ubicacion',
    name: 'Ubicación',
    keywords: ['ubicación', 'ubicados', 'dirección', 'dónde están', 'dónde queda', 'dónde se ubican'],
    public_text: '¡Hola! Te enviamos nuestra ubicación por mensaje privado 📍',
    private_text:
      '¡Hola! 📍 Estamos en [escribe la dirección]. ¿Nos compartes tu número de celular para coordinar tu visita?',
  },
]

/** The next time that MM-DD comes, today included (`today`: YYYY-MM-DD). */
export function nextDay(monthDay: string, today: string): string {
  const year = Number(today.slice(0, 4))
  const day = `${year}-${monthDay}`
  return day >= today ? day : `${year + 1}-${monthDay}`
}
