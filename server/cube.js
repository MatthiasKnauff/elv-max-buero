'use strict';
/*
 * Dauerhafte Verbindung zum MAX! Cube: liest den Gesamtzustand, fragt alle 30 s den Live-Zustand ab
 * und schickt Befehle nacheinander (der Cube verträgt nur einen offenen Befehl).
 */
const net = require('net');
const { EventEmitter } = require('events');
const P = require('./protocol');

class Cube extends EventEmitter {
  constructor({ host, port = 62910, pollSek = 30, log = console.log }) {
    super();
    Object.assign(this, { host, port, pollSek, log });
    this.verbunden = false; this.fehlversuche = 0;
    this.info = null; this.raeume = []; this.geraete = []; this.konfig = {}; this.live = {}; this.letzteIst = {};
    this.duty = null; this.aktualisiert = null; this.fehler = null;
    this._puffer = ''; this._mTeile = []; this._warteschlange = []; this._aktiv = null;
    this.lernt = null;   // {bis} während der Cube im Anlernmodus ist – dann keine anderen Befehle
  }

  start() { this._verbinden(); this._poll = setInterval(() => this._abfragen(), this.pollSek * 1000); }
  stop() { clearInterval(this._poll); clearTimeout(this._neu); this._gestoppt = true; if (this.sock) this.sock.destroy(); }

  /** Verbindung schließen und neu aufbauen – liefert frische Konfiguration (C-Daten) */
  neuEinlesen() { if (this.sock) this.sock.destroy(); }

  _verbinden() {
    if (this._gestoppt) return;
    const s = net.createConnection({ host: this.host, port: this.port });
    this.sock = s;
    s.setEncoding('latin1');
    s.setKeepAlive(true, 60000);
    s.setTimeout(120000);
    s.on('connect', () => { this.log(`Cube ${this.host}:${this.port} verbunden`); this.fehler = null; this.fehlversuche = 0; });
    s.on('data', (d) => this._daten(d));
    s.on('timeout', () => { this.log('Cube antwortet nicht – neu verbinden'); s.destroy(); });
    s.on('error', (e) => { this.fehler = e.message; this.log('Cube-Fehler: ' + e.message); });
    s.on('close', () => {
      const war = this.verbunden; this.verbunden = false; this.sock = null;
      if (this._aktiv) { this._aktiv.nein(new Error('Verbindung zum Cube getrennt')); this._aktiv = null; }
      if (this.lernt) { clearTimeout(this._lernTimer); this.lernt = null; }
      if (war) this.emit('getrennt');
      else if (++this.fehlversuche >= 3) { this.fehlversuche = 0; this.emit('unerreichbar'); }
      this.emit('zustand');
      clearTimeout(this._neu); this._neu = setTimeout(() => this._verbinden(), war ? 2000 : 15000);
    });
  }

  _daten(d) {
    this._puffer += d;
    let i;
    while ((i = this._puffer.indexOf('\n')) >= 0) {
      const zeile = this._puffer.slice(0, i).replace(/\r$/, ''); this._puffer = this._puffer.slice(i + 1);
      if (zeile) { try { this._zeile(zeile); } catch (e) { this.log('Nicht lesbare Cube-Zeile (' + zeile.slice(0, 2) + '): ' + e.message); } }
    }
  }

  _zeile(z) {
    const typ = z[0]; const daten = z.slice(2);
    if (typ === 'H') { this.info = P.leseH(daten); this.duty = this.info.duty; this._mTeile = []; }
    else if (typ === 'M') {
      const [nr, anzahl, teil] = daten.split(',');
      if (parseInt(nr, 16) === 0) this._mTeile = [];
      this._mTeile.push(teil || '');
      if (this._mTeile.length === parseInt(anzahl, 16)) {
        const m = P.leseM(this._mTeile.join(''));
        this.raeume = m.raeume; this.geraete = m.geraete;
      }
    } else if (typ === 'C') {
      const [rf, d] = daten.split(',');
      const c = P.leseC(rf, d);
      if (c.typ !== 'cube') this.konfig[c.rf] = c;
    } else if (typ === 'L') {
      const typen = Object.fromEntries(this.geraete.map((g) => [g.rf, g.typ]));
      const l = P.leseL(daten, typen);
      for (const [rf, g] of Object.entries(l)) {
        if (g.ist !== undefined) this.letzteIst[rf] = { wert: g.ist, zeit: Date.now() };
        this.live[rf] = g;
      }
      this.aktualisiert = Date.now();
      if (!this.verbunden) { this.verbunden = true; this.emit('verbunden'); this._weiter(); }
      this.emit('zustand');
    } else if (typ === 'S') {
      const s = P.leseS(daten);
      this.duty = s.duty;
      this._antwort('S', s);
      this.emit('zustand');
    } else if (typ === 'A') {
      this._antwort('A', { ok: true });
    } else if (typ === 'N') {
      const g = P.leseN(daten);
      if (g) { this.log(`Neues Gerät angelernt: ${g.typ} ${g.rf} (${g.serial})`); this.emit('neu', g); }
      else this._anlernenEnde();
    }
  }

  _abfragen() { if (this.verbunden && !this._aktiv && !this.lernt && this.sock) this.sock.write('l:\r\n'); }

  _antwort(art, wert) {
    const a = this._aktiv;
    if (!a || a.antwort !== art) return;
    clearTimeout(a.timer); this._aktiv = null; a.ja(wert); this._weiter();
  }

  /** Befehl senden; „s:“ liefert {duty, verworfen} (Antwort S:), „m:“ und „t:“ liefern {ok} (Antwort A:) */
  senden(befehl) {
    const antwort = /^[mt]:/.test(befehl) ? 'A' : 'S';
    return new Promise((ja, nein) => { this._warteschlange.push({ befehl, antwort, ja, nein }); this._weiter(); });
  }

  /** Anlernmodus für sek Sekunden – neue Geräte kommen als Ereignis „neu“ */
  anlernen(sek) {
    if (!this.verbunden || !this.sock) throw new Error('Cube nicht verbunden');
    if (this.lernt) return;
    if (this._aktiv || this._warteschlange.length) throw new Error('Der Cube arbeitet gerade Befehle ab – gleich noch einmal versuchen');
    this.lernt = { bis: Date.now() + sek * 1000 };
    this.sock.write(P.anlernen(sek));
    this._lernTimer = setTimeout(() => this._anlernenEnde(), (sek + 10) * 1000);
    this.emit('zustand');
  }
  /** Anlernen beenden – erfüllt, sobald der Cube „N:“ (Ende) meldet */
  anlernenStopp() {
    if (!this.lernt) return Promise.resolve();
    const fertig = new Promise((ja) => this.once('anlernenEnde', ja));
    if (this.sock) this.sock.write(P.anlernenStopp()); else this._anlernenEnde();
    return fertig;
  }
  _anlernenEnde() {
    if (!this.lernt) return;
    clearTimeout(this._lernTimer); this.lernt = null; this.emit('anlernenEnde');
    this.log('Anlernen beendet'); this.emit('zustand'); this._weiter();
  }

  _weiter() {
    if (this._aktiv || !this.verbunden || this.lernt || !this._warteschlange.length) return;
    const a = this._warteschlange.shift();
    this._aktiv = a;
    a.timer = setTimeout(() => { if (this._aktiv === a) { this._aktiv = null; a.nein(new Error('Keine Antwort vom Cube')); this._weiter(); } }, 30000);
    this.sock.write(a.befehl);
  }

  wartend() { return this._warteschlange.length + (this._aktiv ? 1 : 0); }
}

module.exports = Cube;
