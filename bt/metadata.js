'use strict';

const crypto = require('crypto');

const { PeerClient } = require('./peer');
const { dedupePeers } = require('./tracker');
const { normalizePeer, normalizeTransportList } = require('./peer_utils');

const METADATA_BLOCK_SIZE = 16 * 1024;
const DEFAULT_MAX_METADATA = 8 * 1024 * 1024;

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest();
}

function normalizeMetadataSize(value, maxMetadataSize) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value <= 0) return null;
  if (value > maxMetadataSize) return null;
  return value;
}

function formatPeerLabel(peer) {
  if (peer && peer.ip && String(peer.ip).includes(':')) {
    return `[${peer.ip}]:${peer.port}`;
  }
  return `${peer.ip}:${peer.port}`;
}

function buildTransportPlan(peer, options) {
  const modeRaw = typeof options.transportMode === 'string' ? options.transportMode.toLowerCase() : 'utp-preferred';
  const base = normalizeTransportList(peer.transports || ['tcp', 'utp'], ['tcp', 'utp']);
  const allowFallback = options.allowTransportFallback !== false;

  let planned;
  if (modeRaw === 'tcp') planned = ['tcp'];
  else if (modeRaw === 'utp') planned = ['utp'];
  else if (modeRaw === 'auto') planned = base;
  else planned = normalizeTransportList(['utp', ...base], ['utp', 'tcp']);

  if (!allowFallback && planned.length > 1) {
    return [planned[0]];
  }
  return planned;
}

async function fetchMetadataFromPeer(peer, options, transport) {
  const client = new PeerClient(peer, {
    pieceCount: 1,
    infoHash: options.infoHash,
    peerId: options.peerId,
    timeoutMs: options.timeoutMs,
    enableExtensions: true,
    transport,
    utpConnectTimeoutMs: options.utpConnectTimeoutMs,
  });

  const pexPeers = [];
  const onPexPeers = (peers) => {
    if (!Array.isArray(peers) || peers.length === 0) return;
    pexPeers.push(...peers);
    if (typeof options.onPexPeers === 'function') {
      options.onPexPeers(peers);
    }
  };

  client.on('pex', onPexPeers);

  try {
    await client.connect();

    const ext = await client.waitForExtensionHandshake(options.timeoutMs);
    if (!ext.extensions.ut_metadata) {
      throw new Error('Peer does not expose ut_metadata');
    }

    let metadataSize = normalizeMetadataSize(ext.metadataSize, options.maxMetadataSize);
    let pieceCount = metadataSize ? Math.ceil(metadataSize / METADATA_BLOCK_SIZE) : 0;
    let pieces = metadataSize ? new Array(pieceCount).fill(null) : [];

    if (!metadataSize) {
      const first = await client.requestMetadataPiece(0, options.timeoutMs);
      metadataSize = normalizeMetadataSize(first.totalSize, options.maxMetadataSize);
      if (!metadataSize) {
        throw new Error('Peer did not provide valid metadata_size');
      }

      pieceCount = Math.ceil(metadataSize / METADATA_BLOCK_SIZE);
      pieces = new Array(pieceCount).fill(null);
      pieces[first.piece] = first.data;
    }

    for (let i = 0; i < pieceCount; i += 1) {
      if (pieces[i]) continue;
      // eslint-disable-next-line no-await-in-loop
      const part = await client.requestMetadataPiece(i, options.timeoutMs);
      pieces[part.piece] = part.data;
    }

    for (let i = 0; i < pieceCount; i += 1) {
      const part = pieces[i];
      if (!Buffer.isBuffer(part)) {
        throw new Error(`Missing metadata piece ${i}`);
      }

      const expected = Math.min(METADATA_BLOCK_SIZE, metadataSize - i * METADATA_BLOCK_SIZE);
      if (part.length < expected) {
        throw new Error(`Short metadata piece ${i}: expected at least ${expected}, got ${part.length}`);
      }
      if (part.length > expected) {
        pieces[i] = part.subarray(0, expected);
      }
    }

    const infoRaw = Buffer.concat(pieces).subarray(0, metadataSize);
    if (!sha1(infoRaw).equals(options.infoHash)) {
      throw new Error('Fetched metadata infohash mismatch');
    }

      return {
        infoRaw,
        peer,
        transport: client.connectedTransport || transport,
        pexPeers: dedupePeers(pexPeers),
      };
  } finally {
    client.off('pex', onPexPeers);
    client.close();
  }
}

async function fetchMetadataFromPeers(options) {
  const peers = dedupePeers((options.peers || []).map((peer) => normalizePeer(peer, {
    source: peer && peer.source ? peer.source : '',
    transports: ['tcp', 'utp'],
  })).filter(Boolean));
  if (peers.length === 0) {
    throw new Error('No peers available for metadata fetch');
  }

  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10000;
  const maxMetadataSize = Number.isInteger(options.maxMetadataSize) && options.maxMetadataSize > 0
    ? options.maxMetadataSize
    : DEFAULT_MAX_METADATA;

  const errors = [];
  let discoveredPexPeers = [];

  for (const peer of peers) {
    const transports = buildTransportPlan(peer, options);
    for (const transport of transports) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await fetchMetadataFromPeer(peer, {
          infoHash: options.infoHash,
          peerId: options.peerId,
          timeoutMs,
          maxMetadataSize,
          onPexPeers: options.onPexPeers,
          utpConnectTimeoutMs: options.utpConnectTimeoutMs,
        }, transport);
        discoveredPexPeers = dedupePeers([...discoveredPexPeers, ...result.pexPeers]);
        return {
          infoRaw: result.infoRaw,
          peer: result.peer,
          transport: result.transport,
          pexPeers: discoveredPexPeers,
          errors,
        };
      } catch (err) {
        errors.push(`[${formatPeerLabel(peer)} transport=${transport}] ${err.message}`);
      }
    }
  }

  const failure = new Error('Unable to fetch magnet metadata from available peers');
  failure.errors = errors;
  throw failure;
}

module.exports = {
  fetchMetadataFromPeers,
  fetchMetadataFromPeer,
  METADATA_BLOCK_SIZE,
};
