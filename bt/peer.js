'use strict';

const net = require('net');

function bitfieldHasPiece(bitfield, index) {
  const byteIndex = Math.floor(index / 8);
  if (byteIndex < 0 || byteIndex >= bitfield.length) return false;
  const bitIndex = index % 8;
  const value = bitfield[byteIndex] || 0;
  return (value & (0x80 >> bitIndex)) !== 0;
}

function setBit(bitfield, index) {
  const byteIndex = Math.floor(index / 8);
  if (byteIndex < 0 || byteIndex >= bitfield.length) return;
  const bitIndex = index % 8;
  bitfield[byteIndex] |= (0x80 >> bitIndex);
}

function buildHandshake(infoHash, peerId) {
  const protocol = Buffer.from('BitTorrent protocol', 'utf8');
  const handshake = Buffer.alloc(49 + protocol.length);
  handshake.writeUInt8(protocol.length, 0);
  protocol.copy(handshake, 1);
  // reserved bytes are zero by default
  infoHash.copy(handshake, 1 + protocol.length + 8);
  peerId.copy(handshake, 1 + protocol.length + 8 + 20);
  return handshake;
}

function buildMessage(id, payload = Buffer.alloc(0)) {
  const length = 1 + payload.length;
  const msg = Buffer.alloc(4 + length);
  msg.writeUInt32BE(length, 0);
  msg.writeUInt8(id, 4);
  payload.copy(msg, 5);
  return msg;
}

class PeerClient {
  constructor(peer, options) {
    this.peer = peer;
    this.options = {
      pieceCount: options.pieceCount,
      infoHash: options.infoHash,
      peerId: options.peerId,
      timeoutMs: options.timeoutMs || 10000,
    };

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.handshakeReceived = false;

    this.choked = true;
    this.bitfield = Buffer.alloc(Math.ceil(this.options.pieceCount / 8));
    this.bitfieldSeen = false;

    this.pendingBlocks = new Map();
    this.pendingUnchoke = [];

    this.connectPromise = null;
    this.connectResolve = null;
    this.connectReject = null;

    this.closed = false;
  }

  async connect() {
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;

      const socket = net.createConnection({
        host: this.peer.ip,
        port: this.peer.port,
      });

      this.socket = socket;
      socket.setTimeout(this.options.timeoutMs);

      socket.on('connect', () => {
        socket.write(buildHandshake(this.options.infoHash, this.options.peerId));
      });

      socket.on('data', (chunk) => {
        this.onData(chunk);
      });

      socket.on('timeout', () => {
        this.fail(new Error(`Peer timeout ${this.peer.ip}:${this.peer.port}`));
      });

      socket.on('error', (err) => {
        this.fail(err);
      });

      socket.on('close', () => {
        this.closed = true;
        this.rejectAllPending(new Error(`Peer disconnected ${this.peer.ip}:${this.peer.port}`));
      });
    });

    return this.connectPromise;
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
    }
    this.closed = true;
    this.rejectAllPending(new Error(`Peer closed ${this.peer.ip}:${this.peer.port}`));
  }

  hasPiece(index) {
    if (!this.bitfieldSeen) {
      // Some peers skip initial bitfield; optimistic fallback.
      return true;
    }
    return bitfieldHasPiece(this.bitfield, index);
  }

  sendInterested() {
    this.write(buildMessage(2));
  }

  write(buffer) {
    if (!this.socket || this.closed) {
      throw new Error(`Peer socket unavailable: ${this.peer.ip}:${this.peer.port}`);
    }
    this.socket.write(buffer);
  }

  waitForUnchoke(timeoutMs) {
    if (!this.choked) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Unchoke timeout from ${this.peer.ip}:${this.peer.port}`));
      }, timeoutMs);

      this.pendingUnchoke.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  requestBlock(index, begin, length, timeoutMs) {
    const payload = Buffer.alloc(12);
    payload.writeUInt32BE(index, 0);
    payload.writeUInt32BE(begin, 4);
    payload.writeUInt32BE(length, 8);

    const key = `${index}:${begin}`;
    if (this.pendingBlocks.has(key)) {
      throw new Error(`Duplicate block request ${key}`);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBlocks.delete(key);
        reject(new Error(`Block timeout ${key} from ${this.peer.ip}:${this.peer.port}`));
      }, timeoutMs);

      this.pendingBlocks.set(key, {
        expectedLength: length,
        resolve: (block) => {
          clearTimeout(timer);
          resolve(block);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.write(buildMessage(6, payload));
    });
  }

  async downloadPiece(index, pieceSize, options = {}) {
    const blockSize = options.blockSize || 16 * 1024;
    const timeoutMs = options.timeoutMs || this.options.timeoutMs;

    this.sendInterested();
    await this.waitForUnchoke(timeoutMs);

    const output = Buffer.alloc(pieceSize);
    for (let begin = 0; begin < pieceSize; begin += blockSize) {
      if (this.choked) {
        await this.waitForUnchoke(timeoutMs);
      }

      const requestLength = Math.min(blockSize, pieceSize - begin);
      const block = await this.requestBlock(index, begin, requestLength, timeoutMs);
      block.copy(output, begin);

      if (typeof options.onBlock === 'function') {
        options.onBlock(block.length);
      }
    }

    return output;
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    if (!this.handshakeReceived) {
      if (!this.tryParseHandshake()) {
        return;
      }
    }

    while (this.buffer.length >= 4) {
      const msgLen = this.buffer.readUInt32BE(0);
      if (this.buffer.length < 4 + msgLen) {
        return;
      }

      const packet = this.buffer.subarray(4, 4 + msgLen);
      this.buffer = this.buffer.subarray(4 + msgLen);

      if (msgLen === 0) {
        continue; // keepalive
      }

      const id = packet.readUInt8(0);
      const payload = packet.subarray(1);
      this.handleMessage(id, payload);
    }
  }

  tryParseHandshake() {
    if (this.buffer.length < 1) return false;

    const pstrlen = this.buffer.readUInt8(0);
    const handshakeLength = 49 + pstrlen;
    if (this.buffer.length < handshakeLength) {
      return false;
    }

    const packet = this.buffer.subarray(0, handshakeLength);
    this.buffer = this.buffer.subarray(handshakeLength);

    const protocol = packet.subarray(1, 1 + pstrlen).toString('utf8');
    if (protocol !== 'BitTorrent protocol') {
      this.fail(new Error(`Unexpected protocol from peer ${this.peer.ip}:${this.peer.port}`));
      return false;
    }

    const infoHash = packet.subarray(1 + pstrlen + 8, 1 + pstrlen + 8 + 20);
    if (!infoHash.equals(this.options.infoHash)) {
      this.fail(new Error(`Info hash mismatch from peer ${this.peer.ip}:${this.peer.port}`));
      return false;
    }

    this.handshakeReceived = true;
    if (this.connectResolve) {
      this.connectResolve();
      this.connectResolve = null;
      this.connectReject = null;
    }
    return true;
  }

  handleMessage(id, payload) {
    if (id === 0) {
      this.choked = true;
      return;
    }

    if (id === 1) {
      this.choked = false;
      const waiters = this.pendingUnchoke.splice(0, this.pendingUnchoke.length);
      for (const waiter of waiters) {
        waiter.resolve();
      }
      return;
    }

    if (id === 4) {
      if (payload.length >= 4) {
        const index = payload.readUInt32BE(0);
        setBit(this.bitfield, index);
        this.bitfieldSeen = true;
      }
      return;
    }

    if (id === 5) {
      const len = Math.min(payload.length, this.bitfield.length);
      payload.copy(this.bitfield, 0, 0, len);
      this.bitfieldSeen = true;
      return;
    }

    if (id === 7) {
      if (payload.length < 8) return;
      const index = payload.readUInt32BE(0);
      const begin = payload.readUInt32BE(4);
      const block = payload.subarray(8);

      const key = `${index}:${begin}`;
      const pending = this.pendingBlocks.get(key);
      if (!pending) return;

      this.pendingBlocks.delete(key);
      if (block.length !== pending.expectedLength) {
        pending.reject(new Error(`Unexpected block length for ${key}: ${block.length}`));
        return;
      }
      pending.resolve(block);
      return;
    }
  }

  rejectAllPending(err) {
    if (this.connectReject) {
      this.connectReject(err);
      this.connectResolve = null;
      this.connectReject = null;
    }

    const blocks = Array.from(this.pendingBlocks.values());
    this.pendingBlocks.clear();
    for (const pending of blocks) {
      pending.reject(err);
    }

    const waiters = this.pendingUnchoke.splice(0, this.pendingUnchoke.length);
    for (const waiter of waiters) {
      waiter.reject(err);
    }
  }

  fail(err) {
    this.rejectAllPending(err);
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.closed = true;
  }
}

module.exports = {
  PeerClient,
  buildHandshake,
  bitfieldHasPiece,
};
