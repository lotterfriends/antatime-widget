/**
 * Hilfsprogramm für test/projects.test.ts: der Dienst mit seiner
 * HTTP-Schnittstelle und erfundenen Daten, ohne Server. Läuft als eigener
 * Prozess, weil der Dienst Zustand und Zugangsdaten unter XDG_* ablegt – der
 * Test zeigt damit in einen temporären Ordner.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Daemon, type View } from '../src/daemon.ts';

if (!process.env.XDG_STATE_HOME) throw new Error('Nur mit eigenem XDG_STATE_HOME starten.');

/** Ein gerade freier Port. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const now = Date.now();
const daemon = new Daemon(() => now);
// Port 9 (discard): keine Verbindung, der Dienst bleibt offline.
daemon.reload({ url: 'http://127.0.0.1:9', code: '0'.repeat(25), serverKey: null, source: 'config' });
const set = (name: string, value: unknown) => daemon.vault.applyRemote(name, 1, JSON.stringify(value));
set('c:projectBooking', true);
set('c:projectColors', true);
set('p:a', { id: 'a', name: 'Webshop' });
set('p:b', { id: 'b', name: 'Angebot' });
const port = await freePort();
await daemon.listen(port);

let rev = -1;
const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
  if (r.status !== 200) return `HTTP ${r.status}`;
  const v = (await r.json()) as View;
  rev = v.rev;
  return `${v.running ? 'läuft' : 'pausiert'}: ${v.projects.map((p) => p.name + (p.running ? '*' : '')).join(', ')}`;
};

const out: Record<string, unknown> = {};
out.state = await call('GET', '/state');
const rev0 = rev;
await call('GET', '/state');
out.unchanged = rev === rev0;
out.startA = await call('POST', '/project?id=a');
const rev1 = rev;
out.revUp = rev1 > rev0;
out.again = await call('POST', '/project?id=a');
out.revSame = rev === rev1;
out.switchB = await call('POST', '/project?id=b');
out.standard = await call('POST', '/project');
out.pause = await call('POST', '/pause');
out.get = await call('GET', '/project');
out.origin = await call('POST', '/project?id=a', { origin: 'http://example.org' });
// Long-Polling antwortet, sobald sich die Projektliste ändert.
const waiting = call('GET', `/state?rev=${daemon.view().rev}`);
setTimeout(() => daemon.startProject('a'), 50);
out.longPoll = await waiting;
// Die ID auch als Pfad (für SwiftBar); die Uhr steht, also wird umgebucht.
out.path = await call('POST', '/project/b');
out.pathStandard = await call('POST', '/project/');
out.badPath = await call('POST', '/project/%E0%A4%A');
out.otherPath = await call('POST', '/projects');
const swiftbar = async (query: string) => (await fetch(`http://127.0.0.1:${port}/state?format=swiftbar${query}`)).text();
out.swiftbarLight = (await swiftbar('')).includes('sfcolor=#00796B');
out.swiftbarDark = (await swiftbar('&dark=1')).includes('sfcolor=#80CBC4');
console.log(JSON.stringify(out));
daemon.stop();
process.exit(0);
