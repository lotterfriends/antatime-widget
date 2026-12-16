/**
 * Datenstand des Widgets: die synchronisierten Datensätze (wie
 * antatime-app/lib/sync/sync_records.dart) und was das Widget daraus braucht –
 * Start/Pause und die Arbeitszeit von heute.
 *
 *  * `s:<id>`   eine Arbeitszeit
 *  * `a:<id>`   eine Abwesenheit (wird nur durchgereicht)
 *  * `p:<id>`   ein Projekt (`{id,name}`)
 *  * `c:<feld>` eine Einstellung
 *
 * Inhalte bleiben als JSON-Text gespeichert, so wie sie vom Server kamen. Das
 * Widget ändert ausschließlich Arbeitszeiten.
 */
import { PROJECT_COLORS, PROJECT_SHADES, fallbackProjectColor } from './colors.ts';

/** Kürzere Unterbrechungen gelten nicht als Pause (wie in der App). */
export const MIN_BREAK_MS = 60_000;

export interface Entry {
  /** JSON-Text; `null` = gelöscht. */
  content: string | null;
  /** Zeitstempel der Änderung (Hybrid-Uhr, ms) – neuester gewinnt. */
  modified: number;
  /** Lokale Änderung, die der Server noch nicht bestätigt hat. */
  pending: boolean;
  /**
   * Nur bei ausstehenden Änderungen, die eine laufende Arbeitszeit beendet
   * oder umgebucht haben: Zeitstempel des Stands, auf dem das beruhte (siehe
   * `applyRemote`).
   */
  stopBase?: number;
}

/** Hat die Arbeitszeit mit diesem JSON-Text ein Ende? */
function sessionEnded(content: string): boolean {
  try {
    const j = JSON.parse(content) as Record<string, unknown>;
    return j.endUtc != null || j.end != null;
  } catch {
    return false;
  }
}

export interface Session {
  id: string;
  start: number;
  /** `null` = läuft gerade. */
  end: number | null;
  json: Record<string, unknown>;
}

export interface TodayStats {
  running: boolean;
  /** Beginn der laufenden Arbeitszeit. */
  since: number | null;
  /** Letztes Ende heute (für „Pause: …“). */
  lastEnd: number | null;
  workedMs: number;
  targetMs: number;
}

/** Name des Standardprojekts, solange in der App keiner vergeben ist. */
export const DEFAULT_PROJECT_NAME = 'Allgemein';

/**
 * Eine Zeile der Projektliste: ein Projekt (`id` `null` = Standardprojekt)
 * oder die Überschrift einer Gruppe (`header`). `color` und `shade` sind
 * Plätze der Palette (siehe colors.ts); `color` `null` = keine Palettenfarbe,
 * `accent` = Grundfarbe der App (Standardprojekt bei eingeschalteten Farben).
 */
export interface ProjectRow {
  id: string | null;
  name: string;
  header: boolean;
  color: number | null;
  shade: number;
  accent: boolean;
  /** Läuft die Zeiterfassung gerade in diesem Projekt? */
  running: boolean;
}

interface Group {
  id: string;
  name: string;
  color: number;
  projects: string[];
  shades: Record<string, unknown>;
}

const isIndex = (v: unknown, count: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < count;

function parseTime(utc: unknown, local: unknown): number | null {
  // `startUtc`/`endUtc` gehen vor; `start`/`end` sind Ortszeit ohne Zone.
  const s = typeof utc === 'string' ? utc : typeof local === 'string' ? local : null;
  if (s === null) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error('Ungültige Zeit');
  return t;
}

const pad = (n: number, len = 2) => String(n).padStart(len, '0');

export function dayKey(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Ortszeit ohne Zone, wie Darts `toIso8601String()`. */
function localIso(ms: number): string {
  const d = new Date(ms);
  return (
    `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `.${pad(d.getMilliseconds(), 3)}`
  );
}

function newId(now: number): string {
  // Wie in der App: Mikrosekunden und Zufall, jeweils zur Basis 36.
  return (now * 1000).toString(36) + Math.floor(Math.random() * 0x7fffffff).toString(36);
}

/** Felder in der Reihenfolge der App; unbekannte (neuere Version) bleiben. */
function sessionContent(json: Record<string, unknown>, start: number, end: number | null): string {
  const { id, start: _s, startUtc: _su, end: _e, endUtc: _eu, note, ...rest } = json;
  const out: Record<string, unknown> = {
    id,
    start: localIso(start),
    startUtc: new Date(start).toISOString(),
  };
  if (end !== null) {
    out.end = localIso(end);
    out.endUtc = new Date(end).toISOString();
  }
  if (typeof note === 'string' && note !== '') out.note = note;
  return JSON.stringify({ ...out, ...rest });
}

export class Vault {
  /** Höchste Sequenznummer des Servers, die vollständig übernommen ist. */
  seq = 0;
  /** Hybrid-Uhr: nie kleiner als ein bereits gesehener Zeitstempel. */
  clock = 0;
  /** Epoche des Vaults beim letzten Abgleich. */
  epoch: number | null = null;
  readonly records = new Map<string, Entry>();
  #sessions: Session[] | null = null;

  tick(now: number): number {
    this.clock = Math.max(now, this.clock + 1);
    return this.clock;
  }

  /**
   * Übernimmt einen Datensatz vom Server (Last-Writer-Wins nach
   * Zeitstempel). Gibt `true` zurück, wenn sich der Inhalt geändert hat.
   *
   * Ausnahme wie in der App: Wurde hier eine laufende Arbeitszeit beendet,
   * ohne zu wissen, dass sie anderswo längst beendet (oder gelöscht) ist,
   * gilt deren Stand – sonst ersetzte „Pause“ nach Tagen ohne Verbindung das
   * richtige Ende durch „jetzt“, und die Arbeitszeit reichte über alle
   * seither erfassten hinweg. Dasselbe gilt für das Umbuchen einer laufenden
   * Arbeitszeit auf ein anderes Projekt (`startProject`): Sonst liefe eine
   * anderswo schon beendete wieder.
   */
  applyRemote(name: string, modified: number, content: string | null): boolean {
    this.clock = Math.max(this.clock, modified);
    const local = this.records.get(name);
    const staleStop =
      local !== undefined &&
      local.pending &&
      local.stopBase !== undefined &&
      modified > local.stopBase &&
      (content === null || sessionEnded(content));
    if (staleStop) {
      // Weiter unten übernehmen.
    } else if (local && local.modified > modified) {
      // Unser Stand ist neuer; der Server hat ihn überschrieben → erneut senden.
      local.pending = true;
      return false;
    }
    if (!staleStop && local && local.modified === modified) {
      const remote = content ?? '';
      const mine = local.content ?? '';
      if (remote === mine) {
        local.pending = false;
        return false;
      }
      // Gleicher Zeitstempel, anderer Inhalt: Der Inhalt entscheidet, damit
      // alle Geräte denselben Stand behalten.
      if (remote < mine) {
        local.pending = true;
        return false;
      }
    }
    this.records.set(name, { content, modified, pending: false });
    this.#sessions = null;
    return content !== (local?.content ?? null);
  }

  pending(): string[] {
    const out: string[] = [];
    for (const [name, e] of this.records) if (e.pending) out.push(name);
    return out;
  }

  /** Server hat `sent` (Name, Zeitstempel) gespeichert. */
  acked(sent: readonly (readonly [string, number])[]): void {
    for (const [name, modified] of sent) {
      const e = this.records.get(name);
      if (e && e.modified === modified) e.pending = false;
    }
  }

  /** Inhalt für den Server (wird anschließend verschlüsselt). */
  payload(name: string): string {
    const e = this.records.get(name);
    if (!e) throw new Error(`Unbekannter Datensatz ${name}`);
    const head = `{"k":${JSON.stringify(name)},"m":${e.modified}`;
    return e.content === null ? `${head}}` : `${head},"v":${e.content}}`;
  }

  /** Der Vault wurde auf dem Server neu angelegt: von vorn abgleichen. */
  resetRemote(epoch: number | null): void {
    this.seq = 0;
    this.epoch = epoch;
    // Das Widget hält keine eigenen Daten – nur noch nicht bestätigte
    // Änderungen bleiben und werden erneut hochgeladen.
    for (const [name, e] of this.records) if (!e.pending) this.records.delete(name);
    this.#sessions = null;
  }

  clear(): void {
    this.seq = 0;
    this.clock = 0;
    this.epoch = null;
    this.records.clear();
    this.#sessions = null;
  }

  /** Gültige Arbeitszeiten, nach Beginn sortiert. */
  sessions(): Session[] {
    if (this.#sessions) return this.#sessions;
    const out: Session[] = [];
    for (const [name, e] of this.records) {
      if (!name.startsWith('s:') || e.content === null) continue;
      try {
        const json = JSON.parse(e.content) as Record<string, unknown>;
        const start = parseTime(json.startUtc, json.start);
        if (json.id !== name.slice(2) || start === null) continue;
        out.push({ id: name.slice(2), start, end: parseTime(json.endUtc, json.end), json });
      } catch {
        // Unlesbare Datensätze (z. B. neuere App-Version) überspringen.
      }
    }
    out.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    this.#sessions = out;
    return out;
  }

  #setSession(
    s: Session,
    start: number,
    end: number | null,
    now: number,
    json: Record<string, unknown> = s.json,
  ): void {
    const before = this.records.get(`s:${s.id}`);
    const entry: Entry = {
      content: sessionContent(json, start, end),
      modified: this.tick(now),
      pending: true,
    };
    // Pause oder Umbuchen: Eine laufende Arbeitszeit wurde beendet bzw. läuft
    // geändert weiter. Mehrere solche Änderungen nacheinander beruhen alle
    // auf dem Stand vor der ersten.
    if (before && s.end === null && (end !== null || json !== s.json)) {
      entry.stopBase = before.pending && before.stopBase !== undefined ? before.stopBase : before.modified;
    }
    this.records.set(`s:${s.id}`, entry);
    this.#sessions = null;
  }

  /**
   * Start/Pause wie `Repository.toggle` in der App. Mit `to` nur, falls
   * nötig (`true` = starten, `false` = pausieren). Gibt zurück, ob etwas
   * geändert wurde.
   */
  toggle(now: number, to?: boolean): boolean {
    const sessions = this.sessions();
    const running = sessions.filter((s) => s.end === null);
    const isRunning = running.length > 0;
    if (to !== undefined && to === isRunning) return false;
    if (isRunning) {
      // Mehrere laufende gibt es nur kurz nach einem doppelten Start auf
      // zwei Geräten; „Pause“ beendet dann alle.
      for (const s of running) this.#setSession(s, s.start, Math.max(now, s.start), now);
      return true;
    }
    // Pausen unter einer Minute ignorieren: den zuletzt beendeten Abschnitt
    // fortsetzen statt einen neuen zu beginnen.
    let last: Session | null = null;
    for (const s of sessions) if (!last || s.end! > last.end!) last = s;
    if (last) {
      const gap = now - last.end!;
      if (gap >= 0 && gap < MIN_BREAK_MS) {
        this.#setSession(last, last.start, null, now);
        return true;
      }
    }
    this.#addSession(now, this.#autoProjectId(now));
    return true;
  }

  /** Legt einen ab `now` laufenden Abschnitt im Projekt `projectId` an. */
  #addSession(now: number, projectId: string | null): void {
    const id = newId(now);
    const json = projectId === null ? { id } : { id, projectId };
    this.#setSession({ id, start: now, end: null, json }, now, null, now);
  }

  /**
   * Startet im Projekt `projectId` (`null` = Standardprojekt) bzw. bucht die
   * laufende Arbeitszeit ab jetzt darauf – wie `TrackingStore.startProject`
   * der Android-App (`toggle` mit `chooseProject` und `switchProject` in
   * Dart):
   *
   *  * Läuft nichts: neuer Abschnitt im Projekt; nach weniger als einer
   *    Minute Pause wird der letzte fortgesetzt, falls er im selben lief.
   *  * Läuft ein anderes Projekt: Der Abschnitt endet, und ohne Pause
   *    beginnt ein neuer im gewählten. Läuft er erst seit weniger als einer
   *    Minute, wird er stattdessen umgebucht.
   *  * Läuft das Projekt schon: nichts.
   *
   * Ein gelöschtes oder archiviertes Projekt zählt als Standardprojekt –
   * ebenso jedes, solange in der App nicht auf Projekte gebucht wird. Gibt
   * zurück, ob etwas geändert wurde.
   */
  startProject(projectId: string | null, now: number): boolean {
    const target = this.#setting('projectBooking') === true ? this.#existingProject(projectId) : null;
    const sessions = this.sessions();
    const running = sessions.filter((s) => s.end === null);
    const current = running[0];
    if (current) {
      if (running.every((s) => this.#bookedProject(s.json.projectId) === target)) return false;
      // Mehrere laufende (doppelter Start auf zwei Geräten) werden nicht
      // umgebucht, sondern alle beendet.
      if (running.length === 1 && now - current.start < MIN_BREAK_MS) {
        const { projectId: _p, ...rest } = current.json;
        const json = target === null ? rest : { ...rest, projectId: target };
        this.#setSession(current, current.start, null, now, json);
        return true;
      }
      for (const s of running) this.#setSession(s, s.start, Math.max(now, s.start), now);
      this.#addSession(now, target);
      return true;
    }
    let last: Session | null = null;
    for (const s of sessions) if (!last || s.end! > last.end!) last = s;
    if (last) {
      const gap = now - last.end!;
      const lastProject = typeof last.json.projectId === 'string' && last.json.projectId !== ''
        ? last.json.projectId
        : null;
      if (gap >= 0 && gap < MIN_BREAK_MS && lastProject === target) {
        this.#setSession(last, last.start, null, now);
        return true;
      }
    }
    this.#addSession(now, target);
    return true;
  }

  /**
   * Die Projekte, die zur Wahl stehen, wie in der Auswahl der App
   * (`AppData.projectSections`) und im Android-Widget
   * (`TrackingStore.projectRows`): das Standardprojekt, die nicht
   * archivierten ohne Gruppe, dann je Gruppe eine Überschrift und ihre
   * Projekte – in der Reihenfolge der App. Leer, wenn nicht auf Projekte
   * gebucht wird oder außer dem Standardprojekt keines zur Wahl steht.
   */
  projectRows(): ProjectRow[] {
    if (this.#setting('projectBooking') !== true) return [];
    const projects: { id: string; name: string }[] = [];
    for (const key of this.records.keys()) {
      if (!key.startsWith('p:')) continue;
      const name = this.#projectName(key.slice(2));
      if (name !== null) projects.push({ id: key.slice(2), name });
    }
    // Wie `sortProjects` in der App: nach `projectOrder`, der Rest dahinter
    // nach Namen (ohne Groß-/Kleinschreibung) und ID.
    const rank = new Map<string, number>();
    const order = this.#setting('projectOrder');
    if (Array.isArray(order)) for (const id of order) if (typeof id === 'string' && !rank.has(id)) rank.set(id, rank.size);
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    projects.sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra !== undefined || rb !== undefined) {
        if (ra === undefined) return 1;
        if (rb === undefined) return -1;
        return ra - rb;
      }
      return cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id);
    });

    const current = this.sessions().find((s) => s.end === null);
    const isRunning = current !== undefined;
    const runningProject = current ? this.#bookedProject(current.json.projectId) : null;
    // Das laufende Projekt bleibt in der Liste, auch wenn es inzwischen
    // archiviert wurde – sonst ließe es sich hier nicht pausieren.
    const archivedList = this.#setting('archivedProjects');
    const archived = new Set<unknown>(Array.isArray(archivedList) ? archivedList : []);
    const active = projects.filter((p) => !archived.has(p.id) || (isRunning && p.id === runningProject));
    if (active.length === 0) return [];

    const colors = this.#setting('projectColors') === true;
    const colorMapSetting = this.#setting('projectColorMap');
    const colorMap = (colorMapSetting && typeof colorMapSetting === 'object' ? colorMapSetting : {}) as Record<string, unknown>;

    // Gruppen gelten nur eingeschaltet; ein Projekt gehört zur ersten, die
    // es nennt.
    const groups: Group[] = [];
    const groupList = this.#setting('projectGroups');
    if (this.#setting('projectGrouping') === true && Array.isArray(groupList)) {
      for (const g of groupList as unknown[]) {
        if (!g || typeof g !== 'object') continue;
        const { id, name, color, projects: members, shades } = g as Record<string, unknown>;
        if (typeof id !== 'string' || id === '' || typeof name !== 'string') continue;
        if (groups.some((x) => x.id === id)) continue;
        groups.push({
          id,
          name,
          color: isIndex(color, PROJECT_COLORS) ? color : fallbackProjectColor(id),
          projects: [...new Set(Array.isArray(members) ? members.filter((p) => typeof p === 'string' && p !== '') : [])],
          shades: (shades && typeof shades === 'object' ? shades : {}) as Record<string, unknown>,
        });
      }
    }
    const groupOf = (id: string) => groups.find((g) => g.projects.includes(id));

    const row = (p: { id: string; name: string }): ProjectRow => {
      const g = groupOf(p.id);
      const own = colorMap[p.id];
      const stored = g?.shades[p.id];
      return {
        id: p.id,
        name: p.name,
        header: false,
        color: !colors ? null : g ? g.color : isIndex(own, PROJECT_COLORS) ? own : fallbackProjectColor(p.id),
        // Die beim Aufnehmen in die Gruppe vergebene Schattierung; fehlt
        // sie, nach dem Platz in der Gruppe.
        shade: !g ? 0 : isIndex(stored, PROJECT_SHADES) ? stored : g.projects.indexOf(p.id) % PROJECT_SHADES,
        accent: false,
        running: isRunning && runningProject === p.id,
      };
    };

    const defaultName = this.#setting('defaultProjectName');
    const rows: ProjectRow[] = [
      {
        id: null,
        name: typeof defaultName === 'string' && defaultName !== '' ? defaultName : DEFAULT_PROJECT_NAME,
        header: false,
        color: null,
        shade: 0,
        accent: colors,
        running: isRunning && runningProject === null,
      },
    ];
    for (const p of active) if (!groupOf(p.id)) rows.push(row(p));
    for (const g of groups) {
      const members = active.filter((p) => groupOf(p.id) === g);
      if (members.length === 0) continue;
      rows.push({ id: null, name: g.name, header: true, color: null, shade: 0, accent: false, running: false });
      for (const p of members) rows.push(row(p));
    }
    return rows;
  }

  /**
   * Projekt, auf das eine Arbeitszeit gebucht ist; `null` = Standardprojekt,
   * auch für ein gelöschtes (wie `AppData.projectById` in der App) – ein
   * archiviertes bleibt es selbst.
   */
  #bookedProject(id: unknown): string | null {
    return typeof id === 'string' && this.#projectName(id) !== null ? id : null;
  }

  /**
   * Name des Projekts `id`; `null`, wenn es das Projekt nicht (mehr) gibt
   * oder sein Datensatz unlesbar ist – überall dieselbe Entscheidung, damit
   * Liste, laufendes Projekt und Buchung zusammenpassen.
   */
  #projectName(id: string): string | null {
    const c = id === '' ? null : this.records.get(`p:${id}`)?.content;
    if (c == null) return null;
    try {
      const j = JSON.parse(c) as unknown;
      if (!j || typeof j !== 'object') return null;
      const name = (j as Record<string, unknown>).name;
      return typeof name === 'string' ? name : '';
    } catch {
      return null;
    }
  }

  /**
   * Projekt für einen neuen Abschnitt, wie `AppData.autoProjectId` in der
   * App – falls auf Projekte gebucht wird:
   *
   *  * nach einer Pause das der zuletzt beendeten Arbeitszeit von heute,
   *    außer das Weiterarbeiten im letzten Projekt ist ausgeschaltet,
   *  * sonst das Standardprojekt des Wochentags (`weekdayProjects`).
   *
   * `null` = Standardprojekt, auch wenn es das Projekt nicht mehr gibt oder
   * es archiviert ist.
   *
   * Anders als die App weiß das Widget nicht, ob heute schon „Feierabend“
   * gewählt wurde (das merkt sich jedes Gerät für sich): Ein Start danach
   * geht hier ebenfalls im letzten Projekt weiter.
   */
  #autoProjectId(now: number): string | null {
    if (this.#setting('projectBooking') !== true) return null;
    const d = new Date(now);
    if (this.#setting('resumeLastProject') !== false) {
      const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      let last: Session | null = null;
      for (const s of this.sessions()) {
        if (s.end === null || s.end < from || s.end >= to) continue;
        if (!last || s.end > last.end!) last = s;
      }
      if (last) return this.#existingProject(last.json.projectId);
    }
    const weekdays = this.#setting('weekdayProjects');
    if (!weekdays || typeof weekdays !== 'object') return null;
    // 1 = Montag … 7 = Sonntag.
    const weekday = ((d.getDay() + 6) % 7) + 1;
    return this.#existingProject((weekdays as Record<string, unknown>)[String(weekday)]);
  }

  /**
   * `id`, falls es das Projekt (noch) gibt und es nicht archiviert ist
   * (`archivedProjects`) – wie `AppData.activeProjectById` in der App.
   */
  #existingProject(id: unknown): string | null {
    if (typeof id !== 'string' || id === '') return null;
    const archived = this.#setting('archivedProjects');
    if (Array.isArray(archived) && archived.includes(id)) return null;
    return this.#projectName(id) !== null ? id : null;
  }

  #setting(field: string): unknown {
    const c = this.records.get(`c:${field}`)?.content;
    if (c == null) return undefined;
    try {
      return JSON.parse(c);
    } catch {
      return undefined;
    }
  }

  /** Soll-Zeit des Tages wie `BalanceCalculator.targetFor` in der App. */
  targetMs(day: Date): number {
    let values: Record<string, unknown> = {
      dailyHours: this.#setting('dailyHours'),
      workdays: this.#setting('workdays'),
      manualDailyHours: this.#setting('manualDailyHours'),
      dailyMinutes: this.#setting('dailyMinutes'),
      christmasEve: this.#setting('christmasEve'),
      newYearsEve: this.#setting('newYearsEve'),
      halfHolidays: this.#setting('halfHolidays'),
    };
    // Frühere Einstellungen gelten für alle Tage bis einschließlich `until`.
    const periods = this.#setting('periods');
    if (Array.isArray(periods)) {
      const key = dayKey(day);
      const p = periods
        .filter((x) => x && typeof x.until === 'string' && x.values && typeof x.values === 'object')
        .sort((a, b) => (a.until < b.until ? -1 : 1))
        .find((x) => key <= x.until);
      // Zeiträume von vor dem manuellen Modus kennen ihn nicht: dort aus.
      if (p) {
        values = { ...values, manualDailyHours: false, ...p.values };
        // Zeiträume früherer Versionen: dort gilt ihr `halfHolidays`.
        if ('halfHolidays' in p.values && !('christmasEve' in p.values)) {
          delete values.christmasEve;
          delete values.newYearsEve;
        }
      }
    }
    const dailyHours = typeof values.dailyHours === 'number' ? values.dailyHours : 8;
    const workdays = Array.isArray(values.workdays) ? values.workdays : [1, 2, 3, 4, 5];
    // 1 = Montag … 7 = Sonntag.
    const weekday = ((day.getDay() + 6) % 7) + 1;
    if (!workdays.includes(weekday)) return 0;
    // Im manuellen Modus gilt die je Wochentag festgelegte Zeit.
    const manual =
      values.manualDailyHours === true && values.dailyMinutes && typeof values.dailyMinutes === 'object'
        ? (values.dailyMinutes as Record<string, unknown>)[String(weekday)]
        : undefined;
    const minutes = typeof manual === 'number' ? Math.round(manual) : Math.round(dailyHours * 60);
    // Heiligabend und Silvester: kein, halber oder ganzer Feiertag.
    const dayOff = day.getMonth() !== 11 ? 'none'
      : day.getDate() === 24 ? christmasDayOff(values.christmasEve, values.halfHolidays)
      : day.getDate() === 31 ? christmasDayOff(values.newYearsEve, values.halfHolidays)
      : 'none';
    if (dayOff === 'full') return 0;
    return (dayOff === 'half' ? Math.floor(minutes / 2) : minutes) * 60_000;
  }

  /** Arbeitszeit von heute (nur der Anteil des Tages, bis `now`). */
  today(now: number): TodayStats {
    const d = new Date(now);
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    let since: number | null = null;
    let lastEnd: number | null = null;
    let workedMs = 0;
    // Überschneidungen (doppelter Start auf zwei Geräten) nicht doppelt zählen.
    let covered = from;
    for (const s of this.sessions()) {
      if (s.end === null && since === null) since = s.start;
      if (s.end !== null && s.end >= from && s.end <= now && (lastEnd === null || s.end > lastEnd)) {
        lastEnd = s.end;
      }
      const start = Math.max(s.start, covered);
      const end = Math.min(s.end ?? now, to);
      if (end > start) {
        workedMs += end - start;
        covered = end;
      }
    }
    return { running: since !== null, since, lastEnd, workedMs, targetMs: this.targetMs(d) };
  }

  toJSON(): unknown {
    const records: Record<string, unknown[]> = {};
    for (const [name, e] of this.records) {
      records[name] = !e.pending
        ? [e.content, e.modified]
        : e.stopBase === undefined
          ? [e.content, e.modified, 1]
          : [e.content, e.modified, 1, e.stopBase];
    }
    return { seq: this.seq, clock: this.clock, epoch: this.epoch, records };
  }

  load(j: Record<string, unknown>): void {
    this.clear();
    this.seq = Number(j.seq) || 0;
    this.clock = Number(j.clock) || 0;
    this.epoch = typeof j.epoch === 'number' ? j.epoch : null;
    for (const [name, v] of Object.entries((j.records ?? {}) as Record<string, unknown[]>)) {
      this.records.set(name, {
        content: typeof v[0] === 'string' ? v[0] : null,
        modified: Number(v[1]) || 0,
        pending: v.length > 2,
        ...(typeof v[3] === 'number' ? { stopBase: v[3] } : {}),
      });
    }
  }
}

/**
 * Einstellung für Heiligabend bzw. Silvester. Frühere App-Versionen kannten
 * nur `halfHolidays` für beide Tage (`true` = halb, `false` = ganz frei).
 */
function christmasDayOff(value: unknown, legacy: unknown): 'none' | 'half' | 'full' {
  if (value === 'none' || value === 'half' || value === 'full') return value;
  return legacy === false ? 'full' : 'half';
}
