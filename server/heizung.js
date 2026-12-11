'use strict';
/*
 * Fachlogik: Räume aus Cube-Daten zusammensetzen, Befehle ausführen,
 * Heizplan in die Thermostate übertragen (unter Beachtung des Funk-Limits) und Verlauf aufzeichnen.
 */
const fs = require('fs');
const path = require('path');
const P = require('./protocol');
const W = P.W;

const THERMOSTAT = ['heizkoerper', 'heizkoerper_plus', 'wand'];
const DUTY_GRENZE = 60;      // ab hier keine Heizplan-Übertragung (Reserve für Bedienung)
const MAX_VERSUCHE = 2;

class Heizung {
  constructor(cube, datenDir, log = console.log) {
    Object.assign(this, { cube, datenDir, log });
    fs.mkdirSync(path.join(datenDir, 'verlauf'), { recursive: true });
    this.plan = this._lies('plan.json');
    this.zustand = this._lies('plan-zustand.json') || { versuche: {} };
    this.planStatus = {};       // raumId → tag → ok | offen | fehler
    this.planMeldung = '';
    this._uebertragung = false;
    this.neue = this._lies('neue-geraete.json') || [];        // angelernt, noch keinem Raum zugeordnet
    this.reihenfolge = this._lies('reihenfolge.json') || [];   // Raum-IDs in der Reihenfolge der Anzeige
    cube.on('neu', (g) => {
      if (this.cube.geraete.some((x) => x.rf === g.rf) || this.neue.some((x) => x.rf === g.rf)) return;
      this.neue.push({ ...g, zeit: Date.now() }); this._schreib('neue-geraete.json', this.neue); this.cube.emit('zustand');
    });
    cube.on('verbunden', () => {
      if (!this.plan) { try { this.einlesen(); } catch (e) { this.planMeldung = e.message; } }
      this.planAbgleich();
    });
    setInterval(() => this.planAbgleich(), 5 * 60 * 1000);
    setInterval(() => this._aufzeichnen(), 5 * 60 * 1000);
    cube.on('verbunden', () => setTimeout(() => this._aufzeichnen(), 5000));
  }

  _lies(n) { try { return JSON.parse(fs.readFileSync(path.join(this.datenDir, n), 'utf8')); } catch (e) { return null; } }
  _schreib(n, o) { const p = path.join(this.datenDir, n); fs.writeFileSync(p + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(p + '.tmp', p); }

  // ---------------------------------------------------------------- Ansicht
  geraeteVon(raumId) { return this.cube.geraete.filter((g) => g.raum === raumId); }

  raum(id) {
    const r = this.cube.raeume.find((x) => x.id === id);
    if (!r) return null;
    const geraete = this.geraeteVon(id);
    const thermos = geraete.filter((g) => THERMOSTAT.includes(g.typ));
    const fuehrend = thermos.find((g) => g.typ === 'wand') || thermos[0];
    const live = (g) => this.cube.live[g.rf] || {};
    const f = fuehrend ? live(fuehrend) : {};
    const istQuelle = [fuehrend, ...thermos].filter(Boolean).find((g) => this.cube.letzteIst[g.rf]);
    const ist = istQuelle ? this.cube.letzteIst[istQuelle.rf] : null;
    const konfig = fuehrend && this.cube.konfig[fuehrend.rf] ? this.cube.konfig[fuehrend.rf].konfig : null;
    return {
      id, name: r.name,
      ist: ist ? ist.wert : null, istZeit: ist ? ist.zeit : null,
      soll: f.soll ?? null, modus: f.modus ?? null, bis: f.bis ?? null,
      ventile: thermos.filter((g) => g.typ !== 'wand').map((g) => ({ name: g.name, ventil: live(g).ventil ?? null })),
      komfort: konfig ? konfig.komfort : null, eco: konfig ? konfig.eco : null,
      warnung: geraete.some((g) => live(g).batterieSchwach) ? 'Batterie schwach' : geraete.some((g) => live(g).funkFehler) ? 'Funkverbindung gestört' : null,
      fuehrendRf: fuehrend ? fuehrend.rf : null,
      plan: this.planStatus[id] || null,
    };
  }

  zustandAnsicht() {
    const c = this.cube;
    return {
      cube: { verbunden: c.verbunden, duty: c.duty, frei: c.info ? c.info.frei : null, firmware: c.info ? c.info.firmware : null, aktualisiert: c.aktualisiert, fehler: c.fehler, wartend: c.wartend() },
      raeume: this.raeumeGeordnet().map((r) => this.raum(r.id)).filter(Boolean),
      anlernen: c.lernt ? { bis: c.lernt.bis } : null,
      neue: this.neue,
      geraete: c.geraete.map((g) => ({ ...g, raumName: (c.raeume.find((r) => r.id === g.raum) || {}).name || '–', live: c.live[g.rf] || null, konfig: (c.konfig[g.rf] || {}).konfig || null })),
      plan: { meldung: this.planMeldung, vorhanden: !!this.plan },
    };
  }

  /** Räume in der eigenen Reihenfolge (neue hinten) */
  raeumeGeordnet() {
    const pos = (id) => { const i = this.reihenfolge.indexOf(id); return i < 0 ? 1000 + id : i; };
    return [...this.cube.raeume].sort((a, b) => pos(a.id) - pos(b.id));
  }

  // ---------------------------------------------------------------- Anlernen und Ordnen
  anlernen(sek) { this.cube.anlernen(Number(sek) || 60); }
  async anlernenStopp() { await this.cube.anlernenStopp(); }

  /** Räume und Geräte (Namen, Zuordnung) in den Cube schreiben und die eigene Sicht gleich nachführen */
  async _metaSchreiben(raeume, geraete) {
    for (const z of P.baueM(raeume, geraete)) await this.cube.senden(z);
    this.cube.raeume = raeume; this.cube.geraete = geraete;
    this.cube.emit('zustand');
    setTimeout(() => this.cube.neuEinlesen(), 3000);   // Bestätigung: Cube liefert die M-Daten neu
  }

  _fuehrend(geraete) {
    const t = geraete.filter((g) => THERMOSTAT.includes(g.typ));
    return (t.find((g) => g.typ === 'wand') || t[0] || geraete[0] || {}).rf;
  }

  /** Raumliste so bauen, dass jeder Raum sein führendes Gerät hat; leere Räume fallen weg */
  _raeumeNeu(raeume, geraete) {
    return raeume.map((r) => ({ ...r, rf: this._fuehrend(geraete.filter((g) => g.raum === r.id)) || r.rf }))
      .filter((r) => geraete.some((g) => g.raum === r.id));
  }

  /**
   * Gerät (angelernt oder vorhanden) einem Raum zuordnen: {raum: id} oder {neuerRaum: "Name"}, optional {name}.
   * Funk: SetGroupId, im alten Raum Partner lösen, im neuen Raum mit allen Geräten verbinden – dann Namen/Zuordnung in den Cube.
   */
  async zuordnen(rf, { raum, neuerRaum, name }) {
    const vorhanden = this.cube.geraete.find((g) => g.rf === rf);
    const neu = this.neue.find((g) => g.rf === rf);
    const g = vorhanden || neu;
    if (!g) throw new Error('Unbekanntes Gerät');
    await this.cube.anlernenStopp();   // solange der Cube anlernt, nimmt er keine Funkbefehle
    let raeume = this.cube.raeume.map((r) => ({ ...r }));
    let ziel;
    if (g.typ === 'eco_taster') ziel = 0;    // der Eco-Taster gilt für das ganze Haus
    else if (neuerRaum) {
      const n = String(neuerRaum).trim();
      if (!n) throw new Error('Bitte einen Namen für den neuen Raum');
      if (raeume.length >= 20) throw new Error('Der Cube kennt höchstens 20 Räume');
      ziel = Math.max(0, ...raeume.map((r) => r.id)) + 1;
      raeume.push({ id: ziel, name: n.slice(0, 32), rf });
    } else {
      ziel = Number(raum);
      if (!raeume.some((r) => r.id === ziel)) throw new Error('Unbekannter Raum');
    }
    const alt = vorhanden ? vorhanden.raum : 0;
    const funk = !['cube', 'eco_taster'].includes(g.typ);
    const ich = { rf, name: (vorhanden && vorhanden.name) || name || g.serial };
    const hinweise = [];
    // Kopplungen mit anderen Geräten: gelingt eine nicht (z. B. Gerät außer Reichweite), ist das Gerät trotzdem im Raum –
    // die Lücke wird gemeldet und lässt sich mit „Übernehmen“ später erneut senden
    const koppeln = async (p, r, weg) => {
      try {
        await this._senden(P.partner(rf, r, p.rf, p.typ, weg), [ich]);
        await this._senden(P.partner(p.rf, r, rf, g.typ, weg), [p]);
      } catch (e) { hinweise.push(`${weg ? 'Lösen von' : 'Koppeln mit'} ${p.name}: ${e.message}`); }
    };
    if (funk && ziel && alt !== ziel) await this._senden(P.gruppeSetzen(rf, ziel), [ich]);   // das Gerät selbst muss es annehmen
    if (funk && alt && alt !== ziel) for (const p of this.geraeteVon(alt).filter((x) => x.rf !== rf && x.typ !== 'eco_taster')) await koppeln(p, alt, true);
    if (funk && ziel && alt !== ziel) for (const p of this.geraeteVon(ziel).filter((x) => x.rf !== rf && x.typ !== 'eco_taster')) await koppeln(p, ziel, false);
    const eintrag = { typ: g.typ, rf, serial: g.serial, name: (name && String(name).trim()) || g.name || this._standardName(g, raeume, ziel), raum: ziel };
    const geraete = vorhanden ? this.cube.geraete.map((x) => (x.rf === rf ? eintrag : x)) : [...this.cube.geraete, eintrag];
    await this._metaSchreiben(this._raeumeNeu(raeume, geraete), geraete);
    if (neu) { this.neue = this.neue.filter((x) => x.rf !== rf); this._schreib('neue-geraete.json', this.neue); }
    this.log(`Gerät ${eintrag.name} (${rf}) → Raum ${ziel}` + (hinweise.length ? ' – ' + hinweise.join('; ') : ''));
    return { ok: true, hinweise };
  }

  _standardName(g, raeume, ziel) {
    const kurz = { heizkoerper: 'Heizkörper', heizkoerper_plus: 'Heizkörper', wand: 'Wandthermostat', fensterkontakt: 'Fenster', eco_taster: 'Eco-Taster' }[g.typ] || 'Gerät';
    const r = raeume.find((x) => x.id === ziel);
    return r ? `${kurz} ${r.name}` : kurz;
  }

  async geraetUmbenennen(rf, name) {
    const n = String(name || '').trim(); if (!n) throw new Error('Bitte einen Namen');
    if (!this.cube.geraete.some((g) => g.rf === rf)) throw new Error('Unbekanntes Gerät');
    const geraete = this.cube.geraete.map((g) => (g.rf === rf ? { ...g, name: n.slice(0, 32) } : g));
    await this._metaSchreiben(this.cube.raeume, geraete);
  }

  async raumUmbenennen(id, name) {
    const n = String(name || '').trim(); if (!n) throw new Error('Bitte einen Namen');
    if (!this.cube.raeume.some((r) => r.id === id)) throw new Error('Unbekannter Raum');
    await this._metaSchreiben(this.cube.raeume.map((r) => (r.id === id ? { ...r, name: n.slice(0, 32) } : r)), this.cube.geraete);
    if (this.plan && this.plan.raeume[id]) { this.plan.raeume[id].name = n; this._schreib('plan.json', this.plan); }
  }

  /** Gerät aus dem Cube nehmen (es geht auf Werkseinstellung zurück) – vorher Partner im Raum lösen */
  async geraetEntfernen(rf) {
    const neu = this.neue.find((g) => g.rf === rf);
    const g = this.cube.geraete.find((x) => x.rf === rf);
    if (!g && !neu) throw new Error('Unbekanntes Gerät');
    await this.cube.anlernenStopp();
    if (g && g.raum && g.typ !== 'eco_taster') {
      for (const p of this.geraeteVon(g.raum).filter((x) => x.rf !== rf && x.typ !== 'eco_taster')) {
        try { await this._senden(P.partner(p.rf, g.raum, rf, g.typ, true), [p]); } catch (e) { this.log('Partner nicht gelöst: ' + e.message); }
      }
    }
    await this.cube.senden(P.geraetLoeschen(rf));
    if (neu) { this.neue = this.neue.filter((x) => x.rf !== rf); this._schreib('neue-geraete.json', this.neue); }
    if (g) {
      const geraete = this.cube.geraete.filter((x) => x.rf !== rf);
      await this._metaSchreiben(this._raeumeNeu(this.cube.raeume, geraete), geraete);
    }
    this.log(`Gerät ${rf} entfernt`);
  }

  /** Reihenfolge der Räume (nur in der App) */
  reihenfolgeSetzen(ids) {
    const bekannt = new Set(this.cube.raeume.map((r) => r.id));
    this.reihenfolge = ids.map(Number).filter((id) => bekannt.has(id));
    this._schreib('reihenfolge.json', this.reihenfolge);
    this.cube.emit('zustand');
  }

  // ---------------------------------------------------------------- Bedienung
  /** Funkbefehl senden; geräte = betroffene Geräte (für eine verständliche Meldung, wenn der Cube ablehnt) */
  async _senden(befehl, geraete = []) {
    const r = await this.cube.senden(befehl);
    if (!r.verworfen) return r;
    if (r.duty >= 90) throw new Error(`Der Cube hat den Befehl verworfen: Funk-Limit erreicht (${r.duty} %). Bitte in einigen Minuten erneut versuchen.`);
    const gestoert = geraete.filter((g) => (this.cube.live[g.rf] || {}).funkFehler).map((g) => g.name);
    throw new Error(`Der Cube hat den Befehl an ${geraete.map((g) => g.name).join(' / ') || 'das Gerät'} nicht angenommen (Funk-Auslastung ${r.duty} %).`
      + (gestoert.length ? ` ${gestoert.join(', ')} meldet einen Funkfehler – Batterie und Abstand zum Cube prüfen.` : ''));
  }

  _raumOderFehler(id) {
    const r = this.raum(id);
    if (!r) throw new Error('Unbekannter Raum');
    if (!r.fuehrendRf) throw new Error('Raum ohne Thermostat');
    return r;
  }

  /** Soll-Temperatur: im Automatik-Modus vorübergehend bis zum nächsten Schaltpunkt, sonst dauerhaft */
  async setzeSoll(id, temp) {
    const r = this._raumOderFehler(id);
    const modus = r.modus === 'manuell' ? 'manuell' : 'auto';
    await this._senden(P.setzeTemperatur(r.fuehrendRf, id, modus, temp));
    this._liveSetzen(id, { soll: Number(temp), modus });
  }

  async setzeModus(id, modus, temp) {
    const r = this._raumOderFehler(id);
    if (modus === 'auto') temp = 0;                        // zurück zum Wochenprogramm
    else if (temp == null) temp = r.soll ?? 21;
    await this._senden(P.setzeTemperatur(r.fuehrendRf, id, modus, temp));
    this._liveSetzen(id, modus === 'auto' ? { modus } : { modus, soll: Number(temp) });
  }

  /** Ganzes Haus wie beim Eco-Taster: eco/komfort (dauerhaft, je Raum mit dessen eigener Temperatur) oder auto */
  async hausModus(modus) {
    if (!['eco', 'komfort', 'auto'].includes(modus)) throw new Error('Unbekannter Modus');
    const fehler = [];
    for (const r of this.cube.raeume.map((x) => this.raum(x.id))) {
      if (!r || !r.fuehrendRf || r.modus === 'urlaub') continue;
      try {
        if (modus === 'auto') await this.setzeModus(r.id, 'auto');
        else await this.setzeModus(r.id, 'manuell', modus === 'eco' ? (r.eco ?? 17) : (r.komfort ?? 21));
      } catch (e) { fehler.push(r.name + ': ' + e.message); }
    }
    if (fehler.length) throw new Error(fehler.join(' · '));
  }

  async urlaub(ids, temp, bis) {
    if (!(new Date(bis) > new Date())) throw new Error('Das Ende muss in der Zukunft liegen');
    for (const id of ids) {
      const r = this._raumOderFehler(id);
      await this._senden(P.setzeTemperatur(r.fuehrendRf, id, 'urlaub', temp, bis));
      this._liveSetzen(id, { modus: 'urlaub', soll: Number(temp), bis: bis.slice(0, 16) });
    }
  }

  async urlaubBeenden(ids) {
    for (const id of ids) {
      const r = this._raumOderFehler(id);
      await this._senden(P.setzeTemperatur(r.fuehrendRf, id, 'auto', 0));
      this._liveSetzen(id, { modus: 'auto', bis: null });
    }
  }

  async konfigSetzen(rf, k) {
    const g = this.cube.geraete.find((x) => x.rf === rf);
    if (!g || !['heizkoerper', 'heizkoerper_plus'].includes(g.typ)) throw new Error('Einstellungen gibt es nur für Heizkörperthermostate');
    await this._senden(P.setzeKonfig(rf, g.raum, k));
    const c = this.cube.konfig[rf]; if (c && c.konfig) Object.assign(c.konfig, k);
  }

  /** Angezeigten Zustand sofort anpassen, bis die nächste Abfrage die echten Werte liefert */
  _liveSetzen(id, werte) {
    for (const g of this.geraeteVon(id)) if (this.cube.live[g.rf]) Object.assign(this.cube.live[g.rf], werte);
    this.cube.emit('zustand');
  }

  // ---------------------------------------------------------------- Heizplan
  planAusGeraeten() {
    const raeume = {};
    for (const r of this.cube.raeume) {
      const thermos = this.geraeteVon(r.id).filter((g) => THERMOSTAT.includes(g.typ)).sort((a, b) => (b.typ === 'wand') - (a.typ === 'wand'));
      const quelle = thermos.find((g) => this.cube.konfig[g.rf] && this.cube.konfig[g.rf].programm);
      if (!quelle) continue;
      const prog = this.cube.konfig[quelle.rf].programm;
      raeume[r.id] = { name: r.name, tage: Object.fromEntries(W.TAGE.map((t) => [t, W.slotsZuPunkte(prog[t])])) };
    }
    return { version: 1, raeume };
  }

  einlesen() {
    const p = this.planAusGeraeten();
    if (!Object.keys(p.raeume).length) throw new Error('Keine Wochenprogramme im Cube gefunden');
    this.plan = p; this._schreib('plan.json', p);
    this.zustand = { versuche: {} }; this._schreib('plan-zustand.json', this.zustand);
    this.planMeldung = 'Wochenprogramme aus ' + Object.keys(p.raeume).length + ' Räumen eingelesen.';
    this._planStatusBerechnen();
    return p;
  }

  planSpeichern(plan) {
    W.pruefePlan(plan);
    for (const id of Object.keys(plan.raeume)) if (!this.cube.raeume.find((r) => String(r.id) === id)) throw new Error('Unbekannter Raum ' + id);
    plan.version = 1; plan.geaendert = new Date().toISOString();
    this.plan = plan; this._schreib('plan.json', plan);
    this.planAbgleich();
  }

  /** offene Aufträge: Plan ≠ Programm im Gerät */
  _auftraege() {
    const out = [];
    this.planStatus = {};
    if (!this.plan) return out;
    for (const [rid, raum] of Object.entries(this.plan.raeume)) {
      const st = this.planStatus[rid] = {};
      const thermos = this.geraeteVon(Number(rid)).filter((g) => THERMOSTAT.includes(g.typ));
      for (const tag of W.TAGE) {
        const soll = W.punkteZuSlots(raum.tage[tag]);
        let s = thermos.length ? 'ok' : 'fehler';
        for (const g of thermos) {
          const c = this.cube.konfig[g.rf];
          if (c && c.programm && W.slotsGleich(c.programm[tag], soll)) continue;
          const befehl = P.setzeTag(g.rf, Number(rid), tag, raum.tage[tag]);
          const key = g.rf + '/' + tag; const v = this.zustand.versuche[key];
          const n = v && v.befehl === befehl ? v.n : 0;
          if (n >= MAX_VERSUCHE) { s = 'fehler'; continue; }
          if (s !== 'fehler') s = 'offen';
          out.push({ key, befehl, rid, tag, name: g.name });
        }
        st[tag] = s;
      }
    }
    return out;
  }
  _planStatusBerechnen() { return this._auftraege(); }

  async planAbgleich() {
    if (this._uebertragung || !this.cube.verbunden || !this.plan) { this._planStatusBerechnen(); return; }
    this._uebertragung = true;
    let gesendet = 0;
    try {
      const auftraege = this._auftraege();
      for (const a of auftraege) {
        if (this.cube.duty != null && this.cube.duty >= DUTY_GRENZE) break;
        const r = await this.cube.senden(a.befehl);
        if (r.verworfen) break;
        const v = this.zustand.versuche[a.key];
        this.zustand.versuche[a.key] = { befehl: a.befehl, n: (v && v.befehl === a.befehl ? v.n : 0) + 1 };
        gesendet++;
        this.log(`Wochenprogramm gesendet: ${a.name}, ${a.tag}`);
      }
      this._schreib('plan-zustand.json', this.zustand);
      const offen = auftraege.length - gesendet;
      this.planMeldung = !auftraege.length ? 'Alle Thermostate haben den aktuellen Plan.'
        : `${gesendet} Tagesprogramme übertragen` + (offen ? `, ${offen} folgen nach der Funkpause.` : '; Bestätigung folgt.');
      if (gesendet) setTimeout(() => this.cube.neuEinlesen(), 20000);   // frische C-Daten zur Bestätigung
    } catch (e) {
      this.planMeldung = 'Übertragung unterbrochen: ' + e.message;
    } finally { this._uebertragung = false; this.cube.emit('zustand'); }
  }

  // ---------------------------------------------------------------- Verlauf
  _datei(d) { return path.join(this.datenDir, 'verlauf', d.toISOString().slice(0, 7) + '.jsonl'); }

  _aufzeichnen() {
    if (!this.cube.verbunden) return;
    const r = {};
    for (const raum of this.cube.raeume) {
      const a = this.raum(raum.id);
      const ventil = a.ventile.length ? Math.max(...a.ventile.map((v) => v.ventil || 0)) : null;
      r[raum.id] = [a.ist, a.soll, ventil];
    }
    fs.appendFileSync(this._datei(new Date()), JSON.stringify({ t: Date.now(), d: this.cube.duty, r }) + '\n');
  }

  verlauf(stunden) {
    const ab = Date.now() - stunden * 3600e3;
    const dateien = new Set([this._datei(new Date(ab)), this._datei(new Date())]);
    const out = [];
    for (const f of dateien) {
      let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
      for (const z of txt.split('\n')) { if (!z) continue; try { const o = JSON.parse(z); if (o.t >= ab) out.push(o); } catch (e) { /* defekte Zeile */ } }
    }
    // auf höchstens ~400 Punkte ausdünnen
    const schritt = Math.max(1, Math.ceil(out.length / 400));
    return { raeume: this.cube.raeume.map((r) => ({ id: r.id, name: r.name })), punkte: out.filter((_, i) => i % schritt === 0) };
  }
}

module.exports = Heizung;
