'use strict';
/*
 * MAX! Cube im Netz finden – UDP-Broadcast wie im openHAB-MAX!-Binding (MaxCubeBridgeDiscovery):
 * Anfrage „eQ3Max*\0**********I“ an Port 23272, der Cube antwortet mit „eQ3MaxAp“ + Seriennummer + RF-Adresse.
 */
const dgram = require('dgram');
const os = require('os');

const ANFRAGE = Buffer.from('eQ3Max*\0**********I', 'latin1');

/** Broadcast-Adressen aller aktiven IPv4-Netzwerkkarten */
function broadcastAdressen() {
  const out = new Set(['255.255.255.255']);
  for (const liste of Object.values(os.networkInterfaces())) {
    for (const a of liste || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number); const maske = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & maske[i]) | (~maske[i] & 255)).join('.'));
    }
  }
  return [...out];
}

/**
 * Sucht Cubes; liefert [{ip, serial, rf, firmware}].
 * ziele/port nur für Tests überschreiben.
 */
function sucheCubes({ dauerMs = 5000, port = 23272, zielPort = port, ziele = broadcastAdressen() } = {}) {
  return new Promise((ja) => {
    const gefunden = new Map();
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const ende = () => { try { s.close(); } catch (e) { /* schon zu */ } ja([...gefunden.values()]); };
    s.on('error', () => ende());
    s.on('message', (msg, rinfo) => {
      const text = msg.toString('latin1');
      if (!text.startsWith('eQ3Max') || msg.equals(ANFRAGE)) return;
      const c = { ip: rinfo.address, serial: text.slice(8, 18) };
      if (text[19] === 'I' && msg.length >= 26) {
        c.rf = msg.slice(21, 24).toString('hex');
        c.firmware = msg[24].toString(16) + '.' + msg[25].toString(16);
      }
      gefunden.set(c.ip, c);
    });
    s.bind(port, () => {
      s.setBroadcast(true);
      for (const z of ziele) s.send(ANFRAGE, zielPort, z, () => {});
      setTimeout(ende, dauerMs);
    });
  });
}

module.exports = { sucheCubes, broadcastAdressen, ANFRAGE };
