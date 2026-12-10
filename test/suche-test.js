'use strict';
// Cube-Suche gegen einen nachgebauten Cube (UDP)
const assert = require('assert');
const dgram = require('dgram');
const { sucheCubes, ANFRAGE } = require('../server/suche');
const cube = dgram.createSocket('udp4');
cube.on('message', (msg, r) => {
  if (!msg.equals(ANFRAGE)) return;
  const antwort = Buffer.concat([Buffer.from('eQ3MaxApKEQ0523864>I', 'latin1'), Buffer.from([0x00, 0x15, 0x6f, 0x2a, 0x01, 0x13])]);
  cube.send(antwort, r.port, r.address);
});
cube.bind(23299, async () => {
  const gefunden = await sucheCubes({ dauerMs: 800, port: 23298, zielPort: 23299, ziele: ['127.0.0.1'] });
  cube.close();
  assert.deepStrictEqual(gefunden, [{ ip: '127.0.0.1', serial: 'KEQ0523864', rf: '156f2a', firmware: '1.13' }]);
  console.log('Cube-Suche bestanden');
});
