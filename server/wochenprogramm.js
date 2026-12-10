/*
 * Wochenprogramm-Kodierung für MAX!-Thermostate.
 * Derselbe Baustein wie in der openHAB-Regel heizplan.js (Codec) – hier als Modul für die eigenständige App.
 */
'use strict';
const Codec = (() => {
  const TAGE = ['mo', 'di', 'mi', 'do', 'fr', 'sa', 'so'];
  // Tagesnummer im MAX!-Protokoll: 0 = Samstag … 6 = Freitag
  const MAX_TAG = { sa: 0, so: 1, mo: 2, di: 3, mi: 4, do: 5, fr: 6 };
  const SLOTS_PRO_TAG = 13;
  const SLOTS_PRO_NACHRICHT = 7;
  const MAX_PUNKTE = 6; // 6 Schaltpunkte ergeben höchstens 7 Slots = genau eine Funknachricht

  const zuMin = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm));
    if (!m) throw new Error('Ungültige Uhrzeit: ' + hhmm);
    const v = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    if (v < 0 || v >= 1440 || v % 5 !== 0) throw new Error('Uhrzeit muss zwischen 00:00 und 23:55 im 5-Minuten-Raster liegen: ' + hhmm);
    return v;
  };
  const zuHHMM = (min) => String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');

  const pruefeTemp = (t) => {
    const v = Number(t);
    if (!(v >= 4.5 && v <= 30.5) || Math.round(v * 2) !== v * 2) throw new Error('Temperatur muss 4,5–30,5 °C in 0,5er-Schritten sein: ' + t);
    return v;
  };

  /** Benachbarte Slots mit gleicher Temperatur zusammenfassen. Slot = {temp, bis(Minuten)} */
  const normalisiere = (slots) => {
    const out = [];
    for (const s of slots) {
      if (out.length && out[out.length - 1].temp === s.temp) out[out.length - 1].bis = s.bis;
      else out.push({ temp: s.temp, bis: s.bis });
    }
    return out;
  };

  /**
   * Schaltpunkte [["06:00",21],["22:00",17]] → Slots.
   * Vor dem ersten Schaltpunkt gilt die Temperatur des letzten (über Mitternacht).
   */
  const punkteZuSlots = (punkte) => {
    if (!Array.isArray(punkte) || punkte.length === 0) throw new Error('Jeder Tag braucht mindestens einen Schaltpunkt');
    const p = punkte.map(([z, t]) => ({ min: zuMin(z), temp: pruefeTemp(t) })).sort((a, b) => a.min - b.min);
    for (let i = 1; i < p.length; i++) if (p[i].min === p[i - 1].min) throw new Error('Doppelte Uhrzeit: ' + zuHHMM(p[i].min));
    const slots = [];
    if (p[0].min > 0) slots.push({ temp: p[p.length - 1].temp, bis: p[0].min });
    p.forEach((x, i) => slots.push({ temp: x.temp, bis: i + 1 < p.length ? p[i + 1].min : 1440 }));
    return normalisiere(slots);
  };

  /** Slots → Schaltpunkte (Umkehrung von punkteZuSlots) */
  const slotsZuPunkte = (slots) => {
    const n = normalisiere(slots);
    let start = 0;
    const punkte = n.map((s) => { const p = [zuHHMM(start), s.temp]; start = s.bis; return p; });
    // 00:00-Punkt weglassen, wenn er nur die Temperatur des Vortagesendes fortsetzt
    if (punkte.length > 1 && punkte[0][1] === punkte[punkte.length - 1][1]) punkte.shift();
    return punkte;
  };

  const slotsGleich = (a, b) => {
    const x = normalisiere(a), y = normalisiere(b);
    return x.length === y.length && x.every((s, i) => s.temp === y[i].temp && s.bis === y[i].bis);
  };

  const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');

  /** Slots → Bytes: 16 Bit je Slot = (Temp·2) << 9 | (Ende in 5-min-Schritten) */
  const slotBytes = (slots) => {
    const b = [];
    for (const s of slots) {
      const w = (Math.round(s.temp * 2) << 9) | (s.bis / 5);
      b.push((w >> 8) & 0xff, w & 0xff);
    }
    return b;
  };

  /** Hex-Inhalt des Cube-Befehls „s:“ (ConfigWeekProfile = 0x10) für einen Tag eines Geräts */
  const wochenprofilHex = (rfAddress, roomId, tag, slots) => {
    if (!/^[0-9a-fA-F]{6}$/.test(rfAddress)) throw new Error('Ungültige RF-Adresse: ' + rfAddress);
    if (!(tag in MAX_TAG)) throw new Error('Unbekannter Tag: ' + tag);
    if (slots.length > SLOTS_PRO_NACHRICHT) throw new Error('Zu viele Schaltpunkte an einem Tag');
    return '00' + '00' + '10' + '000000' + rfAddress.toLowerCase() + hex2(roomId) + hex2(MAX_TAG[tag]) +
      slotBytes(slots).map(hex2).join('');
  };

  /** Bytes eines C:-Datensatzes → {typ, roomId, programm:{mo:[slots],…}} oder null */
  const leseC = (bytes) => {
    const u = Array.from(bytes, (x) => x & 0xff);
    const typ = u[4];
    if (typ !== 1 && typ !== 2 && typ !== 3) return null; // nur Heizkörper-, Heizkörper+- und Wandthermostat
    const start = 18 + (bytes.length < 211 ? 4 : 11); // wie im openHAB-MAX!-Binding (CMessage)
    if (u.length < start + 26 * 7) return null;
    const programm = {};
    for (const [tag, nr] of Object.entries(MAX_TAG)) {
      const slots = [];
      for (let i = 0; i < SLOTS_PRO_TAG; i++) {
        const o = start + nr * 26 + i * 2;
        const w = (u[o] << 8) | u[o + 1];
        const s = { temp: (w >> 9) / 2, bis: (w & 0x1ff) * 5 };
        slots.push(s);
        if (s.bis >= 1440) break;
      }
      programm[tag] = slots;
    }
    return { typ, roomId: u[5], rf: u.slice(1, 4).map(hex2).join(''), programm };
  };

  /** Plan prüfen; wirft Fehler mit verständlicher Meldung */
  const pruefePlan = (plan) => {
    if (!plan || typeof plan !== 'object' || !plan.raeume) throw new Error('Plan ohne Räume');
    for (const [rid, raum] of Object.entries(plan.raeume)) {
      for (const tag of TAGE) {
        const punkte = raum.tage && raum.tage[tag];
        try {
          if (punkte.length > MAX_PUNKTE) throw new Error('höchstens ' + MAX_PUNKTE + ' Schaltpunkte pro Tag');
          if (punkteZuSlots(punkte).length > SLOTS_PRO_NACHRICHT) throw new Error('zu viele Wechsel');
        } catch (e) {
          throw new Error((raum.name || 'Raum ' + rid) + ', ' + tag + ': ' + e.message);
        }
      }
    }
    return plan;
  };

  return { TAGE, MAX_TAG, MAX_PUNKTE, punkteZuSlots, slotsZuPunkte, slotsGleich, wochenprofilHex, leseC, pruefePlan, normalisiere, zuHHMM };
})();

module.exports = Codec;
