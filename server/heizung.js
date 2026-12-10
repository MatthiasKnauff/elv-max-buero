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
      raeume: c.raeume.map((r) => this.raum(r.id)).filter(Boolean),
      geraete: c.geraete.map((g) => ({ ...g, raumName: (c.raeume.find((r) => r.id === g.raum) || {}).name || '–', live: c.live[g.rf] || null, konfig: (c.konfig[g.rf] || {}).konfig || null })),
      plan: { meldung: this.planMeldung, vorhanden: !!this.plan },
    };
  }

  // ---------------------------------------------------------------- Bedienung
  async _senden(befehl) {
    const r = await this.cube.senden(befehl);
    if (r.verworfen) throw new Error('Der Cube hat den Befehl wegen des Funk-Limits verworfen. Bitte in einigen Minuten erneut versuchen.');
    return r;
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
