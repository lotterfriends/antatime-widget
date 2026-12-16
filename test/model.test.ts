import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Vault } from '../src/model.ts';

const at = (h: number, m = 0, s = 0) => new Date(2026, 10, 25, h, m, s).getTime(); // Mittwoch

function session(v: Vault, id: string, start: number, end: number | null, modified = 1): void {
  const json: Record<string, unknown> = { id, start: 'x', startUtc: new Date(start).toISOString() };
  if (end !== null) json.endUtc = new Date(end).toISOString();
  v.applyRemote(`s:${id}`, modified, JSON.stringify(json));
}

test('Start legt eine laufende Arbeitszeit im Format der App an', () => {
  const v = new Vault();
  assert.equal(v.toggle(at(8)), true);
  const [name] = v.pending();
  const j = JSON.parse(v.records.get(name!)!.content!);
  assert.deepEqual(Object.keys(j), ['id', 'start', 'startUtc']);
  assert.equal(j.start, '2026-11-25T08:00:00.000');
  assert.equal(j.startUtc, new Date(at(8)).toISOString());
  assert.equal(`s:${j.id}`, name);
  assert.equal(v.today(at(9)).running, true);
  assert.equal(v.today(at(9)).workedMs, 3_600_000);
});

test('Pause beendet, Start nach kurzer Unterbrechung setzt fort', () => {
  const v = new Vault();
  v.toggle(at(8));
  v.toggle(at(9));
  assert.equal(v.today(at(9, 0, 30)).running, false);
  v.toggle(at(9, 0, 30)); // unter einer Minute: derselbe Abschnitt läuft weiter
  assert.equal(v.sessions().length, 1);
  assert.equal(v.sessions()[0]!.end, null);
  v.toggle(at(10));
  v.toggle(at(10, 30)); // echte Pause: neuer Abschnitt
  assert.equal(v.sessions().length, 2);
  const s = v.today(at(11));
  assert.equal(s.workedMs, 2.5 * 3_600_000);
  assert.equal(s.since, at(10, 30));
});

test('start/pause ändern nichts, wenn der Zustand schon stimmt', () => {
  const v = new Vault();
  assert.equal(v.toggle(at(8), false), false);
  assert.equal(v.toggle(at(8), true), true);
  assert.equal(v.toggle(at(8, 5), true), false);
  assert.equal(v.sessions().length, 1);
});

test('Notiz und unbekannte Felder bleiben beim Pausieren erhalten', () => {
  const v = new Vault();
  v.applyRemote('s:a', 5, JSON.stringify({ id: 'a', start: '2026-11-25T08:00:00.000', note: 'Büro', neu: 1 }));
  v.toggle(at(9));
  const j = JSON.parse(v.records.get('s:a')!.content!);
  assert.deepEqual(Object.keys(j), ['id', 'start', 'startUtc', 'end', 'endUtc', 'note', 'neu']);
  assert.equal(j.end, '2026-11-25T09:00:00.000');
  assert.equal(v.records.get('s:a')!.modified, at(9));
});

test('Zeiten mit Mikrosekunden (native App) werden gelesen', () => {
  const v = new Vault();
  v.applyRemote('s:a', 1, '{"id":"a","start":"2026-11-25T08:00:00.123456","startUtc":"2026-11-25T07:00:00.123456Z"}');
  assert.equal(v.sessions()[0]!.start, Date.parse('2026-11-25T07:00:00.123Z'));
});

test('Heute zählt nur der Anteil des Tages, Überschneidungen einmal', () => {
  const v = new Vault();
  session(v, 'a', new Date(2026, 10, 24, 22).getTime(), at(1)); // über Mitternacht
  session(v, 'b', at(8), at(10));
  session(v, 'c', at(9), null); // doppelter Start
  const s = v.today(at(11));
  assert.equal(s.workedMs, 4 * 3_600_000);
  assert.equal(s.lastEnd, at(10));
});

test('Soll: Arbeitstage, halbe Feiertage und frühere Zeiträume', () => {
  const v = new Vault();
  assert.equal(v.targetMs(new Date(2026, 10, 25)), 8 * 3_600_000);
  assert.equal(v.targetMs(new Date(2026, 10, 28)), 0); // Samstag
  assert.equal(v.targetMs(new Date(2026, 11, 24)), 4 * 3_600_000);
  v.applyRemote('c:dailyHours', 1, '7.5');
  v.applyRemote('c:workdays', 1, '[1,2,3,4]');
  v.applyRemote('c:periods', 1, '[{"until":"2026-10-31","values":{"dailyHours":8.0,"workdays":[1,2,3,4,5]}}]');
  assert.equal(v.targetMs(new Date(2026, 10, 25)), 7.5 * 3_600_000);
  assert.equal(v.targetMs(new Date(2026, 10, 27)), 0); // Freitag, neu frei
  assert.equal(v.targetMs(new Date(2026, 9, 30)), 8 * 3_600_000); // Freitag im alten Zeitraum
});

test('Soll: manuell je Wochentag festgelegte Tagesstunden', () => {
  const v = new Vault();
  v.applyRemote('c:dailyMinutes', 1, '{"1":540,"5":360}');
  assert.equal(v.targetMs(new Date(2026, 10, 23)), 8 * 3_600_000); // Modus aus
  v.applyRemote('c:manualDailyHours', 1, 'true');
  v.applyRemote('c:periods', 1, '[{"until":"2026-10-31","values":{"dailyHours":8.0,"workdays":[1,2,3,4,5]}}]');
  assert.equal(v.targetMs(new Date(2026, 10, 23)), 9 * 3_600_000); // Montag
  assert.equal(v.targetMs(new Date(2026, 10, 25)), 8 * 3_600_000); // Mittwoch, nicht festgelegt
  assert.equal(v.targetMs(new Date(2026, 10, 27)), 6 * 3_600_000); // Freitag
  assert.equal(v.targetMs(new Date(2026, 9, 26)), 8 * 3_600_000); // Montag im alten Zeitraum
});

test('Last-Writer-Wins: ältere Stände vom Server verlieren', () => {
  const v = new Vault();
  v.toggle(at(8));
  const [name] = v.pending();
  v.acked([[name!, at(8)]]);
  assert.deepEqual(v.pending(), []);
  assert.equal(v.applyRemote(name!, at(8) - 1, null), false);
  assert.deepEqual(v.pending(), [name]); // erneut senden
  assert.equal(v.applyRemote(name!, at(8) + 1, null), true);
  assert.equal(v.sessions().length, 0);
  assert.equal(v.payload(name!), `{"k":"${name}","m":${at(8) + 1}}`);
});

test('Zustand übersteht Speichern und Laden', () => {
  const v = new Vault();
  v.applyRemote('c:dailyHours', 7, '8.0');
  v.toggle(at(8));
  v.seq = 42;
  v.epoch = 9;
  const w = new Vault();
  w.load(JSON.parse(JSON.stringify(v.toJSON())));
  assert.deepEqual(w.toJSON(), v.toJSON());
  assert.equal(w.records.get('c:dailyHours')!.content, '8.0');
  assert.equal(w.pending().length, 1);
});

test('Pause auf veraltetem Stand überschreibt kein früheres Ende', () => {
  const v = new Vault();
  session(v, 'a', at(8), null, 5);
  // Tage ohne Verbindung, dann „Pause“ – anderswo wurde längst beendet.
  const late = at(8) + 3 * 86_400_000;
  v.toggle(late, false);
  assert.deepEqual(v.pending(), ['s:a']);
  const saved = new Vault();
  saved.load(JSON.parse(JSON.stringify(v.toJSON())));
  session(saved, 'a', at(8), at(17), 10);
  assert.equal(saved.sessions()[0]!.end, at(17));
  assert.deepEqual(saved.pending(), []);

  // Läuft anderswo unverändert weiter: „Pause“ gilt.
  session(v, 'a', at(8), null, 10);
  assert.equal(v.sessions()[0]!.end, late);
  assert.deepEqual(v.pending(), ['s:a']);
});

test('Soll: Heiligabend und Silvester einzeln kein, halber oder ganzer Feiertag', () => {
  const v = new Vault();
  v.applyRemote('c:christmasEve', 1, '"none"');
  v.applyRemote('c:newYearsEve', 1, '"full"');
  assert.equal(v.targetMs(new Date(2026, 11, 24)), 8 * 3_600_000);
  assert.equal(v.targetMs(new Date(2026, 11, 31)), 0);
  // Alte Einstellung für beide Tage, auch in früheren Zeiträumen.
  const old = new Vault();
  old.applyRemote('c:halfHolidays', 1, 'false');
  assert.equal(old.targetMs(new Date(2026, 11, 24)), 0);
  v.applyRemote('c:periods', 1, '[{"until":"2025-12-31","values":{"halfHolidays":true}}]');
  assert.equal(v.targetMs(new Date(2025, 11, 31)), 4 * 3_600_000);
  assert.equal(v.targetMs(new Date(2026, 11, 31)), 0);
});

test('Start nach einer Pause bucht auf das letzte Projekt von heute', () => {
  const setup = (settings: Record<string, unknown>, project = 'p1'): Vault => {
    const v = new Vault();
    for (const [k, value] of Object.entries(settings)) v.applyRemote(`c:${k}`, 1, JSON.stringify(value));
    v.applyRemote('p:p1', 1, JSON.stringify({ id: 'p1', name: 'Kunde A' }));
    // Gestern zählt nicht; heute zuletzt auf `project`.
    v.applyRemote('p:alt', 1, JSON.stringify({ id: 'alt', name: 'Alt' }));
    const day = 24 * 3_600_000;
    v.applyRemote('s:g', 1, JSON.stringify({
      id: 'g', startUtc: new Date(at(8) - day).toISOString(), endUtc: new Date(at(9) - day).toISOString(), projectId: 'alt',
    }));
    v.applyRemote('s:a', 1, JSON.stringify({
      id: 'a', startUtc: new Date(at(8)).toISOString(), endUtc: new Date(at(9)).toISOString(),
    }));
    v.applyRemote('s:b', 1, JSON.stringify({
      id: 'b', startUtc: new Date(at(9, 30)).toISOString(), endUtc: new Date(at(10)).toISOString(), projectId: project,
    }));
    return v;
  };
  const started = (v: Vault, now = at(11)): Record<string, unknown> => {
    v.toggle(now);
    const [name] = v.pending();
    return JSON.parse(v.records.get(name!)!.content!);
  };

  const j = started(setup({ projectBooking: true }));
  assert.equal(j.projectId, 'p1');
  assert.deepEqual(Object.keys(j), ['id', 'start', 'startUtc', 'projectId']);
  // Pause behält das Projekt.
  const v = setup({ projectBooking: true });
  v.toggle(at(11));
  v.toggle(at(12));
  assert.equal(v.sessions().at(-1)!.json.projectId, 'p1');
  assert.equal(JSON.parse(v.records.get(`s:${v.sessions().at(-1)!.id}`)!.content!).projectId, 'p1');

  // Ausgeschaltet, ohne Projekte, am nächsten Tag oder gelöschtes Projekt: Standardprojekt.
  assert.equal('projectId' in started(setup({ projectBooking: true, resumeLastProject: false })), false);
  assert.equal('projectId' in started(setup({})), false);
  assert.equal('projectId' in started(setup({ projectBooking: true }), at(11) + 24 * 3_600_000), false);
  assert.equal('projectId' in started(setup({ projectBooking: true }, 'weg')), false);
  const deleted = setup({ projectBooking: true });
  deleted.applyRemote('p:p1', 2, null);
  assert.equal('projectId' in started(deleted), false);
  // Archiviert: ebenso – es steht nirgends mehr zur Wahl.
  assert.equal('projectId' in started(setup({ projectBooking: true, archivedProjects: ['p1'] })), false);
  assert.equal(started(setup({ projectBooking: true, archivedProjects: ['p2'] })).projectId, 'p1');
});

test('Start ohne Pause davor bucht auf das Standardprojekt des Wochentags', () => {
  const setup = (settings: Record<string, unknown>): Vault => {
    const v = new Vault();
    for (const [k, value] of Object.entries(settings)) v.applyRemote(`c:${k}`, 1, JSON.stringify(value));
    v.applyRemote('p:p1', 1, JSON.stringify({ id: 'p1', name: 'Kunde A' }));
    v.applyRemote('p:p2', 1, JSON.stringify({ id: 'p2', name: 'Angebot' }));
    return v;
  };
  const project = (v: Vault): unknown => v.sessions().at(-1)!.json.projectId;
  // `at` ist ein Mittwoch (3).
  const wednesday = { projectBooking: true, weekdayProjects: { '3': 'p1', '4': 'p2' } };

  let v = setup(wednesday);
  v.toggle(at(8));
  assert.equal(project(v), 'p1');
  // Nach einer Pause: weiter im letzten Projekt – hier ausdrücklich keins.
  v = setup(wednesday);
  session(v, 'a', at(8), at(9));
  v.toggle(at(10));
  assert.equal(project(v), undefined);
  // … außer das ist ausgeschaltet.
  v = setup({ ...wednesday, resumeLastProject: false });
  session(v, 'a', at(8), at(9));
  v.toggle(at(10));
  assert.equal(project(v), 'p1');

  // Anderer Wochentag, gelöschtes Projekt, ohne Projekte: Standardprojekt.
  v = setup(wednesday);
  v.toggle(at(8) + 2 * 24 * 3_600_000);
  assert.equal(project(v), undefined);
  v = setup({ projectBooking: true, weekdayProjects: { '3': 'weg' } });
  v.toggle(at(8));
  assert.equal(project(v), undefined);
  v = setup({ weekdayProjects: { '3': 'p1' } });
  v.toggle(at(8));
  assert.equal(project(v), undefined);
  v = setup({ ...wednesday, archivedProjects: ['p1'] });
  v.toggle(at(8));
  assert.equal(project(v), undefined);
});
