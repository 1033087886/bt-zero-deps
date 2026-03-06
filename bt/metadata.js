'use strict';

const crypto = require('crypto');

const { PeerClient } = require('./peer');
const { dedupePeers } = require('./tracker');
const { normalizePeer, normalizeTransportList } = require('./peer_utils');

const METADATA_BLOCK_SIZE = 16 * 1024;
const DEFAULT_MAX_METADATA = 8 * 1024 * 1024;
const DEFAULT_METADATA_PEER_CONCURRENCY = 12;
const FAST_SKIP_FAILURE_CLASSES = new Set([
  'unsupported-ut_metadata',
  'extension-timeout',
  'connection-dropped',
]);

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest();
}

function toPositiveInt(value, fallback) {
  if (Number.isInteger(value) && value > 0) return value;
  return fallback;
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

  if (modeRaw !== 'utp' && options.preferTcpFirst && planned.includes('tcp')) {
    planned = ['tcp', ...planned.filter((item) => item !== 'tcp')];
  }

  if (!allowFallback && planned.length > 1) {
    return [planned[0]];
  }
  return planned;
}

function classifyMetadataFailure(err) {
  const message = (err && err.message ? err.message : String(err || 'Unknown error')).toLowerCase();
  if (message.includes('does not expose ut_metadata')
    || message.includes('missing ut_metadata')
    || message.includes('does not support extensions')) {
    return 'unsupported-ut_metadata';
  }
  if (message.includes('extension handshake timeout')) {
    return 'extension-timeout';
  }
  if (message.includes('peer disconnected')
    || message.includes('socket unavailable')
    || message.includes('reset')
    || message.includes('econnreset')
    || message.includes('econnrefused')
    || message.includes('etimedout')) {
    return 'connection-dropped';
  }
  if (message.includes('metadata piece timeout')) {
    return 'metadata-piece-timeout';
  }
  if (message.includes('timeout')) {
    return 'timeout';
  }
  return 'other';
}

function shouldSkipRemainingTransports(failureClass) {
  return FAST_SKIP_FAILURE_CLASSES.has(failureClass);
}

function snapshotStats(stats) {
  return {
    peersTotal: stats.peersTotal,
    peersTried: stats.peersTried,
    peersFailed: stats.peersFailed,
    peersSucceeded: stats.peersSucceeded,
    transportAttempts: stats.transportAttempts,
    transportFailures: stats.transportFailures,
    failureByClass: { ...stats.failureByClass },
    startedAt: stats.startedAt,
    elapsedMs: stats.elapsedMs,
  };
}

async function fetchMetadataFromPeer(peer, options, transport) {
  const connectTimeoutMs = toPositiveInt(options.connectTimeoutMs, options.timeoutMs);
  const extensionTimeoutMs = toPositiveInt(options.extensionTimeoutMs, connectTimeoutMs);
  const pieceTimeoutMs = toPositiveInt(options.pieceTimeoutMs, connectTimeoutMs);

  const client = new PeerClient(peer, {
    pieceCount: 1,
    infoHash: options.infoHash,
    peerId: options.peerId,
    timeoutMs: connectTimeoutMs,
    enableExtensions: true,
    transport,
    utpConnectTimeoutMs: options.utpConnectTimeoutMs,
    utpRetransmitTimeoutMs: options.utpRetransmitTimeoutMs,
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

    const ext = await client.waitForExtensionHandshake(extensionTimeoutMs);
    if (!ext.extensions.ut_metadata) {
      throw new Error('Peer does not expose ut_metadata');
    }

    let metadataSize = normalizeMetadataSize(ext.metadataSize, options.maxMetadataSize);
    let pieceCount = metadataSize ? Math.ceil(metadataSize / METADATA_BLOCK_SIZE) : 0;
    let pieces = metadataSize ? new Array(pieceCount).fill(null) : [];

    if (!metadataSize) {
      const first = await client.requestMetadataPiece(0, pieceTimeoutMs);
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
      const part = await client.requestMetadataPiece(i, pieceTimeoutMs);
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

  const timeoutMs = toPositiveInt(options.timeoutMs, 10000);
  const maxMetadataSize = toPositiveInt(options.maxMetadataSize, DEFAULT_MAX_METADATA);
  const maxPeerConcurrency = Math.min(
    peers.length,
    toPositiveInt(options.maxPeerConcurrency, DEFAULT_METADATA_PEER_CONCURRENCY)
  );

  const errors = [];
  let discoveredPexPeers = [];
  let queueIndex = 0;
  let successResult = null;
  let successPeer = null;
  let stopRequested = false;

  const stats = {
    peersTotal: peers.length,
    peersTried: 0,
    peersFailed: 0,
    peersSucceeded: 0,
    transportAttempts: 0,
    transportFailures: 0,
    failureByClass: {},
    startedAt: new Date().toISOString(),
    elapsedMs: 0,
  };

  const pullPeer = () => {
    if (queueIndex >= peers.length) return null;
    const peer = peers[queueIndex];
    queueIndex += 1;
    return peer;
  };

  const runPeerAttempt = async (peer) => {
    stats.peersTried += 1;
    if (typeof options.onPeerAttempt === 'function') {
      options.onPeerAttempt(peer, snapshotStats(stats));
    }

    const transports = buildTransportPlan(peer, options);
    let succeeded = false;

    for (const transport of transports) {
      if (stopRequested) return;
      stats.transportAttempts += 1;

      if (typeof options.onTransportAttempt === 'function') {
        options.onTransportAttempt(peer, transport, snapshotStats(stats));
      }

      try {
        const result = await fetchMetadataFromPeer(peer, {
          infoHash: options.infoHash,
          peerId: options.peerId,
          timeoutMs,
          connectTimeoutMs: options.connectTimeoutMs,
          extensionTimeoutMs: options.extensionTimeoutMs,
          pieceTimeoutMs: options.pieceTimeoutMs,
          maxMetadataSize,
          onPexPeers: options.onPexPeers,
          utpConnectTimeoutMs: options.utpConnectTimeoutMs,
          utpRetransmitTimeoutMs: options.utpRetransmitTimeoutMs,
        }, transport);

        discoveredPexPeers = dedupePeers([...discoveredPexPeers, ...result.pexPeers]);
        stats.peersSucceeded += 1;
        successResult = result;
        successPeer = peer;
        stopRequested = true;
        succeeded = true;
        break;
      } catch (err) {
        const failureClass = classifyMetadataFailure(err);
        stats.transportFailures += 1;
        stats.failureByClass[failureClass] = (stats.failureByClass[failureClass] || 0) + 1;
        errors.push(`[${formatPeerLabel(peer)} transport=${transport} class=${failureClass}] ${err.message}`);
        if (typeof options.onPeerFailure === 'function') {
          options.onPeerFailure(peer, transport, err, failureClass, snapshotStats(stats));
        }

        if (shouldSkipRemainingTransports(failureClass)) {
          break;
        }
      }
    }

    if (!succeeded) {
      stats.peersFailed += 1;
      if (typeof options.onPeerExhausted === 'function') {
        options.onPeerExhausted(peer, snapshotStats(stats));
      }
    }
  };

  const workers = [];
  for (let i = 0; i < maxPeerConcurrency; i += 1) {
    workers.push((async () => {
      while (!stopRequested) {
        const peer = pullPeer();
        if (!peer) return;
        // eslint-disable-next-line no-await-in-loop
        await runPeerAttempt(peer);
      }
    })());
  }

  await Promise.all(workers);

  stats.elapsedMs = Math.max(0, Date.now() - new Date(stats.startedAt).getTime());
  const resultStats = snapshotStats(stats);
  if (typeof options.onComplete === 'function') {
    options.onComplete(resultStats);
  }

  if (successResult) {
    return {
      infoRaw: successResult.infoRaw,
      peer: successResult.peer || successPeer,
      transport: successResult.transport,
      pexPeers: discoveredPexPeers,
      errors,
      stats: resultStats,
    };
  }

  const failure = new Error('Unable to fetch magnet metadata from available peers');
  failure.errors = errors;
  failure.stats = resultStats;
  throw failure;
}

module.exports = {
  fetchMetadataFromPeers,
  fetchMetadataFromPeer,
  METADATA_BLOCK_SIZE,
};
