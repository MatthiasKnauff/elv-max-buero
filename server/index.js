'use strict';
/*
 * MAX! Heizung – eigenständige Web-App für den MAX! Cube.
 * Ohne Fremdpakete: nur Node.js-Bordmittel.
 *
 * Umgebungsvariablen:
 *   CUBE_HOST      IP-Adresse des MAX! Cube; leer oder „auto“ = im Netz suchen
 *                  (dafür braucht der Container network_mode: host)
 *   CUBE_PORT      Standard 62910
 *   APP_PASSWORT   Passwort für die Anmeldung (Pflicht, mind. 8 Zeichen)
 *   APP_BENUTZER   Standard „admin“
 *   PORT           Standard 8080
 *   DATEN          Datenordner, Standard /daten
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Cube = require('./cube');
const Heizung = require('./heizung');
const { sucheCubes } = require('./suche');

const cfg = {
  host: process.env.CUBE_HOST, port: Number(process.env.CUBE_PORT || 62910),
  benutzer: process.env.APP_BENUTZER || 'admin', passwort: process.env.APP_PASSWORT || '',
  httpPort: Number(process.env.PORT || 8080), daten: process.env.DATEN || '/daten',
};
const log = (m) => console.log(new Date().toLocaleString('sv-SE') + ' ' + m);   // Ortszeit (TZ im Container setzen)
if (cfg.passwort.length < 8) { console.error('APP_PASSWORT fehlt oder ist kürzer als 8 Zeichen.'); process.exit(1); }
fs.mkdirSync(cfg.daten, { recursive: true });

const automatisch = !cfg.host || cfg.host === 'auto';
const cubeDatei = path.join(cfg.daten, 'cube.json');
let gemerkt = null; try { gemerkt = JSON.parse(fs.readFileSync(cubeDatei, 'utf8')); } catch (e) { /* noch nie gefunden */ }
const cube = new Cube({ host: automatisch ? (gemerkt && gemerkt.ip) : cfg.host, port: cfg.port, log });
const heizung = new Heizung(cube, cfg.daten, log);
let suchStatus = automatisch ? 'Suche läuft …' : 'fest eingestellt';

/** Cube per Broadcast suchen; bei Erfolg Adresse merken und (neu) verbinden */
let sucheAktiv = false, sucheTimer = null;
async function suchen() {
  if (sucheAktiv) return;
  sucheAktiv = true; clearTimeout(sucheTimer);
  try { await suchenEinmal(); } finally { sucheAktiv = false; }
}
async function suchenEinmal() {
  suchStatus = 'Suche läuft …';
  const gefunden = await sucheCubes({ dauerMs: 5000 });
  if (!gefunden.length) {
    suchStatus = 'Kein Cube im Netz gefunden';
    log('Kein MAX! Cube gefunden – neuer Versuch in 60 s' + (cube.host ? ' (bis dahin ' + cube.host + ')' : ''));
    sucheTimer = setTimeout(suchen, 60000);
    return;
  }
  const c = gefunden[0];
  suchStatus = 'automatisch gefunden';
  log(`MAX! Cube gefunden: ${c.ip} (Seriennummer ${c.serial})` + (gefunden.length > 1 ? ` – ${gefunden.length} Cubes im Netz, nehme den ersten` : ''));
  fs.writeFileSync(cubeDatei, JSON.stringify({ ip: c.ip, serial: c.serial, rf: c.rf, gefunden: new Date().toISOString() }));
  if (cube.host !== c.ip) { cube.host = c.ip; cube.neuEinlesen(); }
  if (!cube._poll) cube.start();
}
if (automatisch) {
  if (cube.host) cube.start();            // zuletzt bekannte Adresse sofort probieren
  suchen();
  cube.on('unerreichbar', () => { log('Cube unter ' + cube.host + ' nicht erreichbar – suche neu'); suchen(); });
} else cube.start();

// ------------------------------------------------------------------ Anmeldung
const SITZUNG_TAGE = 90;
const sitzungsDatei = path.join(cfg.daten, 'sitzungen.json');
let sitzungen = {};
try { sitzungen = JSON.parse(fs.readFileSync(sitzungsDatei, 'utf8')); } catch (e) { /* noch keine */ }
const sitzungenSpeichern = () => fs.writeFile(sitzungsDatei, JSON.stringify(sitzungen), () => {});
const gleich = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(); const y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const fehlversuche = {};   // IP → {n, bis}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function angemeldet(req) {
  const id = cookies(req).sitzung;
  const s = id && sitzungen[id];
  if (!s || s.bis < Date.now()) return false;
  if (s.bis - Date.now() < (SITZUNG_TAGE - 1) * 86400e3) { s.bis = Date.now() + SITZUNG_TAGE * 86400e3; sitzungenSpeichern(); }
  return true;
}
const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const sicher = (req) => req.headers['x-forwarded-proto'] === 'https';

// ------------------------------------------------------------------ HTTP-Helfer
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function koerper(req) {
  return new Promise((ja, nein) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) { nein(new Error('Zu groß')); req.destroy(); } });
    req.on('end', () => { try { ja(d ? JSON.parse(d) : {}); } catch (e) { nein(new Error('Ungültiges JSON')); } });
  });
}
const TYPEN = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const OEFFENTLICH = path.join(__dirname, '..', 'public');
function datei(res, name) {
  const p = path.normalize(path.join(OEFFENTLICH, name));
  if (!p.startsWith(OEFFENTLICH)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Nicht gefunden'); }
    res.writeHead(200, { 'Content-Type': TYPEN[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(d);
  });
}

// ------------------------------------------------------------------ Routen
const routen = [
  ['GET', /^\/api\/zustand$/, () => { const z = heizung.zustandAnsicht(); z.cube.adresse = cube.host || null; z.cube.suche = suchStatus; return z; }],
  ['POST', /^\/api\/cube\/suchen$/, async () => { if (!automatisch) throw new Error('Die Cube-Adresse ist fest eingestellt (CUBE_HOST)'); await suchen(); return { adresse: cube.host, status: suchStatus }; }],
  ['POST', /^\/api\/raum\/(\d+)\/soll$/, async (m, b) => { await heizung.setzeSoll(Number(m[1]), b.temp); }],
  ['POST', /^\/api\/raum\/(\d+)\/modus$/, async (m, b) => { await heizung.setzeModus(Number(m[1]), b.modus, b.temp); }],
  ['POST', /^\/api\/haus\/modus$/, async (m, b) => { await heizung.hausModus(b.modus); }],
  ['POST', /^\/api\/urlaub$/, async (m, b) => { await heizung.urlaub(b.raeume, b.temp, b.bis); }],
  ['DELETE', /^\/api\/urlaub$/, async (m, b) => { await heizung.urlaubBeenden(b.raeume); }],
  ['GET', /^\/api\/plan$/, () => ({ plan: heizung.plan, meldung: heizung.planMeldung, status: (heizung._planStatusBerechnen(), heizung.planStatus) })],
  ['PUT', /^\/api\/plan$/, (m, b) => { heizung.planSpeichern(b); return { ok: true }; }],
  ['POST', /^\/api\/plan\/einlesen$/, () => heizung.einlesen()],
  ['POST', /^\/api\/plan\/senden$/, () => { heizung.zustand.versuche = {}; heizung.planAbgleich(); return { ok: true }; }],
  ['PUT', /^\/api\/geraet\/([0-9a-f]{6})\/konfig$/, async (m, b) => { await heizung.konfigSetzen(m[1], b); }],
  ['POST', /^\/api\/anlernen$/, (m, b) => { heizung.anlernen(b.sek); }],
  ['DELETE', /^\/api\/anlernen$/, async () => { await heizung.anlernenStopp(); }],
  ['POST', /^\/api\/geraet\/([0-9a-f]{6})\/zuordnen$/, async (m, b) => { await heizung.zuordnen(m[1], b); }],
  ['PUT', /^\/api\/geraet\/([0-9a-f]{6})\/name$/, async (m, b) => { await heizung.geraetUmbenennen(m[1], b.name); }],
  ['DELETE', /^\/api\/geraet\/([0-9a-f]{6})$/, async (m) => { await heizung.geraetEntfernen(m[1]); }],
  ['PUT', /^\/api\/raum\/(\d+)\/name$/, async (m, b) => { await heizung.raumUmbenennen(Number(m[1]), b.name); }],
  ['PUT', /^\/api\/reihenfolge$/, (m, b) => { heizung.reihenfolgeSetzen(b.ids || []); }],
  ['GET', /^\/api\/verlauf$/, (m, b, url) => heizung.verlauf(Math.min(24 * 31, Math.max(1, Number(url.searchParams.get('stunden')) || 24)))],
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    if (url.pathname === '/api/anmelden' && req.method === 'POST') {
      const ip = clientIp(req); const f = fehlversuche[ip];
      if (f && f.n >= 5 && f.bis > Date.now()) return json(res, 429, { fehler: 'Zu viele Fehlversuche – bitte 15 Minuten warten.' });
      const b = await koerper(req);
      if (!gleich(b.benutzer, cfg.benutzer) || !gleich(b.passwort, cfg.passwort)) {
        fehlversuche[ip] = { n: (f && f.bis > Date.now() ? f.n : 0) + 1, bis: Date.now() + 15 * 60e3 };
        log('Fehlgeschlagene Anmeldung von ' + ip);
        return json(res, 401, { fehler: 'Benutzername oder Passwort falsch' });
      }
      delete fehlversuche[ip];
      const id = crypto.randomBytes(32).toString('hex');
      sitzungen[id] = { bis: Date.now() + SITZUNG_TAGE * 86400e3 };
      for (const [k, s] of Object.entries(sitzungen)) if (s.bis < Date.now()) delete sitzungen[k];
      sitzungenSpeichern();
      res.setHeader('Set-Cookie', `sitzung=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SITZUNG_TAGE * 86400}${sicher(req) ? '; Secure' : ''}`);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/abmelden' && req.method === 'POST') {
      delete sitzungen[cookies(req).sitzung]; sitzungenSpeichern();
      res.setHeader('Set-Cookie', 'sitzung=; Path=/; Max-Age=0');
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/')) {
      if (!angemeldet(req)) return json(res, 401, { fehler: 'Bitte anmelden' });
      // Schutz gegen fremde Seiten, die im Namen des Browsers Befehle schicken
      if (req.method !== 'GET' && req.headers['x-heizung'] !== '1') return json(res, 403, { fehler: 'Ungültige Anfrage' });
      for (const [methode, muster, f] of routen) {
        const m = req.method === methode && muster.exec(url.pathname);
        if (!m) continue;
        const b = req.method === 'GET' ? {} : await koerper(req);
        const erg = await f(m, b, url);
        return json(res, 200, erg === undefined ? { ok: true } : erg);
      }
      return json(res, 404, { fehler: 'Unbekannte Funktion' });
    }
    if (url.pathname === '/gesund') return json(res, 200, { ok: true, cube: cube.verbunden });
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    return datei(res, name);
  } catch (e) {
    log('Fehler ' + req.method + ' ' + url.pathname + ': ' + e.message);
    return json(res, 400, { fehler: e.message });
  }
});
server.listen(cfg.httpPort, () => log(`MAX! Heizung läuft auf Port ${cfg.httpPort}, Cube ${automatisch ? 'wird automatisch gesucht' : cfg.host + ':' + cfg.port}`));

const ende = () => { cube.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); };
process.on('SIGTERM', ende); process.on('SIGINT', ende);
