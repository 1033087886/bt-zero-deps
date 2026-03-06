'use strict';

const crypto = require('crypto');
const dgram = require('dgram');

const UTP_VERSION = 1;
const UTP_TYPE_DATA = 0;
const UTP_TYPE_FIN = 1;
const UTP_TYPE_STATE = 2;
const UTP_TYPE_RESET = 3;
const UTP_TYPE_SYN = 4;

function nowMicros() {
  return Number((BigInt(Date.now()) * 1000n) & 0xffffffffn);
}

function buildPacket(type, connectionId, seqNr, ackNr, payload = Buffer.alloc(0)) {
  const packet = Buffer.alloc(20 + payload.length);
  packet[0] = ((type & 0x0f) << 4) | (UTP_VERSION & 0x0f);
  packet[1] = 0; // extension
  packet.writeUInt16BE(connectionId & 0xffff, 2);
  packet.writeUInt32BE(nowMicros(), 4);
  packet.writeUInt32BE(0, 8); // timestamp difference
  packet.writeUInt32BE(64 * 1024, 12); // receive window
  packet.writeUInt16BE(seqNr & 0xffff, 16);
  packet.writeUInt16BE(ackNr & 0xffff, 18);
  payload.copy(packet, 20);
  return packet;
}

function parsePacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 20) {
    throw new Error('Invalid uTP packet length');
  }

  const typeVersion = buffer[0];
  const type = (typeVersion >> 4) & 0x0f;
  const version = typeVersion & 0x0f;

  return {
    type,
    version,
    extension: buffer[1],
    connectionId: buffer.readUInt16BE(2),
    timestampMicros: buffer.readUInt32BE(4),
    timestampDiffMicros: buffer.readUInt32BE(8),
    wndSize: buffer.readUInt32BE(12),
    seqNr: buffer.readUInt16BE(16),
    ackNr: buffer.readUInt16BE(18),
    payload: buffer.subarray(20),
  };
}

function isLikelyUtpStateForSyn(response, sentSyn) {
  if (!response || response.version !== UTP_VERSION) return false;
  if (response.type === UTP_TYPE_RESET) return false;

  if (response.type !== UTP_TYPE_STATE) return false;
  if (response.ackNr !== sentSyn.seqNr) return false;

  const expectedConnA = (sentSyn.connectionId + 1) & 0xffff;
  return response.connectionId === expectedConnA || response.connectionId === sentSyn.connectionId;
}

async function waitForListening(socket) {
  if (socket.address && socket.address().port) {
    return;
  }

  await new Promise((resolve, reject) => {
    const onListening = () => {
      socket.off('error', onError);
      resolve();
    };
    const onError = (err) => {
      socket.off('listening', onListening);
      reject(err);
    };

    socket.once('listening', onListening);
    socket.once('error', onError);
    socket.bind(0, '0.0.0.0');
  });
}

async function probeUtpConnectivity(peer, options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 2000;
  const retries = Number.isInteger(options.retries) && options.retries > 0 ? options.retries : 2;

  if (!peer || typeof peer.ip !== 'string' || !Number.isInteger(peer.port)) {
    throw new Error('probeUtpConnectivity expects { ip, port }');
  }

  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const socket = dgram.createSocket('udp4');

    try {
      await waitForListening(socket);

      const connectionId = crypto.randomBytes(2).readUInt16BE(0);
      const seqNr = crypto.randomBytes(2).readUInt16BE(0);
      const synPacket = buildPacket(UTP_TYPE_SYN, connectionId, seqNr, 0);

      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`uTP probe timeout ${peer.ip}:${peer.port}`));
        }, timeoutMs);

        const onMessage = (msg, rinfo) => {
          if (rinfo.address !== peer.ip || rinfo.port !== peer.port) return;

          let parsed;
          try {
            parsed = parsePacket(msg);
          } catch (_) {
            return;
          }

          if (!isLikelyUtpStateForSyn(parsed, { connectionId, seqNr })) {
            return;
          }

          clearTimeout(timer);
          socket.off('message', onMessage);
          resolve(parsed);
        };

        socket.on('message', onMessage);
        socket.send(synPacket, peer.port, peer.ip, (err) => {
          if (!err) return;

          clearTimeout(timer);
          socket.off('message', onMessage);
          reject(err);
        });
      });

      // Graceful close: best effort FIN.
      const finPacket = buildPacket(UTP_TYPE_FIN, (response.connectionId + 1) & 0xffff, (seqNr + 1) & 0xffff, response.seqNr);
      socket.send(finPacket, peer.port, peer.ip, () => {});

      return {
        ok: true,
        peer: { ip: peer.ip, port: peer.port },
        attempt,
        responseType: response.type,
      };
    } catch (err) {
      lastError = err;
    } finally {
      await new Promise((resolve) => socket.close(() => resolve()));
    }
  }

  return {
    ok: false,
    peer: { ip: peer.ip, port: peer.port },
    error: lastError ? lastError.message : 'uTP probe failed',
  };
}

module.exports = {
  UTP_VERSION,
  UTP_TYPE_DATA,
  UTP_TYPE_FIN,
  UTP_TYPE_STATE,
  UTP_TYPE_RESET,
  UTP_TYPE_SYN,
  buildPacket,
  parsePacket,
  probeUtpConnectivity,
};
