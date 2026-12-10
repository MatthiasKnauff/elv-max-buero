'use strict';
// Ende-zu-Ende-Test: App gegen nachgebauten Cube
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const fakeCube = require('./fake-cube');
const P = require('../server/protocol');

const CUBE = 62999, APP = 18080;
const warte = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { st } = fakeCube(CUBE);
  const daten = fs.mkdtempSync(path.join(os.tmpdir(), 'heizung-'));
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, CUBE_HOST: '127.0.0.1', CUBE_PORT: String(CUBE), APP_PASSWORT: 'geheim123', PORT: String(APP), DATEN: daten }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ausgabe = ''; app.stdout.on('data', (d) => { ausgabe += d; }); app.stderr.on('data', (d) => { ausgabe += d; });
  const basis = `http://127.0.0.1:${APP}`;
  let cookie = '';
  const api = async (methode, pfad, body) => {
    const r = await fetch(basis + pfad, { method: methode, headers: { 'Content-Type': 'application/json', 'X-Heizung': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.fehler || r.status), { status: r.status }); return j;
  };
  try {
    await warte(1500);
    // Anmeldung
    await assert.rejects(api('GET', '/api/zustand'), (e) => e.status === 401);
    await assert.rejects(api('POST', '/api/anmelden', { benutzer: 'admin', passwort: 'falsch' }), (e) => e.status === 401);
    const r = await fetch(basis + '/api/anmelden', { method: 'POST', body: JSON.stringify({ benutzer: 'admin', passwort: 'geheim123' }) });
    cookie = r.headers.get('set-cookie').split(';')[0];
    // Zustand
    let z = await api('GET', '/api/zustand');
    assert.ok(z.cube.verbunden, 'Cube verbunden');
    assert.deepStrictEqual(z.raeume.map((x) => x.name), ['Wohnzimmer', 'Küche', 'Bad']);
    const wz = z.raeume[0];
    assert.strictEqual(wz.ist, 20.5); assert.strictEqual(wz.soll, 21); assert.strictEqual(wz.modus, 'auto');
    assert.strictEqual(wz.ventile.length, 1); assert.strictEqual(z.raeume[1].ventile.length, 2);
    assert.strictEqual(z.raeume[2].warnung, 'Batterie schwach');
    assert.strictEqual(z.geraete.find((g) => g.rf === '0a0002').konfig.eco, 17);
    // Plan wurde beim ersten Start eingelesen
    let p = await api('GET', '/api/plan');
    assert.deepStrictEqual(p.plan.raeume['1'].tage.mo, [['06:00', 21], ['22:00', 17]]);
    assert.strictEqual(p.status['1'].mo, 'ok');
    // Soll ändern (Automatik → vorübergehend, an den Raum)
    st.befehle.length = 0;
    await api('POST', '/api/raum/1/soll', { temp: 22.5 });
    assert.strictEqual(st.befehle[0], '000440000000' + '0a0001' + '01' + '2d');
    // Manuell, Boost, Automatik
    await api('POST', '/api/raum/2/modus', { modus: 'manuell', temp: 19 });
    assert.strictEqual(st.befehle[1].slice(-2), (0x40 | 38).toString(16));
    await api('POST', '/api/raum/2/modus', { modus: 'boost' });
    await api('POST', '/api/raum/2/modus', { modus: 'auto' });
    assert.strictEqual(st.befehle[3].slice(-2), '00');
    // Urlaub für alle Räume bis 24.12.2030 18:30
    await api('POST', '/api/urlaub', { raeume: [1, 2, 3], temp: 15, bis: '2030-12-24T18:30' });
    assert.strictEqual(st.befehle.length, 7);
    assert.strictEqual(st.befehle[4].slice(20), (0x80 | 30).toString(16) + P.baueDatum('2030-12-24T18:30'));
    await warte(32000); // nächste L-Abfrage
    z = await api('GET', '/api/zustand');
    assert.strictEqual(z.raeume[0].modus, 'urlaub'); assert.strictEqual(z.raeume[0].bis, '2030-12-24T18:30');
    await api('DELETE', '/api/urlaub', { raeume: [1, 2, 3] });
    // Einstellungen Heizkörperthermostat
    await api('PUT', '/api/geraet/0a0002/konfig', { komfort: 21.5, eco: 16, max: 30.5, min: 4.5, offset: -1, fensterTemp: 12, fensterDauer: 15 });
    assert.deepStrictEqual(st.geraete[1].konfig, [21.5, 16, 30.5, 4.5, -1, 12, 15]);
    await assert.rejects(api('PUT', '/api/geraet/0a0001/konfig', { komfort: 21 }), /Heizkörperthermostate/);
    // Heizplan ändern → nur Wohnzimmer-Montag an Wand- und Heizkörperthermostat
    st.befehle.length = 0; st.duty = 10;
    p.plan.raeume['1'].tage.mo = [['05:30', 21.5], ['08:00', 17], ['16:00', 21.5], ['22:30', 17]];
    await api('PUT', '/api/plan', p.plan);
    await warte(1500);
    assert.strictEqual(st.befehle.length, 2);
    assert.ok(st.befehle.every((b) => b.slice(4, 6) === '10'));
    assert.deepStrictEqual(st.geraete[0].programm.mo, p.plan.raeume['1'].tage.mo);
    await assert.rejects(api('PUT', '/api/plan', { raeume: { 1: { name: 'x', tage: { mo: [] } } } }), /Schaltpunkt/);
    // Bestätigung nach Neu-Einlesen (20 s)
    await warte(25000);
    p = await api('GET', '/api/plan');
    assert.strictEqual(p.status['1'].mo, 'ok', 'Montag bestätigt');
    assert.ok(st.verbindungen >= 2);
    // Ganzes Haus: Eco (manuell mit Eco-Temperatur je Raum), dann zurück auf Automatik
    st.befehle.length = 0;
    await api('POST', '/api/haus/modus', { modus: 'eco' });
    assert.strictEqual(st.befehle.length, 3);
    assert.ok(st.befehle.every((b) => b.slice(-2) === (0x40 | 34).toString(16)), 'Eco 17 °C manuell');
    await api('POST', '/api/haus/modus', { modus: 'auto' });
    assert.ok(st.befehle.slice(3).every((b) => b.slice(-2) === '00'));
    // Anlernen: neues Heizkörperthermostat, neuer Raum „Büro“, verbinden, umbenennen, Reihenfolge, entfernen
    st.anlernbar.push({ typ: 1, rf: '0a0010', serial: 'MEQ0000010' });
    await api('POST', '/api/anlernen', { sek: 30 });
    await warte(700);
    z = await api('GET', '/api/zustand');
    assert.deepStrictEqual(z.neue.map((g) => g.rf), ['0a0010'], 'neues Gerät gemeldet');
    await api('DELETE', '/api/anlernen');
    await warte(300);
    z = await api('GET', '/api/zustand');
    assert.strictEqual(z.anlernen, null, 'Anlernen beendet');
    st.befehle.length = 0;
    await api('POST', '/api/geraet/0a0010/zuordnen', { neuerRaum: 'Büro', name: 'HT Büro' });
    assert.strictEqual(st.befehle[0].slice(4, 6), '22', 'SetGroupId zuerst');
    assert.strictEqual(st.geraete.find((g) => g.rf === '0a0010').raum, 4);
    z = await api('GET', '/api/zustand');
    assert.ok(z.raeume.some((r) => r.name === 'Büro'), 'Raum Büro da');
    assert.strictEqual(z.neue.length, 0);
    // ins Bad umziehen: alte Partner lösen (Büro hat keine), neue verbinden (Bad hat 1 Gerät → 2 Befehle)
    st.befehle.length = 0;
    await api('POST', '/api/geraet/0a0010/zuordnen', { raum: 3 });
    assert.deepStrictEqual(st.befehle.map((b) => b.slice(4, 6)), ['22', '20', '20']);
    z = await api('GET', '/api/zustand');
    assert.ok(!z.raeume.some((r) => r.name === 'Büro'), 'leerer Raum fällt weg');
    await api('PUT', '/api/geraet/0a0010/name', { name: 'HT Bad 2' });
    assert.strictEqual(st.geraete.find((g) => g.rf === '0a0010').name, 'HT Bad 2');
    await api('PUT', '/api/raum/3/name', { name: 'Badezimmer' });
    await api('PUT', '/api/reihenfolge', { ids: [3, 1, 2] });
    z = await api('GET', '/api/zustand');
    assert.deepStrictEqual(z.raeume.map((r) => r.name), ['Badezimmer', 'Wohnzimmer', 'Küche']);
    await api('DELETE', '/api/geraet/0a0010');
    assert.ok(!st.geraete.some((g) => g.rf === '0a0010'));
    assert.ok(st.zeilen.some((x) => x.startsWith('t:01,1,')));
    // Verlauf
    const v = await api('GET', '/api/verlauf?stunden=24');
    assert.ok(v.punkte.length >= 1 && v.punkte[0].r['1'].length === 3);
    // CSRF-Schutz
    const roh = await fetch(basis + '/api/raum/1/soll', { method: 'POST', headers: { Cookie: cookie }, body: '{"temp":20}' });
    assert.strictEqual(roh.status, 403);
    console.log('Ende-zu-Ende-Test bestanden');
  } catch (e) {
    console.error('FEHLER:', e); console.error(ausgabe); process.exitCode = 1;
  } finally { app.kill(); process.exit(); }
})();
