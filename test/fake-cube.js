'use strict';
// Nachgebauter MAX! Cube für Tests: spricht das LAN-Protokoll und merkt sich gesendete Befehle.
const net = require('net');
const W = require('../server/wochenprogramm');

function fakeCube(port) {
  const tagW = [['06:00', 21], ['22:00', 17]];
  const woche = () => Object.fromEntries(W.TAGE.map((t) => [t, JSON.parse(JSON.stringify(tagW))]));
  const raeume = [[1, 'Wohnzimmer'], [2, 'Küche'], [3, 'Bad']];
  const geraete = [
    { typ: 3, rf: '0a0001', raum: 1, name: 'WT Wohnzimmer' }, { typ: 1, rf: '0a0002', raum: 1, name: 'HT Wohnzimmer' },
    { typ: 3, rf: '0a0003', raum: 2, name: 'WT Küche' }, { typ: 1, rf: '0a0004', raum: 2, name: 'HT Küche 1' }, { typ: 1, rf: '0a0005', raum: 2, name: 'HT Küche 2' },
    { typ: 2, rf: '0a0006', raum: 3, name: 'HT Bad' }, { typ: 5, rf: '0a0007', raum: 0, name: 'Eco-Taster' },
  ];
  for (const g of geraete) Object.assign(g, { programm: woche(), soll: 21, modus: 0, ventil: 30, ist: 20.5, konfig: [21, 17, 30.5, 4.5, 0, 12, 15] });
  const st = { duty: 10, befehle: [], geraete, raeume, verbindungen: 0, zeilen: [], anlernbar: [] };

  const rfB = (rf) => Buffer.from(rf, 'hex');
  function mDaten() {
    const t = [Buffer.from([0x56, 0x02, raeume.length])];
    for (const [id, name, rf] of raeume) { const n = Buffer.from(name, 'utf8'); t.push(Buffer.from([id, n.length]), n, rfB(rf || geraete.find((g) => g.raum === id).rf)); }
    t.push(Buffer.from([geraete.length]));
    for (const g of geraete) { const n = Buffer.from(g.name, 'utf8'); t.push(Buffer.from([g.typ]), rfB(g.rf), Buffer.from('MEQ' + g.rf.slice(0, 7).padEnd(7, '0')), Buffer.from([n.length]), n, Buffer.from([g.raum])); }
    t.push(Buffer.from([1]));
    return Buffer.concat(t).toString('base64');
  }
  function cDaten(g) {
    const wand = g.typ === 3; const len = g.typ === 5 ? 18 : wand ? 207 : 211;
    const u = Buffer.alloc(len); u[0] = len - 1; rfB(g.rf).copy(u, 1); u[4] = g.typ; u[5] = g.raum; u.write('MEQ' + g.rf.slice(0, 7).padEnd(7, '0'), 8, 'latin1');
    if (g.typ >= 1 && g.typ <= 3) {
      const k = g.konfig; u[18] = k[0] * 2; u[19] = k[1] * 2; u[20] = k[2] * 2; u[21] = k[3] * 2;
      if (!wand) { u[22] = (k[4] + 3.5) * 2; u[23] = k[5] * 2; u[24] = k[6] / 5; }
      const start = 18 + (wand ? 4 : 11);
      for (const [tag, nr] of Object.entries(W.MAX_TAG)) {
        const s = W.punkteZuSlots(g.programm[tag]); while (s.length < 13) s.push({ temp: 17, bis: 1440 });
        s.forEach((x, i) => u.writeUInt16BE((x.temp * 2 << 9) | (x.bis / 5), start + nr * 26 + 2 * i));
      }
    }
    return u.toString('base64');
  }
  function lDaten() {
    const t = [];
    for (const g of geraete) {
      if (g.typ === 5) { t.push(Buffer.from([6, ...rfB(g.rf), 0, 0x12, 0x10])); continue; }
      const wand = g.typ === 3;
      const b = Buffer.alloc(wand ? 13 : 12); b[0] = wand ? 12 : 11; rfB(g.rf).copy(b, 1);
      b[5] = 0x12; b[6] = 0x10 | g.modus | (g.rf === '0a0006' ? 0x80 : 0); b[7] = g.ventil;
      const ist = Math.round(g.ist * 10);
      b[8] = (g.soll * 2) | (wand && ist > 255 ? 0x80 : 0);
      if (g.modus === 2) { b[9] = g.bisB[0]; b[10] = g.bisB[1]; b[11] = g.bisB[2]; }
      else if (wand) { b[12] = ist & 0xff; } else { b[9] = ist >> 8; b[10] = ist & 0xff; }
      t.push(b);
    }
    return Buffer.concat(t).toString('base64');
  }
  function befehl(hex) {
    st.befehle.push(hex);
    const cmd = hex.slice(4, 6); const rf = hex.slice(12, 18); const raum = parseInt(hex.slice(18, 20), 16);
    const ziel = raum && hex.slice(2, 4) === '04' ? geraete.filter((g) => g.raum === raum) : geraete.filter((g) => g.rf === rf);
    if (cmd === '40') {
      const b = parseInt(hex.slice(20, 22), 16);
      for (const g of ziel) { g.modus = b >> 6; if (b & 0x3f) g.soll = (b & 0x3f) / 2; if (g.modus === 2) g.bisB = Buffer.from(hex.slice(22, 28), 'hex'); }
    } else if (cmd === '10') {
      const tagNr = parseInt(hex.slice(20, 22), 16); const tag = Object.keys(W.MAX_TAG).find((k) => W.MAX_TAG[k] === tagNr);
      const slots = []; for (let i = 22; i < hex.length; i += 4) { const w = parseInt(hex.slice(i, i + 4), 16); slots.push({ temp: (w >> 9) / 2, bis: (w & 0x1ff) * 5 }); }
      for (const g of ziel) g.programm[tag] = W.slotsZuPunkte(slots);
    } else if (cmd === '22') {
      const raum = parseInt(hex.slice(20, 22), 16);
      for (const g of geraete.filter((x) => x.rf === rf)) g.raum = raum;
    } else if (cmd === '11') {
      const v = Buffer.from(hex.slice(20), 'hex');
      for (const g of ziel) g.konfig = [v[0] / 2, v[1] / 2, v[2] / 2, v[3] / 2, v[4] / 2 - 3.5, v[5] / 2, v[6] * 5];
    }
    st.duty += 3;
  }
  const server = net.createServer((s) => {
    st.verbindungen++;
    const w = (z) => s.write(z + '\r\n');
    w(`H:KEQ0000001,0a0000,0113,00000000,477719c0,${st.duty.toString(16).padStart(2, '0')},32,1a0b10,0c1e,03,0000`);
    const m = mDaten(); const teile = [m.slice(0, 40), m.slice(40)];
    teile.forEach((tl, i) => w(`M:${String(i).padStart(2, '0')},${String(teile.length).padStart(2, '0')},${tl}`));
    for (const g of geraete) w(`C:${g.rf},${cDaten(g)}`);
    w('L:' + lDaten());
    let puf = '';
    s.on('data', (d) => {
      puf += d.toString('latin1'); let i;
      while ((i = puf.indexOf('\n')) >= 0) {
        const z = puf.slice(0, i).trim(); puf = puf.slice(i + 1);
        st.zeilen.push(z);
        if (z === 'l:') w('L:' + lDaten());
        else if (z.startsWith('n:')) {   // Anlernen: nach 300 ms ein Gerät aus st.anlernbar melden, dann Ende
          setTimeout(() => {
            for (const g of st.anlernbar.splice(0)) w('N:' + Buffer.concat([Buffer.from([g.typ]), rfB(g.rf), Buffer.from(g.serial, 'latin1'), Buffer.from([0, 0, 0])]).toString('base64'));
          }, 300);
        } else if (z === 'x:') w('N:');
        else if (z.startsWith('m:')) {     // Metadaten: Räume und Namen/Zuordnung der Geräte übernehmen
          const u = Buffer.from(z.split(',')[1], 'base64'); let o = 2;
          const nr = u[o++]; raeume.length = 0;
          for (let i = 0; i < nr; i++) { const id = u[o++]; const l = u[o++]; const name = u.slice(o, o + l).toString('utf8'); o += l; const rf = u.slice(o, o + 3).toString('hex'); o += 3; raeume.push([id, name, rf]); }
          const ng = u[o++]; const neu = [];
          for (let i = 0; i < ng; i++) {
            const typ = u[o++]; const rf = u.slice(o, o + 3).toString('hex'); o += 3; o += 10; const l = u[o++]; const name = u.slice(o, o + l).toString('utf8'); o += l; const raum = u[o++];
            const alt = geraete.find((x) => x.rf === rf) || { programm: Object.fromEntries(W.TAGE.map((t) => [t, [['06:00', 21], ['22:00', 17]]])), soll: 21, modus: 0, ventil: 0, ist: 20, konfig: [21, 17, 30.5, 4.5, 0, 12, 15] };
            neu.push(Object.assign(alt, { typ, rf, name, raum }));
          }
          geraete.length = 0; geraete.push(...neu);
          w('A:');
        } else if (z.startsWith('t:')) {
          const rf = Buffer.from(z.split(',')[2], 'base64').toString('hex');
          const i = geraete.findIndex((x) => x.rf === rf); if (i >= 0) geraete.splice(i, 1);
          w('A:');
        }
        else if (z.startsWith('s:')) { befehl(Buffer.from(z.slice(2), 'base64').toString('hex')); w(`S:${st.duty.toString(16).padStart(2, '0')},${st.duty > 100 ? 1 : 0},31`); }
      }
    });
    s.on('error', () => {});
  });
  server.listen(port);
  return { server, st };
}
module.exports = fakeCube;
if (require.main === module) { fakeCube(Number(process.argv[2] || 62910)); console.log('Fake-Cube läuft'); }
