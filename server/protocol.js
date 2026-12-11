'use strict';
/*
 * MAX! Cube LAN-Protokoll: Nachrichten lesen und Befehle bauen.
 * Formate nach dem openHAB-MAX!-Binding (HMessage, MMessage, CMessage, LMessage, SCommand, SConfigCommand).
 * Reine Funktionen ohne Netzwerk – testbar.
 */
const W = require('./wochenprogramm');

const TYP = { 0: 'cube', 1: 'heizkoerper', 2: 'heizkoerper_plus', 3: 'wand', 4: 'fensterkontakt', 5: 'eco_taster' };
const MODI = ['auto', 'manuell', 'urlaub', 'boost'];

const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');
const rfHex = (u, o) => hex2(u[o]) + hex2(u[o + 1]) + hex2(u[o + 2]);

/** H:serial,rf,firmware,?,connId,duty,free,date,time,timeState,ntp */
function leseH(payload) {
  const t = payload.split(',');
  return { serial: t[0], rf: (t[1] || '').toLowerCase(), firmware: t[2] ? t[2].slice(0, 2) + '.' + t[2].slice(2, 4) : '', duty: parseInt(t[5], 16), frei: parseInt(t[6], 16) };
}

/** M-Daten (alle Teile zusammengefügt, Base64) → Räume und Geräte */
function leseM(base64) {
  const u = Buffer.from(base64, 'base64');
  let o = 2;
  const raeume = []; const geraete = [];
  const anzahlRaeume = u[o++];
  for (let i = 0; i < anzahlRaeume; i++) {
    const id = u[o++]; const len = u[o++];
    const name = u.slice(o, o + len).toString('utf8'); o += len;
    const rf = rfHex(u, o); o += 3;
    raeume.push({ id, name, rf });
  }
  const anzahlGeraete = u[o++];
  for (let i = 0; i < anzahlGeraete; i++) {
    const typ = TYP[u[o++]] || 'unbekannt';
    const rf = rfHex(u, o); o += 3;
    const serial = u.slice(o, o + 10).toString('latin1'); o += 10;
    const len = u[o++];
    const name = u.slice(o, o + len).toString('utf8'); o += len;
    const raum = u[o++];
    geraete.push({ typ, rf, serial, name, raum });
  }
  return { raeume, geraete };
}

/** C:rf,base64 → Gerätekonfiguration inkl. Wochenprogramm */
function leseC(rf, base64) {
  const b = Buffer.from(base64, 'base64');
  const u = Array.from(b);
  const typ = TYP[u[4]] || 'unbekannt';
  const res = { rf: rf.toLowerCase(), typ, raum: u[5], serial: b.slice(8, 18).toString('latin1') };
  if (u[4] >= 1 && u[4] <= 3) {
    const p = 18;
    res.konfig = { komfort: u[p] / 2, eco: u[p + 1] / 2, max: u[p + 2] / 2, min: u[p + 3] / 2 };
    if (b.length >= 211) {
      Object.assign(res.konfig, {
        offset: u[p + 4] / 2 - 3.5, fensterTemp: u[p + 5] / 2, fensterDauer: u[p + 6] * 5,
        boostDauer: u[p + 7] >> 5, boostVentil: (u[p + 7] & 0x1f) * 5,
      });
    }
    const w = W.leseC(b);
    if (w) res.programm = w.programm;
  }
  return res;
}

/** Datum/Zeit aus 2+1 Bytes (Urlaubsende) */
function leseDatum(b8, b9, b10) {
  const monat = ((b8 & 0xe0) >> 4) | ((b9 & 0x80) >> 7);
  const tag = b8 & 0x1f; const jahr = 2000 + (b9 & 0x3f);
  if (!monat || !tag) return null;
  const min = b10 * 30;
  return `${jahr}-${String(monat).padStart(2, '0')}-${String(tag).padStart(2, '0')}T${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}
function baueDatum(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) throw new Error('Ungültiges Datum: ' + iso);
  const [jahr, monat, tag, std, min] = m.slice(1).map(Number);
  if (jahr < 2000 || jahr > 2063) throw new Error('Jahr außerhalb des Bereichs');
  return hex2(((monat & 0x0e) << 4) | tag) + hex2(((monat & 1) << 7) | (jahr - 2000)) + hex2(std * 2 + (min >= 30 ? 1 : 0));
}

/** L-Daten (Base64) → Live-Zustand je Gerät */
function leseL(base64, typen) {
  const u = Buffer.from(base64, 'base64');
  const res = {};
  let o = 0;
  while (o < u.length) {
    const len = u[o++]; const t = u.slice(o, o + len); o += len;
    if (t.length < 6) continue;
    const rf = rfHex(t, 0); const f1 = t[4]; const f2 = t[5];
    const g = { rf, gueltig: !!(f1 & 0x10), fehler: !!(f1 & 0x08), batterieSchwach: !!(f2 & 0x80), funkFehler: !!(f2 & 0x40), gesperrt: !!(f2 & 0x20), modusBits: f2 & 0x03 };
    const typ = typen[rf];
    if ((typ === 'heizkoerper' || typ === 'heizkoerper_plus' || typ === 'wand') && t.length >= 11) {
      g.modus = MODI[f2 & 0x03];
      g.ventil = t[6];
      g.soll = (t[7] & 0x7f) / 2;
      if (g.modus === 'urlaub') g.bis = leseDatum(t[8], t[9], t[10]);
      if (typ === 'wand' && t.length >= 12) g.ist = ((t[11] & 0xff) + (t[7] & 0x80) * 2) / 10;
      else if (g.modus !== 'urlaub' && g.modus !== 'boost') { const v = (t[8] << 8 | t[9]) / 10; if (v > 0) g.ist = v; }
    }
    if (typ === 'eco_taster' || typ === 'fensterkontakt') g.offen = (f2 & 0x03) === 2;
    res[rf] = g;
  }
  return res;
}

// ---------------- Befehle („s:“) ----------------
const sBefehl = (hex) => 's:' + b64(hex) + '\r\n';
const pruefeRf = (rf) => { if (!/^[0-9a-f]{6}$/i.test(rf)) throw new Error('Ungültige RF-Adresse'); return rf.toLowerCase(); };
const tempByte = (t) => { const v = Math.round(Number(t) * 2); if (!(v >= 0 && v <= 61)) throw new Error('Temperatur außerhalb 0–30,5 °C'); return v; };

/**
 * Solltemperatur/Modus für einen Raum (raum > 0: an alle Geräte des Raums) oder ein Gerät (raum = 0).
 * modus: auto (temp 0 = zurück zum Wochenprogramm, sonst vorübergehend bis zum nächsten Schaltpunkt),
 *        manuell, boost, urlaub (mit bis = ISO-Datum).
 */
function setzeTemperatur(rf, raum, modus, temp, bis) {
  const m = MODI.indexOf(modus);
  if (m < 0) throw new Error('Unbekannter Modus: ' + modus);
  let hex = (raum ? '000440000000' : '000040000000') + pruefeRf(rf) + hex2(raum) + hex2((m << 6) | tempByte(temp));
  if (modus === 'urlaub') hex += baueDatum(bis);
  return sBefehl(hex);
}

/** Komfort/Eco/Min/Max/Offset/Fenster-auf eines Heizkörperthermostats */
function setzeKonfig(rf, raum, k) {
  const off = Math.round((Number(k.offset) + 3.5) * 2);
  if (!(off >= 0 && off <= 14)) throw new Error('Offset muss zwischen −3,5 und +3,5 °C liegen');
  const dauer = Math.round(Number(k.fensterDauer) / 5);
  if (!(dauer >= 0 && dauer <= 60)) throw new Error('Fenster-auf-Dauer 0–300 Minuten');
  return sBefehl('000011000000' + pruefeRf(rf) + hex2(raum) + [k.komfort, k.eco, k.max, k.min].map((t) => hex2(tempByte(t))).join('') +
    hex2(off) + hex2(tempByte(k.fensterTemp)) + hex2(dauer));
}

/** Wochenprogramm eines Tages */
function setzeTag(rf, raum, tag, punkte) {
  return sBefehl(W.wochenprofilHex(pruefeRf(rf), raum, tag, W.punkteZuSlots(punkte)));
}

// ---------------- Anlernen und Ordnen ----------------
const TYPNR = Object.fromEntries(Object.entries(TYP).map(([k, v]) => [v, Number(k)]));

/** Anlernmodus des Cube für sek Sekunden („n:003c“); der Cube meldet jedes neue Gerät mit „N:<base64>“, am Ende „N:“ */
function anlernen(sek = 60) {
  const s = Math.round(Number(sek));
  if (!(s >= 10 && s <= 300)) throw new Error('Anlernen: 10–300 Sekunden');
  return 'n:' + s.toString(16).padStart(4, '0') + '\r\n';
}
const anlernenStopp = () => 'x:\r\n';

/** „N:“ → neues Gerät {typ, rf, serial} oder null (Anlernen beendet) */
function leseN(payload) {
  if (!payload) return null;
  const b = Buffer.from(payload, 'base64');
  if (b.length < 14) return null;
  return { typ: TYP[b[0]] || 'unbekannt', rf: rfHex(b, 1), serial: b.slice(4, 14).toString('latin1') };
}

/** Gerät einem Raum (Gruppe) zuordnen – Befehl SetGroupId (0x22) */
function gruppeSetzen(rf, raum) {
  if (!(raum >= 1 && raum <= 254)) throw new Error('Ungültiger Raum');
  return sBefehl('000022000000' + pruefeRf(rf) + '00' + hex2(raum));
}

/** Partner im selben Raum verbinden (0x20) bzw. lösen (0x21): Wandthermostat ↔ Heizkörper ↔ Fensterkontakt */
function partner(rf, raum, partnerRf, partnerTyp, weg = false) {
  const t = TYPNR[partnerTyp];
  if (t === undefined) throw new Error('Unbekannter Gerätetyp ' + partnerTyp);
  return sBefehl('0000' + (weg ? '21' : '20') + '000000' + pruefeRf(rf) + '00' + pruefeRf(partnerRf) + hex2(t));   // Gruppe 00 wie FHEM
}

/** Gerät aus dem Cube entfernen (setzt es auf Werkseinstellung) – Antwort „A:“ */
const geraetLoeschen = (rf) => 't:01,1,' + b64(pruefeRf(rf)) + '\r\n';

/** Räume und Geräte (Namen, Zuordnung) in den Cube schreiben – Zeilen „m:NN,<base64>“, je Zeile Antwort „A:“.
 *  Aufbau wie die M-Daten: 0x56 0x02, Räume (id, Name, RF des führenden Geräts), Geräte (Typ, RF, Seriennr., Name, Raum), 0x01 */
function baueM(raeume, geraete) {
  if (raeume.length > 20) throw new Error('Höchstens 20 Räume');
  if (geraete.length > 140) throw new Error('Höchstens 140 Geräte');
  const name = (n) => { const b = Buffer.from(String(n).slice(0, 32), 'utf8'); return Buffer.concat([Buffer.from([b.length]), b]); };
  const t = [Buffer.from([0x56, 0x02, raeume.length])];
  for (const r of [...raeume].sort((a, b) => a.id - b.id)) t.push(Buffer.from([r.id]), name(r.name), Buffer.from(pruefeRf(r.rf), 'hex'));
  t.push(Buffer.from([geraete.length]));
  for (const g of geraete) {
    const typ = TYPNR[g.typ];
    if (typ === undefined) throw new Error('Unbekannter Gerätetyp ' + g.typ);
    const serial = Buffer.alloc(10, 0x20); serial.write(String(g.serial || '').slice(0, 10), 'latin1');
    t.push(Buffer.from([typ]), Buffer.from(pruefeRf(g.rf), 'hex'), serial, name(g.name), Buffer.from([g.raum || 0]));
  }
  t.push(Buffer.from([1]));
  const s = Buffer.concat(t).toString('base64');
  const zeilen = [];
  for (let i = 0; i * 1900 < s.length; i++) zeilen.push('m:' + String(i).padStart(2, '0') + ',' + s.slice(i * 1900, (i + 1) * 1900) + '\r\n');
  return zeilen;
}

/** Antwort „S:duty,verworfen,frei“ */
function leseS(payload) {
  const t = payload.split(',');
  return { duty: parseInt(t[0], 16), verworfen: t[1] === '1', frei: parseInt(t[2], 16) };
}

module.exports = { TYP, TYPNR, MODI, leseH, leseM, leseC, leseL, leseS, leseN, leseDatum, baueDatum, setzeTemperatur, setzeKonfig, setzeTag,
  anlernen, anlernenStopp, gruppeSetzen, partner, geraetLoeschen, baueM, W };
