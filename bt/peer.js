'use strict';

const net = require('net');
const { EventEmitter } = require('events');

const { encode, decode, decodePrefixNode } = require('./bencode');
const { parseCompactPeers, parseCompactPeers6 } = require('./tracker');
const { createUtpConnection } = require('./utp');
const { normalizePeer } = require('./peer_utils');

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

function setAllBits(bitfield, pieceCount) {
  bitfield.fill(0xff);
  if (!Number.isInteger(pieceCount) || pieceCount <= 0) {
    return;
  }

  const extraBits = (bitfield.length * 8) - pieceCount;
  if (extraBits <= 0) return;

  const lastIndex = bitfield.length - 1;
  const validBits = 8 - extraBits;
  bitfield[lastIndex] &= (0xff << (8 - validBits)) & 0xff;
}

function countSetPieces(bitfield, pieceCount) {
  let count = 0;
  for (let i = 0; i < pieceCount; i += 1) {
    if (bitfieldHasPiece(bitfield, i)) {
      count += 1;
    }
  }
  return count;
}

function buildHandshake(infoHash, peerId, options = {}) {
  const protocol = Buffer.from('BitTorrent protocol', 'utf8');
  const handshake = Buffer.alloc(49 + protocol.length);
  handshake.writeUInt8(protocol.length, 0);
  protocol.copy(handshake, 1);

  if (options.enableExtensions !== false) {
    const reservedOffset = 1 + protocol.length;
    handshake[reservedOffset + 5] |= 0x10;
  }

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

function buildExtendedMessage(extendedId, payload = Buffer.alloc(0)) {
  const body = Buffer.alloc(1 + payload.length);
  body.writeUInt8(extendedId, 0);
  payload.copy(body, 1);
  return buildMessage(20, body);
}

function normalizeExtensionMap(raw) {
  const output = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return output;
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 255) {
      output[key] = value;
    }
  }
  return output;
}

function formatPeerLabel(peer) {
  const ip = peer && typeof peer.ip === 'string' ? peer.ip : '';
  const port = peer && Number.isInteger(peer.port) ? peer.port : 0;
  if (ip.includes(':')) {
    return `[${ip}]:${port}`;
  }
  return `${ip}:${port}`;
}

class PeerClient extends EventEmitter {
  constructor(peer, options) {
    super();

    const normalizedPeer = normalizePeer(peer, {
      transports: ['tcp', 'utp'],
    });
    if (!normalizedPeer) {
      throw new Error('Invalid peer object');
    }

    this.peer = normalizedPeer;
    const requestedTransport = typeof options.transport === 'string' ? options.transport.toLowerCase() : 'tcp';

    this.options = {
      pieceCount: Number.isInteger(options.pieceCount) && options.pieceCount > 0 ? options.pieceCount : 1,
      infoHash: options.infoHash,
      peerId: options.peerId,
      timeoutMs: options.timeoutMs || 10000,
      enableExtensions: options.enableExtensions !== false,
      transport: requestedTransport === 'utp' ? 'utp' : 'tcp',
      utpConnectTimeoutMs: Number.isInteger(options.utpConnectTimeoutMs) && options.utpConnectTimeoutMs > 0
        ? options.utpConnectTimeoutMs
        : Math.min(3000, options.timeoutMs || 10000),
      utpRetransmitTimeoutMs: Number.isInteger(options.utpRetransmitTimeoutMs) && options.utpRetransmitTimeoutMs > 0
        ? options.utpRetransmitTimeoutMs
        : 900,
      clientExtensions: options.clientExtensions || {
        ut_metadata: 2,
        ut_pex: 1,
      },
    };

    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.handshakeReceived = false;

    this.peerSupportsExtensions = false;
    this.extensionHandshakeReceived = false;
    this.sentExtensionHandshake = false;
    this.remoteExtensions = {};
    this.remoteMetadataSize = null;

    this.choked = true;
    this.bitfield = Buffer.alloc(Math.ceil(this.options.pieceCount / 8));
    this.bitfieldSeen = false;

    this.pendingBlocks = new Map();
    this.pendingUnchoke = [];
    this.pendingBitfield = [];
    this.pendingMetadata = new Map();
    this.pendingExtensionWaiters = [];

    this.connectPromise = null;
    this.connectResolve = null;
    this.connectReject = null;

    this.closed = false;
    this.connectedTransport = this.options.transport;
    this.stageState = {
      bitfieldSeenEmitted: false,
      unchokeSeenEmitted: false,
    };
  }

  async connect() {
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });

    try {
      if (this.options.transport === 'utp') {
        const socket = await createUtpConnection(this.peer, {
          connectTimeoutMs: this.options.utpConnectTimeoutMs,
          retransmitTimeoutMs: this.options.utpRetransmitTimeoutMs,
        });
        this.socket = socket;
        this.connectedTransport = 'utp';
        this.bindSocketEvents(socket);
        this.emit('transport-connected', {
          peer: this.peer,
          transport: 'utp',
        });
        this.sendPeerHandshake();
      } else {
        const socket = net.createConnection({
          host: this.peer.ip,
          port: this.peer.port,
          family: this.peer.family === 'ipv6' ? 6 : (this.peer.family === 'ipv4' ? 4 : undefined),
        });

        this.socket = socket;
        this.connectedTransport = 'tcp';
        this.bindSocketEvents(socket);

        socket.once('connect', () => {
          this.emit('transport-connected', {
            peer: this.peer,
            transport: 'tcp',
          });
          this.sendPeerHandshake();
        });
      }
    } catch (err) {
      this.fail(err);
    }

    return this.connectPromise;
  }

  bindSocketEvents(socket) {
    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    if (typeof socket.setKeepAlive === 'function') {
      socket.setKeepAlive(true, 30 * 1000);
    }
    if (typeof socket.setTimeout === 'function') {
      socket.setTimeout(this.options.timeoutMs);
    }

    socket.on('data', (chunk) => {
      this.onData(chunk);
    });

    socket.on('timeout', () => {
      this.fail(new Error(`Peer timeout ${formatPeerLabel(this.peer)}`));
    });

    socket.on('error', (err) => {
      this.fail(err);
    });

    socket.on('close', () => {
      this.closed = true;
      this.rejectAllPending(new Error(`Peer disconnected ${formatPeerLabel(this.peer)}`));
    });
  }

  sendPeerHandshake() {
    this.write(buildHandshake(this.options.infoHash, this.options.peerId, {
      enableExtensions: this.options.enableExtensions,
    }));
  }

  emitBitfieldSeen(source) {
    if (this.stageState.bitfieldSeenEmitted) return;
    this.stageState.bitfieldSeenEmitted = true;
    const waiters = this.pendingBitfield.splice(0, this.pendingBitfield.length);
    for (const waiter of waiters) {
      waiter.resolve();
    }
    this.emit('bitfield', {
      peer: this.peer,
      source,
      haveCount: countSetPieces(this.bitfield, this.options.pieceCount),
      pieceCount: this.options.pieceCount,
    });
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
    }
    this.closed = true;
    this.rejectAllPending(new Error(`Peer closed ${formatPeerLabel(this.peer)}`));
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
      throw new Error(`Peer socket unavailable: ${formatPeerLabel(this.peer)}`);
    }
    this.socket.write(buffer);
  }

  sendExtensionHandshake() {
    if (!this.options.enableExtensions) return;
    if (!this.peerSupportsExtensions) return;
    if (this.sentExtensionHandshake) return;

    const payload = encode({
      m: this.options.clientExtensions,
      reqq: 64,
      v: 'node-zero-deps-bt',
    });

    this.write(buildExtendedMessage(0, payload));
    this.sentExtensionHandshake = true;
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

  waitForBitfield(timeoutMs = this.options.timeoutMs) {
    if (this.bitfieldSeen) {
      return Promise.resolve({
        haveCount: countSetPieces(this.bitfield, this.options.pieceCount),
        pieceCount: this.options.pieceCount,
      });
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Bitfield timeout from ${this.peer.ip}:${this.peer.port}`));
      }, timeoutMs);

      this.pendingBitfield.push({
        resolve: () => {
          clearTimeout(timer);
          resolve({
            haveCount: countSetPieces(this.bitfield, this.options.pieceCount),
            pieceCount: this.options.pieceCount,
          });
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  waitForExtensionHandshake(timeoutMs = this.options.timeoutMs) {
    if (this.extensionHandshakeReceived) {
      return Promise.resolve({
        extensions: this.remoteExtensions,
        metadataSize: this.remoteMetadataSize,
      });
    }

    if (!this.handshakeReceived) {
      return Promise.reject(new Error(`Peer handshake not completed ${this.peer.ip}:${this.peer.port}`));
    }
    if (!this.options.enableExtensions) {
      return Promise.reject(new Error('Local extension protocol disabled'));
    }
    if (!this.peerSupportsExtensions) {
      return Promise.reject(new Error(`Peer does not support extensions ${this.peer.ip}:${this.peer.port}`));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Extension handshake timeout ${this.peer.ip}:${this.peer.port}`));
      }, timeoutMs);

      this.pendingExtensionWaiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.sendExtensionHandshake();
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

  requestMetadataPiece(pieceIndex, timeoutMs = this.options.timeoutMs) {
    const extId = this.remoteExtensions.ut_metadata;
    if (!extId) {
      return Promise.reject(new Error(`Peer missing ut_metadata extension ${this.peer.ip}:${this.peer.port}`));
    }

    if (this.pendingMetadata.has(pieceIndex)) {
      return Promise.reject(new Error(`Duplicate metadata request for piece ${pieceIndex}`));
    }

    const payload = encode({
      msg_type: 0,
      piece: pieceIndex,
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingMetadata.delete(pieceIndex);
        reject(new Error(`Metadata piece timeout ${pieceIndex} from ${this.peer.ip}:${this.peer.port}`));
      }, timeoutMs);

      this.pendingMetadata.set(pieceIndex, {
        resolve: (item) => {
          clearTimeout(timer);
          resolve(item);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.write(buildExtendedMessage(extId, payload));
    });
  }

  async downloadPiece(index, pieceSize, options = {}) {
    const blockSize = options.blockSize || 16 * 1024;
    const timeoutMs = options.timeoutMs || this.options.timeoutMs;
    const pipelineDepth = Number.isInteger(options.pipelineDepth) && options.pipelineDepth > 0
      ? options.pipelineDepth
      : 8;
    const blockTimeoutMs = Number.isInteger(options.blockTimeoutMs) && options.blockTimeoutMs > 0
      ? options.blockTimeoutMs
      : timeoutMs;
    const unchokeTimeoutMs = Number.isInteger(options.unchokeTimeoutMs) && options.unchokeTimeoutMs > 0
      ? options.unchokeTimeoutMs
      : timeoutMs;
    const pieceBuffer = Buffer.isBuffer(options.pieceBuffer) && options.pieceBuffer.length === pieceSize
      ? options.pieceBuffer
      : Buffer.alloc(pieceSize);
    const receivedOffsets = options.receivedBlockOffsets instanceof Set
      ? options.receivedBlockOffsets
      : new Set();
    let totalBlocks = 0;
    const missingBlocks = [];

    for (let begin = 0; begin < pieceSize; begin += blockSize) {
      const requestLength = Math.min(blockSize, pieceSize - begin);
      totalBlocks += 1;
      if (receivedOffsets.has(begin)) continue;
      missingBlocks.push({
        begin,
        length: requestLength,
      });
    }

    if (missingBlocks.length === 0) {
      return pieceBuffer;
    }

    this.sendInterested();
    await this.waitForUnchoke(unchokeTimeoutMs);

    let queued = 0;
    const inflight = new Map();

    const emitRequestState = () => {
      if (typeof options.onRequestStateChange !== 'function') return;
      options.onRequestStateChange({
        index,
        inFlight: inflight.size,
        requested: queued,
        totalMissing: missingBlocks.length,
        receivedBlocks: receivedOffsets.size,
        totalBlocks,
      });
    };

    const queueRequests = () => {
      while (queued < missingBlocks.length && inflight.size < pipelineDepth) {
        const target = missingBlocks[queued];
        queued += 1;

        const request = this.requestBlock(index, target.begin, target.length, blockTimeoutMs)
          .then((block) => ({
            ok: true,
            begin: target.begin,
            block,
          }))
          .catch((err) => ({
            ok: false,
            begin: target.begin,
            err,
          }));

        inflight.set(target.begin, request);
        emitRequestState();
      }
    };

    while (receivedOffsets.size < totalBlocks) {
      if (typeof options.shouldStop === 'function' && options.shouldStop()) {
        throw new Error('Download stopped by user');
      }

      if (this.choked) {
        // eslint-disable-next-line no-await-in-loop
        await this.waitForUnchoke(unchokeTimeoutMs);
      }

      queueRequests();
      if (inflight.size === 0) {
        if (queued >= missingBlocks.length) break;
        // eslint-disable-next-line no-continue
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const result = await Promise.race(inflight.values());
      inflight.delete(result.begin);
      emitRequestState();

      if (!result.ok) {
        const message = String(result.err && result.err.message ? result.err.message : result.err || '');
        if (typeof options.onBlockTimeout === 'function' && message.toLowerCase().includes('block timeout')) {
          options.onBlockTimeout({
            index,
            begin: result.begin,
            timeoutMs: blockTimeoutMs,
            message,
          });
        }
        throw result.err;
      }

      result.block.copy(pieceBuffer, result.begin);
      const isNewBlock = !receivedOffsets.has(result.begin);
      if (isNewBlock) {
        receivedOffsets.add(result.begin);
      }

      if (typeof options.onBlock === 'function') {
        options.onBlock(result.block.length, {
          index,
          begin: result.begin,
          isNewBlock,
        });
      }
    }

    if (receivedOffsets.size < totalBlocks) {
      throw new Error(`Piece ${index} incomplete from ${this.peer.ip}:${this.peer.port}`);
    }

    return pieceBuffer;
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

    const reserved = packet.subarray(1 + pstrlen, 1 + pstrlen + 8);
    this.peerSupportsExtensions = (reserved[5] & 0x10) !== 0;

    const infoHash = packet.subarray(1 + pstrlen + 8, 1 + pstrlen + 8 + 20);
    if (!infoHash.equals(this.options.infoHash)) {
      this.fail(new Error(`Info hash mismatch from peer ${this.peer.ip}:${this.peer.port}`));
      return false;
    }

    this.handshakeReceived = true;
    this.emit('bt-handshake', {
      peer: this.peer,
      transport: this.connectedTransport,
      peerSupportsExtensions: this.peerSupportsExtensions,
    });
    if (this.peerSupportsExtensions) {
      this.sendExtensionHandshake();
    }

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
      const wasChoked = this.choked;
      this.choked = false;
      if (wasChoked && !this.stageState.unchokeSeenEmitted) {
        this.stageState.unchokeSeenEmitted = true;
        this.emit('unchoke', {
          peer: this.peer,
          transport: this.connectedTransport,
        });
      }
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
        this.emitBitfieldSeen('have');
      }
      return;
    }

    if (id === 5) {
      const len = Math.min(payload.length, this.bitfield.length);
      payload.copy(this.bitfield, 0, 0, len);
      this.bitfieldSeen = true;
      this.emitBitfieldSeen('bitfield');
      return;
    }

    if (id === 14) {
      setAllBits(this.bitfield, this.options.pieceCount);
      this.bitfieldSeen = true;
      this.emitBitfieldSeen('have_all');
      return;
    }

    if (id === 15) {
      this.bitfield.fill(0);
      this.bitfieldSeen = true;
      this.emitBitfieldSeen('have_none');
      return;
    }

    if (id === 16) {
      if (payload.length < 12) return;
      const index = payload.readUInt32BE(0);
      const begin = payload.readUInt32BE(4);
      const length = payload.readUInt32BE(8);
      const key = `${index}:${begin}`;
      const pending = this.pendingBlocks.get(key);
      if (!pending) return;

      this.pendingBlocks.delete(key);
      pending.reject(new Error(`Block rejected ${key} from ${this.peer.ip}:${this.peer.port}`));
      this.emit('block-rejected', {
        peer: this.peer,
        transport: this.connectedTransport,
        index,
        begin,
        length,
      });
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
      this.emit('block', {
        peer: this.peer,
        transport: this.connectedTransport,
        index,
        begin,
        length: block.length,
      });
      pending.resolve(block);
      return;
    }

    if (id === 20) {
      this.handleExtendedMessage(payload);
    }
  }

  handleExtendedMessage(payload) {
    if (!payload || payload.length < 1) return;

    const extId = payload.readUInt8(0);
    const extPayload = payload.subarray(1);

    if (extId === 0) {
      this.handleExtensionHandshake(extPayload);
      return;
    }

    if (this.remoteExtensions.ut_metadata && extId === this.remoteExtensions.ut_metadata) {
      this.handleMetadataMessage(extPayload);
      return;
    }

    if (this.remoteExtensions.ut_pex && extId === this.remoteExtensions.ut_pex) {
      this.handlePexMessage(extPayload);
      return;
    }

    this.emit('extended-message', {
      extId,
      payload: extPayload,
    });
  }

  handleExtensionHandshake(payload) {
    let data;
    try {
      data = decode(payload);
    } catch (_) {
      return;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return;
    }

    this.remoteExtensions = normalizeExtensionMap(data.m);
    if (typeof data.metadata_size === 'number' && Number.isInteger(data.metadata_size) && data.metadata_size > 0) {
      this.remoteMetadataSize = data.metadata_size;
    }

    this.extensionHandshakeReceived = true;

    const extensionInfo = {
      extensions: this.remoteExtensions,
      metadataSize: this.remoteMetadataSize,
    };

    const waiters = this.pendingExtensionWaiters.splice(0, this.pendingExtensionWaiters.length);
    for (const waiter of waiters) {
      waiter.resolve(extensionInfo);
    }

    this.emit('extension-handshake', extensionInfo);
  }

  handleMetadataMessage(payload) {
    let headerNode;
    let offset;

    try {
      const decoded = decodePrefixNode(payload);
      headerNode = decoded.node;
      offset = decoded.offset;
    } catch (_) {
      return;
    }

    if (!headerNode || headerNode.type !== 'dict') return;
    const header = headerNode.value;

    const msgType = header.msg_type;
    const piece = header.piece;
    const totalSize = typeof header.total_size === 'number' ? header.total_size : this.remoteMetadataSize;

    if (typeof totalSize === 'number' && Number.isInteger(totalSize) && totalSize > 0) {
      this.remoteMetadataSize = totalSize;
    }

    if (typeof piece !== 'number' || !Number.isInteger(piece) || piece < 0) {
      return;
    }

    const pending = this.pendingMetadata.get(piece);
    if (!pending) return;

    if (msgType === 1) {
      this.pendingMetadata.delete(piece);
      pending.resolve({
        piece,
        totalSize: this.remoteMetadataSize,
        data: payload.subarray(offset),
      });
      return;
    }

    if (msgType === 2) {
      this.pendingMetadata.delete(piece);
      pending.reject(new Error(`Peer rejected metadata piece ${piece}`));
    }
  }

  handlePexMessage(payload) {
    let data;
    try {
      data = decode(payload);
    } catch (_) {
      return;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) return;

    const peers = [
      ...parseCompactPeers(data.added, {
        source: 'pex',
        family: 'ipv4',
        flags: data['added.f'],
        transports: ['tcp', 'utp'],
      }),
      ...parseCompactPeers6(data.added6, {
        source: 'pex',
        family: 'ipv6',
        flags: data['added6.f'],
        transports: ['tcp', 'utp'],
      }),
    ];

    if (peers.length > 0) {
      this.emit('pex', peers);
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

    const bitfieldWaiters = this.pendingBitfield.splice(0, this.pendingBitfield.length);
    for (const waiter of bitfieldWaiters) {
      waiter.reject(err);
    }

    const metadata = Array.from(this.pendingMetadata.values());
    this.pendingMetadata.clear();
    for (const pending of metadata) {
      pending.reject(err);
    }

    const extensionWaiters = this.pendingExtensionWaiters.splice(0, this.pendingExtensionWaiters.length);
    for (const waiter of extensionWaiters) {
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
