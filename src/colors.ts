/**
 * Projektfarben wie in der App (antatime-app/lib/widgets/project_color.dart):
 * sechs Farben in je drei Schattierungen (erste Zeile = Grundton), jeweils
 * für helles und dunkles Farbschema. Gespeichert und synchronisiert wird nur
 * der Platz in der Palette.
 */
export const PROJECT_COLORS = 6;
export const PROJECT_SHADES = 3;

/** Farbe für helle und für dunkle Oberflächen (`#RRGGBB`). */
export interface ThemedColor {
  light: string;
  dark: string;
}

const LIGHT = [
  ['#0B61A4', '#9A4059', '#346A22', '#6251A6', '#636100', '#87458A'],
  ['#4284CA', '#C5627B', '#578F42', '#8575CC', '#878511', '#AE68B0'],
  ['#003F6F', '#701F39', '#114801', '#402F82', '#414000', '#612367'],
] as const;

const DARK = [
  ['#A0C9FF', '#FFB1C2', '#9AD680', '#CBBEFF', '#CECB56', '#FAACF9'],
  ['#5999E0', '#DE7690', '#6BA454', '#9A89E2', '#9C9A28', '#C57CC6'],
  ['#357ABF', '#B85871', '#4D8439', '#7B6AC1', '#7D7B00', '#A25EA5'],
] as const;

/** Grundfarbe der App (Türkis) – die Farbe des Standardprojekts. */
export const ACCENT_COLOR: ThemedColor = { light: '#00796B', dark: '#80CBC4' };

/** Farbe des Platzes `index` der Palette, mit `shade` eine ihrer Schattierungen. */
export function paletteColor(index: number, shade = 0): ThemedColor {
  const s = ((shade % PROJECT_SHADES) + PROJECT_SHADES) % PROJECT_SHADES;
  const i = ((index % PROJECT_COLORS) + PROJECT_COLORS) % PROJECT_COLORS;
  return { light: LIGHT[s]![i]!, dark: DARK[s]![i]! };
}

/**
 * Platz in der Palette für ein Projekt oder eine Gruppe ohne zugewiesene
 * Farbe – aus der ID abgeleitet (über UTF-16-Einheiten) und damit auf allen
 * Geräten gleich, wie `fallbackProjectColor` in der App.
 */
export function fallbackProjectColor(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0x3fffffff;
  return h % PROJECT_COLORS;
}
