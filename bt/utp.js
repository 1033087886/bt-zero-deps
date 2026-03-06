'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const { EventEmitter } = require('events');

const { detectIpFamily } = require('./peer_utils');

const UTP_VERSION = 1;
const UTP_TYPE_DATA = 0;
const UTP_TYPE_FIN = 1;
const UTP_TYPE_STATE = 2;
const UTP_TYPE_RESET = 3;
const UTP_TYPE_SYN = 4;

const MAX_SEQ = 0x10000;

function nowMicros() {
  return Number((BigInt(Date.now()) * 1000n) & 0xffffffffn);
}

function buildPacket(type, connectionId, seqNr, ackNr, payload = Buffer.alloc(0), header = {}) {
  const packet = Buffer.alloc(20 + payload.length);
  packet[0] = ((type & 0x0f) << 4) | (UTP_VERSION & 0x0f);
  packet[1] = header.extension || 0;
  packet.writeUInt16BE(connectionId & 0xffff, 2);
  packet.writeUInt32BE(Number.isInteger(header.timestampMicros) ? header.timestampMicros >>> 0 : nowMicros(), 4);
  packet.writeUInt32BE(Number.isInteger(header.timestampDiffMicros) ? header.timestampDiffMicros >>> 0 : 0, 8);
  packet.writeUInt32BE(Number.isInteger(header.wndSize) ? header.wndSize >>> 0 : 64 * 1024, 12);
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

function incSeq(seq) {
  return (seq + 1) & 0xffff;
}

function currentSeq(nextSeq) {
  return (nextSeq + 0xffff) & 0xffff;
}

function seqDiff(a, b) {
  return (a - b + MAX_SEQ) % MAX_SEQ;
}

function seqGreater(a, b) {
  const diff = seqDiff(a, b);
  return diff > 0 && diff < (MAX_SEQ / 2);
}

function seqInRange(startExclusive, endInclusive, value) {
  if (startExclusive === endInclusive) return false;
  if (!seqGreater(endInclusive, startExclusive)) return false;
  return seqGreater(value, startExclusive) && (value === endInclusive || seqGreater(endInclusive, value));
}

function normalizeIp(ip) {
  if (typeof ip !== 'string') return '';
  return ip.trim().toLowerCase();
}

function isSameRemote(rinfo, target) {
  if (!rinfo || !target) return false;
  if (rinfo.port !== target.port) return false;
  return normalizeIp(rinfo.address) === normalizeIp(target.host);
}

function isLikelyUtpStateForSyn(response, sentSyn) {
  if (!response || response.version !== UTP_VERSION) return false;
  if (response.type === UTP_TYPE_RESET) return false;

  if (response.type !== UTP_TYPE_STATE) return false;
  if (response.ackNr !== sentSyn.seqNr) return false;

  const expectedConnA = (sentSyn.connectionId + 1) & 0xffff;
  return response.connectionId === expectedConnA || response.connectionId === sentSyn.connectionId;
}

class UtpSocket extends EventEmitter {
  constructor(options) {
    super();

    if (!options || typeof options.host !== 'string' || !Number.isInteger(options.port)) {
      throw new Error('UtpSocket expects { host, port }');
    }

    this.remote = {
      host: options.host,
      port: options.port,
      family: options.family || detectIpFamily(options.host),
    };

    this.connectTimeoutMs = Number.isInteger(options.connectTimeoutMs) && options.connectTimeoutMs > 0
      ? options.connectTimeoutMs
      : 3000;
    this.retransmitTimeoutMs = Number.isInteger(options.retransmitTimeoutMs) && options.retransmitTimeoutMs > 0
      ? options.retransmitTimeoutMs
      : 900;
    this.maxRetransmits = Number.isInteger(options.maxRetransmits) && options.maxRetransmits > 0
      ? options.maxRetransmits
      : 8;
    this.maxPayloadBytes = Number.isInteger(options.maxPayloadBytes) && options.maxPayloadBytes > 0
      ? options.maxPayloadBytes
      : 1200;
    this.maxInFlight = Number.isInteger(options.maxInFlight) && options.maxInFlight > 0
      ? options.maxInFlight
      : 24;
    this.maxOutOfOrder = Number.isInteger(options.maxOutOfOrder) && options.maxOutOfOrder > 0
      ? options.maxOutOfOrder
      : 48;

    this.socket = null;
    this.bound = false;
    this.connected = false;
    this.destroyed = false;
    this.remoteEnded = false;

    this.synConnectionId = crypto.randomBytes(2).readUInt16BE(0);
    this.recvConnectionId = this.synConnectionId;
    this.sendConnectionId = (this.synConnectionId + 1) & 0xffff;

    this.synSeq = crypto.randomBytes(2).readUInt16BE(0);
    this.nextSeq = (this.synSeq + 1) & 0xffff;
    this.lastAckedSeq = this.synSeq;

    this.recvSeq = 0;
    this.recvSeqInitialized = false;

    this.pendingChunks = [];
    this.inFlight = new Map();
    this.inFlightOrder = [];

    this.outOfOrder = new Map();

    this.timeoutMs = 0;
    this.inactivityTimer = null;

    this.handshakeTimer = null;
    this.handshakeResolve = null;
    this.handshakeReject = null;
    this.connectPromise = null;

    this.closedEmitted = false;
  }

  setNoDelay() {
    // uTP is message-oriented over UDP. No Nagle equivalent to toggle.
  }

  setTimeout(timeoutMs, callback) {
    if (typeof callback === 'function') {
      this.on('timeout', callback);
    }

    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      this.timeoutMs = 0;
      if (this.inactivityTimer) {
        clearTimeout(this.inactivityTimer);
        this.inactivityTimer = null;
      }
      return;
    }

    this.timeoutMs = timeoutMs;
    this.refreshInactivityTimer();
  }

  refreshInactivityTimer() {
    if (this.timeoutMs <= 0 || this.destroyed) return;

    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
    }

    this.inactivityTimer = setTimeout(() => {
      this.emit('timeout');
    }, this.timeoutMs);
  }

  write(buffer, callback) {
    if (this.destroyed) {
      throw new Error(`uTP socket closed ${this.remote.host}:${this.remote.port}`);
    }

    const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (payload.length === 0) {
      if (typeof callback === 'function') process.nextTick(callback);
      return true;
    }

    for (let offset = 0; offset < payload.length; offset += this.maxPayloadBytes) {
      const end = Math.min(payload.length, offset + this.maxPayloadBytes);
      this.pendingChunks.push(payload.subarray(offset, end));
    }

    if (typeof callback === 'function') {
      process.nextTick(callback);
    }

    this.flushWrites();
    return true;
  }

  destroy(error) {
    if (this.destroyed) return;

    if (this.connected) {
      const packet = buildPacket(
        UTP_TYPE_RESET,
        this.sendConnectionId,
        currentSeq(this.nextSeq),
        this.recvSeqInitialized ? this.recvSeq : 0
      );
      this.sendRaw(packet);
    }

    this.shutdown(error || null);
  }

  async connect() {
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.openAndHandshake();
    return this.connectPromise;
  }

  async openAndHandshake() {
    try {
      const socketType = this.remote.family === 'ipv6' ? 'udp6' : 'udp4';
      const bindHost = this.remote.family === 'ipv6' ? '::' : '0.0.0.0';

      this.socket = dgram.createSocket(socketType);
      this.socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
      this.socket.on('error', (err) => this.fail(err));
      this.socket.on('close', () => this.onSocketClose());

      await new Promise((resolve, reject) => {
        const onListening = () => {
          this.socket.off('error', onError);
          this.bound = true;
          resolve();
        };
        const onError = (err) => {
          this.socket.off('listening', onListening);
          reject(err);
        };

        this.socket.once('listening', onListening);
        this.socket.once('error', onError);
        this.socket.bind(0, bindHost);
      });

      const synPacket = buildPacket(UTP_TYPE_SYN, this.synConnectionId, this.synSeq, 0);
      this.sendRaw(synPacket);

      await new Promise((resolve, reject) => {
        this.handshakeResolve = resolve;
        this.handshakeReject = reject;

        this.handshakeTimer = setTimeout(() => {
          this.handshakeTimer = null;
          this.handshakeResolve = null;
          this.handshakeReject = null;
          reject(new Error(`uTP connect timeout ${this.remote.host}:${this.remote.port}`));
        }, this.connectTimeoutMs);
      });

      this.connected = true;
      this.emit('connect');
      this.flushWrites();
      this.refreshInactivityTimer();

      return this;
    } catch (err) {
      this.shutdown(err);
      throw err;
    }
  }

  onSocketClose() {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit('close');
  }

  fail(err) {
    if (this.destroyed) return;
    this.shutdown(err || new Error(`uTP socket failed ${this.remote.host}:${this.remote.port}`));
  }

  shutdown(err) {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }

    if (this.handshakeReject) {
      this.handshakeReject(err || new Error(`uTP socket closed ${this.remote.host}:${this.remote.port}`));
      this.handshakeResolve = null;
      this.handshakeReject = null;
    }

    for (const item of this.inFlight.values()) {
      clearTimeout(item.timer);
    }
    this.inFlight.clear();
    this.inFlightOrder = [];
    this.pendingChunks = [];
    this.outOfOrder.clear();

    if (err && this.listenerCount('error') > 0) {
      this.emit('error', err);
    }

    if (this.socket && this.bound) {
      this.socket.close();
    } else {
      this.onSocketClose();
    }
  }

  sendRaw(packet) {
    if (!this.socket || this.destroyed) return;

    this.socket.send(packet, this.remote.port, this.remote.host, (err) => {
      if (!err) return;
      this.fail(err);
    });

    this.refreshInactivityTimer();
  }

  onMessage(msg, rinfo) {
    if (this.destroyed) return;
    if (!isSameRemote(rinfo, this.remote)) return;

    let packet;
    try {
      packet = parsePacket(msg);
    } catch (_) {
      return;
    }

    if (packet.version !== UTP_VERSION) return;
    this.refreshInactivityTimer();

    if (!this.connected) {
      this.handleHandshakePacket(packet);
      return;
    }

    if (packet.type === UTP_TYPE_RESET) {
      this.fail(new Error(`uTP reset from ${this.remote.host}:${this.remote.port}`));
      return;
    }

    this.handleAck(packet.ackNr);

    if (packet.type === UTP_TYPE_STATE) {
      return;
    }

    if (packet.type === UTP_TYPE_DATA) {
      this.handleDataPacket(packet);
      return;
    }

    if (packet.type === UTP_TYPE_FIN) {
      this.handleFinPacket(packet);
    }
  }

  handleHandshakePacket(packet) {
    if (packet.type === UTP_TYPE_RESET) {
      this.fail(new Error(`uTP reset during connect ${this.remote.host}:${this.remote.port}`));
      return;
    }

    if (!isLikelyUtpStateForSyn(packet, {
      connectionId: this.synConnectionId,
      seqNr: this.synSeq,
    })) {
      return;
    }

    this.recvConnectionId = packet.connectionId;
    this.recvSeq = packet.seqNr;
    this.recvSeqInitialized = true;
    this.lastAckedSeq = this.synSeq;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }

    if (this.handshakeResolve) {
      this.handshakeResolve();
      this.handshakeResolve = null;
      this.handshakeReject = null;
    }
  }

  isExpectedConnection(packet) {
    return packet.connectionId === this.recvConnectionId
      || packet.connectionId === this.synConnectionId
      || packet.connectionId === this.sendConnectionId;
  }

  handleDataPacket(packet) {
    if (!this.isExpectedConnection(packet)) return;

    const expectedSeq = this.recvSeqInitialized ? incSeq(this.recvSeq) : packet.seqNr;
    if (packet.seqNr === expectedSeq) {
      this.recvSeq = packet.seqNr;
      this.recvSeqInitialized = true;

      if (packet.payload.length > 0) {
        this.emit('data', Buffer.from(packet.payload));
      }

      this.flushOutOfOrder();
      this.sendStateAck();
      return;
    }

    if (seqGreater(packet.seqNr, this.recvSeq)) {
      if (this.outOfOrder.size < this.maxOutOfOrder && !this.outOfOrder.has(packet.seqNr)) {
        this.outOfOrder.set(packet.seqNr, Buffer.from(packet.payload));
      }
    }

    this.sendStateAck();
  }

  flushOutOfOrder() {
    if (!this.recvSeqInitialized) return;

    while (true) {
      const expected = incSeq(this.recvSeq);
      const payload = this.outOfOrder.get(expected);
      if (!payload) break;

      this.outOfOrder.delete(expected);
      this.recvSeq = expected;
      if (payload.length > 0) {
        this.emit('data', payload);
      }
    }
  }

  handleFinPacket(packet) {
    if (!this.isExpectedConnection(packet)) return;

    const expectedSeq = this.recvSeqInitialized ? incSeq(this.recvSeq) : packet.seqNr;
    if (packet.seqNr === expectedSeq) {
      this.recvSeq = packet.seqNr;
      this.recvSeqInitialized = true;
    }

    this.sendStateAck();
    this.remoteEnded = true;
    this.emit('end');
    this.shutdown(null);
  }

  handleAck(ackNr) {
    if (ackNr === this.lastAckedSeq) {
      this.flushWrites();
      return;
    }

    if (!seqGreater(ackNr, this.lastAckedSeq)) {
      return;
    }

    const keepOrder = [];

    for (const seq of this.inFlightOrder) {
      if (!seqInRange(this.lastAckedSeq, ackNr, seq)) {
        keepOrder.push(seq);
        continue;
      }

      const item = this.inFlight.get(seq);
      if (!item) continue;
      clearTimeout(item.timer);
      this.inFlight.delete(seq);
    }

    this.inFlightOrder = keepOrder;
    this.lastAckedSeq = ackNr;
    this.flushWrites();
  }

  flushWrites() {
    if (!this.connected || this.destroyed || this.remoteEnded) return;

    while (this.pendingChunks.length > 0 && this.inFlightOrder.length < this.maxInFlight) {
      const payload = this.pendingChunks.shift();
      const seqNr = this.nextSeq;
      this.nextSeq = incSeq(this.nextSeq);

      const packet = buildPacket(
        UTP_TYPE_DATA,
        this.sendConnectionId,
        seqNr,
        this.recvSeqInitialized ? this.recvSeq : 0,
        payload
      );

      this.sendRaw(packet);

      const scheduleRetry = () => {
        const item = this.inFlight.get(seqNr);
        if (!item || this.destroyed) return;

        if (item.attempts >= this.maxRetransmits) {
          this.fail(new Error(`uTP retransmit exhausted ${this.remote.host}:${this.remote.port}`));
          return;
        }

        item.attempts += 1;

        item.packet.writeUInt32BE(nowMicros(), 4);
        item.packet.writeUInt16BE(this.recvSeqInitialized ? this.recvSeq : 0, 18);
        this.sendRaw(item.packet);

        item.timer = setTimeout(scheduleRetry, this.retransmitTimeoutMs);
      };

      const retryTimer = setTimeout(scheduleRetry, this.retransmitTimeoutMs);
      this.inFlight.set(seqNr, {
        packet,
        attempts: 1,
        timer: retryTimer,
      });
      this.inFlightOrder.push(seqNr);
    }
  }

  sendStateAck() {
    if (!this.connected || this.destroyed) return;

    const packet = buildPacket(
      UTP_TYPE_STATE,
      this.sendConnectionId,
      currentSeq(this.nextSeq),
      this.recvSeqInitialized ? this.recvSeq : 0
    );

    this.sendRaw(packet);
  }
}

async function createUtpConnection(peer, options = {}) {
  if (!peer || typeof peer.ip !== 'string' || !Number.isInteger(peer.port)) {
    throw new Error('createUtpConnection expects { ip, port }');
  }

  const family = peer.family || detectIpFamily(peer.ip);
  const socket = new UtpSocket({
    host: peer.ip,
    port: peer.port,
    family,
    connectTimeoutMs: options.connectTimeoutMs,
    retransmitTimeoutMs: options.retransmitTimeoutMs,
    maxRetransmits: options.maxRetransmits,
    maxPayloadBytes: options.maxPayloadBytes,
    maxInFlight: options.maxInFlight,
    maxOutOfOrder: options.maxOutOfOrder,
  });

  await socket.connect();
  return socket;
}

async function waitForListening(socket, family) {
  if (socket.address && socket.address().port) {
    return;
  }

  const bindHost = family === 'ipv6' ? '::' : '0.0.0.0';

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
    socket.bind(0, bindHost);
  });
}

async function probeUtpConnectivity(peer, options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 2000;
  const retries = Number.isInteger(options.retries) && options.retries > 0 ? options.retries : 2;

  if (!peer || typeof peer.ip !== 'string' || !Number.isInteger(peer.port)) {
    throw new Error('probeUtpConnectivity expects { ip, port }');
  }

  const family = peer.family || detectIpFamily(peer.ip);
  const socketType = family === 'ipv6' ? 'udp6' : 'udp4';

  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const socket = dgram.createSocket(socketType);

    try {
      await waitForListening(socket, family);

      const connectionId = crypto.randomBytes(2).readUInt16BE(0);
      const seqNr = crypto.randomBytes(2).readUInt16BE(0);
      const synPacket = buildPacket(UTP_TYPE_SYN, connectionId, seqNr, 0);

      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`uTP probe timeout ${peer.ip}:${peer.port}`));
        }, timeoutMs);

        const onMessage = (msg, rinfo) => {
          if (!isSameRemote(rinfo, { host: peer.ip, port: peer.port })) return;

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
  createUtpConnection,
  UtpSocket,
  probeUtpConnectivity,
};
