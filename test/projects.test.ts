import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ACCENT_COLOR, fallbackProjectColor, paletteColor } from '../src/colors.ts';
import { findProject, projectView, type ProjectView, type View } from '../src/daemon.ts';
import { Vault } from '../src/model.ts';
import { projectLines, render } from '../src/render.ts';

const at = (h: number, m = 0, s = 0) => new Date(2026, 10, 25, h, m, s).getTime(); // Mittwoch

/** Vault mit Einstellungen und Projekten (`id: name`). */
function setup(settings: Record<string, unknown>, projects: Record<string, string> = {}): Vault {
  const v = new Vault();
  for (const [k, value] of Object.entries(settings)) v.applyRemote(`c:${k}`, 1, JSON.stringify(value));
  for (const [id, name] of Object.entries(projects)) v.applyRemote(`p:${id}`, 1, JSON.stringify({ id, name }));
  return v;
}

function session(v: Vault, id: string, start: number, end: number | null, projectId?: string): void {
  const json: Record<string, unknown> = { id, startUtc: new Date(start).toISOString() };
  if (end !== null) json.endUtc = new Date(end).toISOString();
  if (projectId !== undefined) json.projectId = projectId;
  v.applyRemote(`s:${id}`, 1, JSON.stringify(json));
}

/** Zeilen kurz: Überschriften als `# Name`, das laufende Projekt mit `*`. */
const names = (v: Vault) => v.projectRows().map((r) => (r.header ? `# ${r.name}` : r.running ? `${r.name}*` : r.name));
const row = (v: Vault, id: string | null) => v.projectRows().find((r) => !r.header && r.id === id)!;
const stored = (v: Vault, id: string) => JSON.parse(v.records.get(`s:${id}`)!.content!) as Record<string, unknown>;

const PROJECTS = { a: 'Webshop', b: 'angebot', c: 'Zentrale' };

test('Projektliste: nur mit „Auf Projekte buchen“ und nur mit Projekten', () => {
  assert.deepEqual(names(setup({}, PROJECTS)), []);
  assert.deepEqual(names(setup({ projectBooking: false }, PROJECTS)), []);
  assert.deepEqual(names(setup({ projectBooking: true })), []);
  // Nur archivierte: nichts zur Wahl außer dem Standardprojekt.
  assert.deepEqual(names(setup({ projectBooking: true, archivedProjects: ['a'] }, { a: 'Webshop' })), []);
});

test('Projektliste: Standardprojekt zuerst, dann nach Name und ID bzw. projectOrder', () => {
  assert.deepEqual(names(setup({ projectBooking: true }, PROJECTS)), ['Allgemein', 'angebot', 'Webshop', 'Zentrale']);
  assert.deepEqual(
    names(setup({ projectBooking: true, defaultProjectName: 'Sonstiges', projectOrder: ['c', 'weg', 'a', 'c'] }, PROJECTS)),
    ['Sonstiges', 'Zentrale', 'Webshop', 'angebot'],
  );
  // Gleicher Name: nach ID.
  assert.deepEqual(
    setup({ projectBooking: true }, { y: 'Gleich', x: 'gleich' }).projectRows().map((r) => r.id),
    [null, 'x', 'y'],
  );
  // Gelöschte Projekte fehlen.
  const v = setup({ projectBooking: true }, PROJECTS);
  v.applyRemote('p:b', 2, null);
  assert.deepEqual(names(v), ['Allgemein', 'Webshop', 'Zentrale']);
});

test('Projektliste: archivierte fehlen – außer dem gerade laufenden', () => {
  const v = setup({ projectBooking: true, archivedProjects: ['a', 'b'] }, PROJECTS);
  assert.deepEqual(names(v), ['Allgemein', 'Zentrale']);
  session(v, 's1', at(8), null, 'a');
  assert.deepEqual(names(v), ['Allgemein', 'Webshop*', 'Zentrale']);
  v.toggle(at(9));
  assert.deepEqual(names(v), ['Allgemein', 'Zentrale']);
});

test('Projektliste: das laufende Projekt ist markiert, ein gelöschtes zählt als Standardprojekt', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  assert.deepEqual(names(v), ['Allgemein', 'angebot', 'Webshop', 'Zentrale']);
  session(v, 's1', at(8), null, 'c');
  assert.deepEqual(names(v), ['Allgemein', 'angebot', 'Webshop', 'Zentrale*']);
  session(v, 's1', at(8), null, 'weg');
  assert.deepEqual(names(v), ['Allgemein*', 'angebot', 'Webshop', 'Zentrale']);
  session(v, 's1', at(8), null);
  assert.deepEqual(names(v), ['Allgemein*', 'angebot', 'Webshop', 'Zentrale']);
});

test('Projektliste: Gruppen als Überschriften, erst die Projekte ohne Gruppe', () => {
  const groups = [
    { id: 'g1', name: 'Kunde A', projects: ['c', 'weg', 'a'] },
    { id: 'g2', name: 'Leer', projects: ['x'] },
    // `a` steht schon in der ersten Gruppe.
    { id: 'g3', name: 'Kunde B', projects: ['a', 'd'] },
    { id: 'g1', name: 'Doppelt', projects: ['b'] },
    { name: 'Ohne ID', projects: ['b'] },
  ];
  const projects = { ...PROJECTS, d: 'Doku', x: 'Alt' };
  const settings = { projectBooking: true, projectGroups: groups, archivedProjects: ['x'] };
  // Ausgeschaltet wirken die Gruppen nicht.
  assert.deepEqual(names(setup(settings, projects)), ['Allgemein', 'angebot', 'Doku', 'Webshop', 'Zentrale']);
  const v = setup({ ...settings, projectGrouping: true }, projects);
  assert.deepEqual(names(v), ['Allgemein', 'angebot', '# Kunde A', 'Webshop', 'Zentrale', '# Kunde B', 'Doku']);
  // Das laufende archivierte Projekt bringt seine Gruppe mit.
  session(v, 's1', at(8), null, 'x');
  assert.deepEqual(names(v).slice(-4), ['# Leer', 'Alt*', '# Kunde B', 'Doku']);
});

test('Projektliste: Farben nur eingeschaltet; zugewiesen, sonst aus der ID', () => {
  assert.equal(fallbackProjectColor('a'), 97 % 6);
  assert.equal(fallbackProjectColor('ab'), (97 * 31 + 98) % 6);
  // Lange IDs: wie in Dart mit ganzen Zahlen gerechnet (hier per BigInt).
  const exact = (id: string) => {
    let h = 0n;
    for (const c of id) h = (h * 31n + BigInt(c.charCodeAt(0))) & 0x3fffffffn;
    return Number(h % 6n);
  };
  for (const id of ['mhu2k9x4abcdefgh', '1ipq3x7v9k2f0zzzz', 'Ärger-ß-Projekt']) {
    assert.equal(fallbackProjectColor(id), exact(id));
  }

  const off = setup({ projectBooking: true, projectColorMap: { a: 4 } }, PROJECTS);
  assert.deepEqual(off.projectRows().map((r) => [r.color, r.accent]), Array(4).fill([null, false]));

  const v = setup({ projectBooking: true, projectColors: true, projectColorMap: { a: 4, b: 9 } }, PROJECTS);
  assert.deepEqual(row(v, null), {
    id: null, name: 'Allgemein', header: false, color: null, shade: 0, accent: true, running: false,
  });
  assert.equal(row(v, 'a').color, 4);
  assert.equal(row(v, 'b').color, fallbackProjectColor('b')); // 9 ist kein Platz der Palette
  assert.equal(row(v, 'c').color, fallbackProjectColor('c'));
  assert.equal(row(v, 'a').shade, 0);
});

test('Projektliste: in Gruppen die Gruppenfarbe mit Schattierung', () => {
  const projects = { a: 'A', b: 'B', c: 'C', d: 'D', e: 'E', f: 'F' };
  const groups = [
    { id: 'g1', name: 'Eins', color: 2, projects: ['a', 'b', 'c', 'd'], shades: { b: 0, c: 7 } },
    { id: 'g2', name: 'Zwei', projects: ['e'] },
  ];
  const v = setup(
    { projectBooking: true, projectColors: true, projectGrouping: true, projectGroups: groups, projectColorMap: { a: 5, f: 1 } },
    projects,
  );
  const cs = (id: string) => [row(v, id).color, row(v, id).shade];
  assert.deepEqual(cs('a'), [2, 0]); // Platz 0 in der Gruppe; die eigene Farbe gilt dort nicht
  assert.deepEqual(cs('b'), [2, 0]); // gespeicherte Schattierung
  assert.deepEqual(cs('c'), [2, 2]); // 7 ist ungültig → Platz 2
  assert.deepEqual(cs('d'), [2, 0]); // Platz 3 modulo 3
  assert.deepEqual(cs('e'), [fallbackProjectColor('g2'), 0]);
  assert.deepEqual(cs('f'), [1, 0]);
  // Überschriften tragen keine Farbe.
  assert.deepEqual(v.projectRows().filter((r) => r.header).map((r) => [r.color, r.accent]), [[null, false], [null, false]]);
});

test('Farben der Anzeige: Palette der App, Standardprojekt in der Grundfarbe', () => {
  assert.deepEqual(paletteColor(0), { light: '#0B61A4', dark: '#A0C9FF' });
  assert.deepEqual(paletteColor(5, 1), { light: '#AE68B0', dark: '#C57CC6' });
  assert.deepEqual(paletteColor(2, 2), { light: '#114801', dark: '#4D8439' });
  const base = { id: 'a', name: 'A', header: false, shade: 0, accent: false, running: true };
  assert.deepEqual(projectView({ ...base, color: 3, shade: 1 }), {
    id: 'a', name: 'A', header: false, running: true, color: { light: '#8575CC', dark: '#9A89E2' },
  });
  assert.equal(projectView({ ...base, color: null }).color, null);
  assert.deepEqual(projectView({ ...base, id: null, color: null, accent: true }).color, ACCENT_COLOR);
  assert.deepEqual(ACCENT_COLOR, { light: '#00796B', dark: '#80CBC4' });
});

test('Projekt starten: neuer Abschnitt im gewählten Projekt', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  assert.equal(v.startProject('a', at(8)), true);
  const [s] = v.sessions();
  assert.deepEqual(Object.keys(stored(v, s!.id)), ['id', 'start', 'startUtc', 'projectId']);
  assert.equal(stored(v, s!.id).projectId, 'a');
  assert.equal(s!.start, at(8));
  assert.deepEqual(v.pending(), [`s:${s!.id}`]);
  // Läuft das Projekt schon: nichts.
  assert.equal(v.startProject('a', at(8, 30)), false);
  assert.equal(v.sessions().length, 1);

  const d = setup({ projectBooking: true }, PROJECTS);
  d.startProject(null, at(8));
  assert.equal('projectId' in stored(d, d.sessions()[0]!.id), false);
  assert.equal(d.startProject(null, at(9)), false);
});

test('Projekt starten: gelöschte und archivierte zählen als Standardprojekt', () => {
  for (const id of ['weg', 'a']) {
    const v = setup({ projectBooking: true, archivedProjects: ['a'] }, PROJECTS);
    v.startProject(id, at(8));
    assert.equal('projectId' in stored(v, v.sessions()[0]!.id), false);
    assert.equal(row(v, null).running, true);
  }
});

test('Projekt wechseln: der laufende Abschnitt endet, der neue beginnt ohne Pause', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  v.applyRemote('s:s1', 5, JSON.stringify({ id: 's1', startUtc: new Date(at(8)).toISOString(), note: 'Büro', projectId: 'a', neu: 1 }));
  assert.equal(v.startProject('b', at(9)), true);
  const [first, second] = v.sessions();
  assert.equal(v.sessions().length, 2);
  assert.equal(first!.end, at(9));
  assert.deepEqual(Object.keys(stored(v, 's1')), ['id', 'start', 'startUtc', 'end', 'endUtc', 'note', 'projectId', 'neu']);
  assert.equal(stored(v, 's1').projectId, 'a');
  // Wie bei „Pause“: Der Stand, auf dem das Ende beruht, ist vermerkt.
  assert.equal(v.records.get('s:s1')!.stopBase, 5);
  assert.equal(second!.start, at(9));
  assert.equal(second!.end, null);
  assert.equal(second!.json.projectId, 'b');
  assert.equal(v.today(at(10)).workedMs, 2 * 3_600_000);
  assert.deepEqual(names(v), ['Allgemein', 'angebot*', 'Webshop', 'Zentrale']);
  // Zum Standardprojekt.
  v.startProject(null, at(10));
  assert.equal(v.sessions().length, 3);
  assert.equal('projectId' in v.sessions()[2]!.json, false);
  assert.equal(row(v, null).running, true);
});

test('Projekt wechseln unter einer Minute: umbuchen statt teilen', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  v.applyRemote('s:s1', 5, JSON.stringify({ id: 's1', startUtc: new Date(at(8)).toISOString(), note: 'Büro', projectId: 'a' }));
  assert.equal(v.startProject('b', at(8, 0, 59)), true);
  assert.equal(v.sessions().length, 1);
  assert.deepEqual(stored(v, 's1'), {
    id: 's1', start: '2026-11-25T08:00:00.000', startUtc: new Date(at(8)).toISOString(), note: 'Büro', projectId: 'b',
  });
  assert.equal(v.records.get('s:s1')!.pending, true);
  // Aufs Standardprojekt umbuchen entfernt das Projekt.
  v.startProject(null, at(8, 0, 30));
  assert.equal('projectId' in stored(v, 's1'), false);
  assert.equal(v.sessions()[0]!.end, null);
  // Ab einer Minute wird geteilt.
  v.startProject('c', at(8, 1));
  assert.equal(v.sessions().length, 2);
  assert.equal(v.sessions()[0]!.end, at(8, 1));
});

test('Projekt starten nach unter einer Minute Pause: fortsetzen nur im selben Projekt', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  session(v, 's1', at(8), at(9), 'a');
  assert.equal(v.startProject('a', at(9, 0, 30)), true);
  assert.equal(v.sessions().length, 1);
  assert.equal(v.sessions()[0]!.end, null);

  const other = setup({ projectBooking: true }, PROJECTS);
  session(other, 's1', at(8), at(9), 'a');
  other.startProject('b', at(9, 0, 30));
  assert.equal(other.sessions().length, 2);
  assert.equal(other.sessions()[0]!.end, at(9));
  assert.equal(other.sessions()[1]!.json.projectId, 'b');

  // Nach einer echten Pause immer ein neuer Abschnitt.
  const later = setup({ projectBooking: true }, PROJECTS);
  session(later, 's1', at(8), at(9), 'a');
  later.startProject('a', at(9, 1));
  assert.equal(later.sessions().length, 2);

  // Standardprojekt setzt einen Abschnitt ohne Projekt fort.
  const std = setup({ projectBooking: true }, PROJECTS);
  session(std, 's1', at(8), at(9));
  std.startProject(null, at(9, 0, 10));
  assert.equal(std.sessions().length, 1);
});

test('Pause am laufenden Projekt beendet es; mehrere laufende enden beim Wechsel alle', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  v.startProject('a', at(8));
  assert.equal(row(v, 'a').running, true);
  assert.equal(v.toggle(at(9), false), true);
  assert.equal(v.projectRows().some((r) => r.running), false);
  assert.equal(v.today(at(9, 30)).running, false);
  assert.equal(v.today(at(9, 30)).workedMs, 3_600_000);

  const twice = setup({ projectBooking: true }, PROJECTS);
  session(twice, 's1', at(8), null, 'a');
  session(twice, 's2', at(8, 59, 30), null, 'a');
  twice.startProject('b', at(9));
  assert.deepEqual(twice.sessions().map((s) => [s.end, s.json.projectId]), [[at(9), 'a'], [at(9), 'a'], [null, 'b']]);
});

test('Umbuchen auf veraltetem Stand lässt eine anderswo beendete Arbeitszeit nicht wieder laufen', () => {
  const running = JSON.stringify({ id: 's1', startUtc: new Date(at(8)).toISOString(), projectId: 'a' });
  const ended = JSON.stringify({
    id: 's1', startUtc: new Date(at(8)).toISOString(), endUtc: new Date(at(8, 0, 20)).toISOString(), projectId: 'a',
  });
  const v = setup({ projectBooking: true }, PROJECTS);
  v.applyRemote('s:s1', 5, running);
  v.startProject('b', at(8, 0, 40));
  assert.equal(v.records.get('s:s1')!.stopBase, 5);
  // Nochmals umbuchen und pausieren: Alles beruht auf dem Stand vor der ersten Änderung.
  v.startProject('c', at(8, 0, 50));
  assert.equal(v.records.get('s:s1')!.stopBase, 5);
  // Das Ende vom anderen Gerät (älter als die Umbuchung) gilt.
  assert.equal(v.applyRemote('s:s1', 6, ended), true);
  assert.equal(v.sessions()[0]!.end, at(8, 0, 20));
  assert.equal(v.sessions()[0]!.json.projectId, 'a');
  assert.deepEqual(v.pending(), []);

  // Ohne Ende vom anderen Gerät gewinnt die neuere Umbuchung wie üblich.
  const w = setup({ projectBooking: true }, PROJECTS);
  w.applyRemote('s:s1', 5, running);
  w.startProject('b', at(8, 0, 40));
  assert.equal(w.applyRemote('s:s1', 6, JSON.stringify({ ...JSON.parse(running), note: 'x' })), false);
  assert.equal(w.sessions()[0]!.json.projectId, 'b');
  assert.equal(w.sessions()[0]!.end, null);

  // Der vermerkte Stand übersteht Speichern und Laden.
  const copy = new Vault();
  copy.load(JSON.parse(JSON.stringify(w.toJSON())));
  assert.equal(copy.records.get('s:s1')!.stopBase, 5);
});

test('Mehrere laufende in verschiedenen Projekten: Der Klick beendet alle und beginnt neu', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  session(v, 's1', at(8), null, 'a');
  session(v, 's2', at(8, 5), null, 'b');
  assert.equal(v.startProject('a', at(9)), true);
  assert.deepEqual(v.sessions().map((s) => [s.end, s.json.projectId]), [[at(9), 'a'], [at(9), 'b'], [null, 'a']]);
  // Laufen alle schon im gewählten Projekt: nichts.
  const same = setup({ projectBooking: true }, PROJECTS);
  session(same, 's1', at(8), null, 'a');
  session(same, 's2', at(8, 5), null, 'a');
  assert.equal(same.startProject('a', at(9)), false);
  assert.deepEqual(same.pending(), []);
});

test('Projekt starten ohne „Auf Projekte buchen“ bucht aufs Standardprojekt', () => {
  const v = setup({}, PROJECTS);
  assert.equal(v.startProject('a', at(8)), true);
  assert.equal('projectId' in stored(v, v.sessions()[0]!.id), false);
  assert.equal(v.startProject('b', at(9)), false);
});

test('Unlesbarer Projektdatensatz zählt überall als Standardprojekt', () => {
  const v = setup({ projectBooking: true }, PROJECTS);
  v.applyRemote('p:x', 1, '{kaputt');
  v.applyRemote('p:y', 1, '"nur Text"');
  session(v, 's1', at(8), null, 'x');
  assert.deepEqual(names(v), ['Allgemein*', 'angebot', 'Webshop', 'Zentrale']);
  assert.equal(v.startProject(null, at(9)), false);
  assert.equal(v.startProject('y', at(9)), false);
  v.toggle(at(10));
  v.startProject('x', at(11));
  assert.equal('projectId' in v.sessions()[1]!.json, false);
});

test('Dienst: POST /project startet und wechselt, die Anzeige ändert sich nur bei Änderungen', () => {
  // Eigener Prozess: Der Dienst speichert seinen Zustand unter XDG_STATE_HOME.
  const dir = mkdtempSync(join(tmpdir(), 'antatime-widget-test-'));
  try {
    const out = execFileSync(process.execPath, [join(import.meta.dirname, 'daemon-http.ts')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        XDG_STATE_HOME: join(dir, 'state'),
        XDG_CONFIG_HOME: join(dir, 'config'),
        XDG_DATA_HOME: join(dir, 'data'),
      },
    });
    assert.deepEqual(JSON.parse(out), {
      state: 'pausiert: Allgemein, Angebot, Webshop',
      unchanged: true,
      startA: 'läuft: Allgemein, Angebot, Webshop*',
      revUp: true,
      again: 'läuft: Allgemein, Angebot, Webshop*',
      revSame: true,
      switchB: 'läuft: Allgemein, Angebot*, Webshop',
      standard: 'läuft: Allgemein*, Angebot, Webshop',
      pause: 'pausiert: Allgemein, Angebot, Webshop',
      get: 'HTTP 404',
      origin: 'HTTP 403',
      longPoll: 'läuft: Allgemein, Angebot, Webshop*',
      path: 'läuft: Allgemein, Angebot*, Webshop',
      pathStandard: 'läuft: Allgemein*, Angebot, Webshop',
      badPath: 'HTTP 400',
      otherPath: 'HTTP 404',
      swiftbarLight: true,
      swiftbarDark: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const LIST: ProjectView[] = [
  { id: null, name: 'Allgemein', header: false, running: false, color: { light: '#00796B', dark: '#80CBC4' } },
  { id: 'b', name: 'Angebot <neu> & Co', header: false, running: false, color: null },
  { id: null, name: 'Kunde A', header: true, running: false, color: null },
  { id: 'd/1', name: 'Doku | intern', header: false, running: true, color: { light: '#4284CA', dark: '#5999E0' } },
];
const VIEW: View = {
  rev: 1, configured: true, connected: true, running: true, text: '0:42', status: 'Arbeitszeit läuft',
  current: 'Derzeit: 0:42 (seit 9:00)', today: 'Heute: 0:42 von 8:00', hint: null, projects: LIST,
};

test('SwiftBar: Projekte als Menüeinträge mit Start, Wechsel und Pause', () => {
  const curl = (path: string) =>
    `bash=/usr/bin/curl param1=-fsS param2=-o param3=/dev/null param4=-X param5=POST param6=http://127.0.0.1:1234${path} terminal=false refresh=true`;
  const menu = (dark: boolean) => render(VIEW, 'swiftbar', 1234, dark).split('\n').slice(7);
  assert.deepEqual(menu(false), [
    '---',
    `Allgemein | ${curl('/project')} sfimage=circle.fill sfcolor=#00796B`,
    `Angebot <neu> & Co | ${curl('/project/b')}`,
    'Kunde A',
    // „|“ im Namen ersetzt, die ID im Pfad maskiert, am laufenden Projekt Pause.
    `Doku ¦ intern – läuft | ${curl('/pause')} sfimage=circle.fill sfcolor=#4284CA checked=true`,
    '',
  ]);
  assert.match(menu(true)[1]!, /sfcolor=#80CBC4$/);
  assert.equal(render({ ...VIEW, projects: [{ ...LIST[3]!, running: false }] }, 'swiftbar', 1234).includes('/project/d%2F1 '), true);
  // Ohne Projekte wie bisher.
  assert.equal(render({ ...VIEW, projects: [] }, 'swiftbar', 1234).split('\n').length, 8);
});

test('Waybar und Xfce: Projekte im Tooltip, maskiert', () => {
  assert.deepEqual(projectLines([]), []);
  assert.deepEqual(projectLines(LIST), [
    '', 'Projekte:', '• Allgemein', '• Angebot <neu> & Co', 'Kunde A:', '▶ Doku | intern – läuft',
  ]);
  const waybar = JSON.parse(render(VIEW, 'waybar', 1234)) as { tooltip: string };
  assert.equal(
    waybar.tooltip,
    'Arbeitszeit läuft\nDerzeit: 0:42 (seit 9:00)\nHeute: 0:42 von 8:00\n\nProjekte:\n• Allgemein\n' +
      '• Angebot &lt;neu&gt; &amp; Co\nKunde A:\n▶ Doku | intern – läuft',
  );
  assert.match(render(VIEW, 'genmon', 1234), /Heute: 0:42 von 8:00\n\nProjekte:\n• Allgemein\n• Angebot &lt;neu&gt; &amp; Co\n/);
  assert.equal((JSON.parse(render({ ...VIEW, projects: [] }, 'waybar', 1234)) as { tooltip: string }).tooltip.includes('Projekte'), false);
});

test('Befehlszeile: Projekt nach Name oder ID finden', () => {
  assert.equal(findProject(LIST, 'allgemein').id, null);
  assert.equal(findProject(LIST, '  DOKU | Intern ').id, 'd/1');
  assert.equal(findProject(LIST, 'b').id, 'b');
  // Überschriften sind keine Projekte.
  assert.throws(() => findProject(LIST, 'Kunde A'), /Kein Projekt „Kunde A“\. Zur Wahl stehen: Allgemein, Angebot <neu> & Co, Doku \| intern/);
  assert.throws(() => findProject([], 'x'), /keine Projekte/);
  assert.throws(() => findProject([...LIST, { ...LIST[0]!, id: 'z' }], 'Allgemein'), /Mehrere Projekte/);
});
