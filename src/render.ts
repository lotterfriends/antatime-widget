import type { ProjectView, View } from './daemon.ts';

export type Format = 'json' | 'text' | 'swiftbar' | 'waybar' | 'genmon';

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Die Projektliste als Textzeilen für Tooltips (Waybar, Xfce), die keine
 * Knöpfe darstellen können: Überschriften der Gruppen mit Doppelpunkt, das
 * laufende Projekt mit „▶ … – läuft“. Leer ohne Projekte.
 */
export function projectLines(projects: readonly ProjectView[]): string[] {
  if (projects.length === 0) return [];
  return [
    '',
    'Projekte:',
    ...projects.map((p) => (p.header ? `${p.name}:` : p.running ? `▶ ${p.name} – läuft` : `• ${p.name}`)),
  ];
}

/** Pfad, der im Projekt der Zeile `p` startet bzw. dorthin wechselt. */
export const projectPath = (p: ProjectView) => (p.id === null ? '/project' : `/project/${encodeURIComponent(p.id)}`);

/**
 * Ausgabe für Leisten, die ein Skript abfragen (statt eines eigenen Widgets).
 * `dark` wählt für SwiftBar die Projektfarben des dunklen Farbschemas.
 */
export function render(v: View, format: Format, port: number, dark = false): string {
  const base = `http://127.0.0.1:${port}`;
  const symbol = v.running ? '▶' : '⏸';
  const lines = [v.status, v.current, v.today, ...(v.hint ? [v.hint] : [])];
  switch (format) {
    case 'text':
      return `${symbol} ${v.text}\n`;
    case 'swiftbar': {
      // SwiftBar/xbar (macOS): erste Zeile = Menüleiste, danach das Menü.
      const action = (label: string, path: string) =>
        `${label} | bash=/usr/bin/curl param1=-fsS param2=-o param3=/dev/null param4=-X param5=POST ` +
        `param6=${base}${path} terminal=false refresh=true`;
      // Projekte: je Zeile ein Menüeintrag, der dort startet, dorthin
      // wechselt oder – am laufenden – pausiert. Der Farbpunkt (SF Symbol)
      // und der Haken sind SwiftBar-Parameter; xbar übergeht sie, dort
      // bleibt „– läuft“ als Kennzeichnung. „|“ trennt die Parameter ab und
      // darf im Namen nicht vorkommen.
      const label = (name: string) => name.replace(/\|/g, '¦').replace(/\s+/g, ' ');
      const project = (p: ProjectView) =>
        p.header
          ? label(p.name)
          : action(p.running ? `${label(p.name)} – läuft` : label(p.name), p.running ? '/pause' : projectPath(p)) +
            (p.color ? ` sfimage=circle.fill sfcolor=${dark ? p.color.dark : p.color.light}` : '') +
            (p.running ? ' checked=true' : '');
      return [
        `${symbol} ${v.text} | font=Menlo`,
        '---',
        ...lines,
        ...(v.configured ? ['---', v.running ? action('Pause', '/pause') : action('Start', '/start')] : []),
        ...(v.configured && v.projects.length > 0 ? ['---', ...v.projects.map(project)] : []),
        '',
      ].join('\n');
    }
    case 'waybar':
      return `${JSON.stringify({
        text: `${symbol} ${v.text}`,
        // Waybar liest den Tooltip als Pango-Markup: Projektnamen maskieren.
        tooltip: [...lines, ...projectLines(v.projects).map(xml)].join('\n'),
        class: !v.configured ? 'unconfigured' : v.running ? 'running' : 'paused',
      })}\n`;
    case 'genmon':
      // Xfce „Generic Monitor“: Klick schaltet um.
      return [
        `<txt>${xml(`${symbol} ${v.text}`)}</txt>`,
        `<tool>${xml([...lines, ...projectLines(v.projects)].join('\n'))}</tool>`,
        `<txtclick>curl -fsS -o /dev/null -X POST ${base}/toggle</txtclick>`,
        '',
      ].join('\n');
    default:
      return `${JSON.stringify(v)}\n`;
  }
}
