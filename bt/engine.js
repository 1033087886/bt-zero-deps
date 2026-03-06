'use strict';

const crypto = require('crypto');
const path = require('path');

const { parseTorrentFile, parseTorrentBuffer, parseInfoDictBuffer } = require('./torrent');
const { TorrentStorage } = require('./storage');
const { ProgressStore, defaultProgressPath } = require('./progress');
const { announceTrackers, dedupePeers } = require('./tracker');
const { PeerClient } = require('./peer');
const { parseMagnetURI } = require('./magnet');
const { fetchMetadataFromPeers } = require('./metadata');
const { DhtClient } = require('./dht');
const { probeUtpConnectivity } = require('./utp');
const { normalizePeer, normalizeTransportList } = require('./peer_utils');

const TRACKER_PEER_BOOTSTRAP_THRESHOLD = 5;

class StopRequestedError extends Error {
  constructor() {
    super('Download stopped by user');
    this.name = 'StopRequestedError';
  }
}

function isStopRequestedError(err) {
  return err && err.name === 'StopRequestedError';
}

function throwIfStopped(options) {
  if (typeof options.shouldStop === 'function' && options.shouldStop()) {
    throw new StopRequestedError();
  }
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest();
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  const text = value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value).toString();
  return `${text}${units[unit]}`;
}

function generatePeerId() {
  const prefix = '-ND0002-';
  const tail = crypto.randomBytes(12).toString('hex').slice(0, 12);
  const peerId = Buffer.from(`${prefix}${tail}`, 'ascii');
  if (peerId.length !== 20) {
    throw new Error('Generated peer_id is not 20 bytes');
  }
  return peerId;
}

function countCompleted(completed) {
  let count = 0;
  for (const done of completed) {
    if (done) count += 1;
  }
  return count;
}

function pickNextPiece(completed, reservedPieces, peer, pieceCount) {
  for (let i = 0; i < pieceCount; i += 1) {
    if (completed[i]) continue;
    if (reservedPieces && reservedPieces.has(i)) continue;
    if (!peer.hasPiece(i)) continue;
    return i;
  }
  return -1;
}

function formatPeerLabel(peer) {
  if (!peer) return '(unknown-peer)';
  if (peer.ip && String(peer.ip).includes(':')) {
    return `[${peer.ip}]:${peer.port}`;
  }
  return `${peer.ip}:${peer.port}`;
}

function formatStageLine(stageName, peer, details = {}) {
  const parts = [`[stage] ${stageName}`];
  if (peer) {
    parts.push(`peer=${formatPeerLabel(peer)}`);
  }

  for (const key of Object.keys(details)) {
    const value = details[key];
    if (value === null || value === undefined || value === '') continue;
    parts.push(`${key}=${value}`);
  }

  return parts.join(' ');
}

function bumpCounter(map, key) {
  const label = key && typeof key === 'string' ? key : 'unknown';
  map[label] = (map[label] || 0) + 1;
}

function normalizePeerSet(peers, defaultSource) {
  const output = [];
  for (const item of peers || []) {
    const peer = normalizePeer(item, {
      source: defaultSource || '',
      transports: ['tcp', 'utp'],
    });
    if (!peer) continue;
    output.push(peer);
  }
  return dedupePeers(output);
}

function summarizePeersBy(peers, keySelector) {
  const counts = {};
  for (const peer of peers || []) {
    const key = keySelector(peer);
    bumpCounter(counts, key);
  }
  return counts;
}

function buildTransportPlan(peer, options, runtimeHints = {}) {
  const modeRaw = typeof options.transportMode === 'string' ? options.transportMode.toLowerCase() : 'utp-preferred';
  const base = normalizeTransportList(peer.transports || ['tcp', 'utp'], ['tcp', 'utp']);
  const allowFallback = options.allowTransportFallback !== false;

  let planned;
  if (modeRaw === 'tcp') planned = ['tcp'];
  else if (modeRaw === 'utp') planned = ['utp'];
  else if (modeRaw === 'auto') planned = base;
  else planned = normalizeTransportList(['utp', ...base], ['utp', 'tcp']);

  if (modeRaw !== 'utp' && runtimeHints.disableUtp) {
    planned = planned.filter((item) => item !== 'utp');
  }

  if (modeRaw !== 'utp' && runtimeHints.preferTcpFirst && planned.includes('tcp')) {
    planned = ['tcp', ...planned.filter((item) => item !== 'tcp')];
  }

  if (!allowFallback && planned.length > 1) {
    planned = [planned[0]];
  }

  if (planned.length === 0) {
    planned = [modeRaw === 'utp' ? 'utp' : 'tcp'];
  }

  return planned;
}

function makeLogger(options) {
  return {
    log: (line) => {
      if (typeof options.onLog === 'function') {
        options.onLog(String(line));
      }
    },
    event: (type, payload = {}) => {
      if (typeof options.onEvent === 'function') {
        options.onEvent({ type, ...payload });
      }
    },
  };
}

function statusSnapshot(meta, state, completed, progressPath, outDir, extra = {}) {
  const now = Date.now();
  const elapsedSec = Math.max(1, (now - state.startTimeMs) / 1000);
  const speed = state.receivedBytes / elapsedSec;
  const visibleDone = meta
    ? Math.min(meta.totalLength, state.verifiedBytes + state.inflightBytes)
    : 0;
  const percent = meta && meta.totalLength > 0 ? (visibleDone / meta.totalLength) * 100 : 0;

  return {
    phase: state.phase,
    round: state.round,
    torrentName: meta ? meta.name : state.torrentName || '',
    infoHashHex: meta ? meta.infoHashHex : state.infoHashHex || '',
    totalLength: meta ? meta.totalLength : 0,
    pieceCount: meta ? meta.pieceCount : 0,
    pieceLength: meta ? meta.pieceLength : 0,
    completedPieces: completed ? countCompleted(completed) : 0,
    verifiedBytes: state.verifiedBytes,
    inflightBytes: state.inflightBytes,
    visibleDone,
    percent,
    speedBytes: speed,
    peersTried: state.peersTried,
    peersSucceeded: state.peersSucceeded,
    peersKnown: state.peersKnown,
    peersFromDht: state.peersFromDht,
    peersFromPex: state.peersFromPex,
    utpProbed: state.utpProbed,
    utpReachable: state.utpReachable,
    utpFailures: state.utpFailures,
    utpSuccesses: state.utpSuccesses,
    preferTcpFallback: state.preferTcpFallback === true,
    disableUtpTemporarily: state.disableUtpTemporarily === true,
    transportMode: state.transportMode,
    currentTransport: state.currentTransport || '',
    currentPeer: state.currentPeer || null,
    lastSuccessfulPeer: state.lastSuccessfulPeer || null,
    peerInventoryBySource: state.peerInventoryBySource || {},
    peerInventoryByFamily: state.peerInventoryByFamily || {},
    peerAttemptsBySource: state.peerAttemptsBySource || {},
    peerAttemptsByFamily: state.peerAttemptsByFamily || {},
    transportAttempts: state.transportAttempts || {},
    transportSuccess: state.transportSuccess || {},
    currentPiece: state.currentPiece,
    outputDir: outDir ? path.resolve(outDir) : '',
    progressPath,
    error: state.error || '',
    ...extra,
    updatedAt: new Date(now).toISOString(),
  };
}

async function verifyResumedPieces(meta, storage, completed) {
  let verifiedBytes = 0;

  for (let i = 0; i < completed.length; i += 1) {
    if (!completed[i]) continue;

    try {
      // eslint-disable-next-line no-await-in-loop
      const piece = await storage.readPiece(i);
      const ok = sha1(piece).equals(meta.pieceHashes[i]);
      if (!ok) {
        completed[i] = false;
        continue;
      }
      verifiedBytes += piece.length;
    } catch (_) {
      completed[i] = false;
    }
  }

  return verifiedBytes;
}

async function announceForPeers(trackers, params, timeoutMs) {
  if (!Array.isArray(trackers) || trackers.length === 0) {
    return {
      peers: [],
      results: [],
    };
  }

  return announceTrackers(trackers, params, timeoutMs);
}

async function collectDhtPeers(infoHash, options) {
  const dht = new DhtClient({
    timeoutMs: options.timeoutMs,
    maxQueries: options.maxDhtQueries,
    maxPeers: options.maxDhtPeers,
  });

  return dht.getPeers(infoHash, {
    timeoutMs: options.timeoutMs,
    maxQueries: options.maxDhtQueries,
    maxPeers: options.maxDhtPeers,
  });
}

async function resolveMetadataFromMagnet(options, peerId, logger, state) {
  const magnet = parseMagnetURI(options.magnetURI);
  state.phase = 'metadata';
  state.infoHashHex = magnet.infoHashHex;
  state.torrentName = magnet.displayName || '(magnet)';

  logger.log(`Magnet infohash: ${magnet.infoHashHex}`);
  logger.event('metadata-started', {
    infoHashHex: magnet.infoHashHex,
    trackers: magnet.trackers,
  });

  throwIfStopped(options);

  const trackerParams = {
    infoHash: magnet.infoHash,
    peerId,
    port: options.port,
    uploaded: 0,
    downloaded: 0,
    left: 0,
    event: 'started',
  };

  let trackerPeers = [];
  let trackerResults = [];
  if (magnet.trackers.length > 0) {
    const announced = await announceForPeers(magnet.trackers, trackerParams, options.timeoutMs);
    trackerPeers = announced.peers;
    trackerResults = announced.results;

    for (const item of trackerResults) {
      if (item.ok) logger.log(`[tracker] ok ${item.tracker} peers=${item.peerCount}`);
      else logger.log(`[tracker] fail ${item.tracker} ${item.error}`);
    }
  }

  let dhtPeers = [];
  if (options.enableDht !== false) {
    try {
      const dhtResult = await collectDhtPeers(magnet.infoHash, options);
      dhtPeers = dhtResult.peers;
      logger.log(`[dht] queried=${dhtResult.queriedCount} peers=${dhtPeers.length}`);
    } catch (err) {
      logger.log(`[dht] metadata lookup failed: ${err.message}`);
    }
  }

  let candidatePeers = dedupePeers([
    ...normalizePeerSet(options.peers || [], 'manual'),
    ...normalizePeerSet(magnet.peerHints, 'magnet'),
    ...normalizePeerSet(trackerPeers, 'tracker'),
    ...normalizePeerSet(dhtPeers, 'dht'),
  ]);

  logger.log(`[metadata] candidate peers=${candidatePeers.length}`);

  const metadataErrors = [];
  let finalInfoRaw = null;
  let metadataSourcePeer = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    throwIfStopped(options);

    if (candidatePeers.length === 0) {
      break;
    }

    try {
      // eslint-disable-next-line no-await-in-loop
      const metadata = await fetchMetadataFromPeers({
        infoHash: magnet.infoHash,
        peerId,
        peers: candidatePeers,
        timeoutMs: options.timeoutMs,
        transportMode: options.transportMode,
        allowTransportFallback: options.allowTransportFallback,
        utpConnectTimeoutMs: options.utpConnectTimeoutMs,
        onPexPeers: (peers) => {
          candidatePeers = dedupePeers([
            ...candidatePeers,
            ...normalizePeerSet(peers, 'pex'),
          ]);
        },
      });

      finalInfoRaw = metadata.infoRaw;
      metadataSourcePeer = metadata.peer;
      candidatePeers = dedupePeers([
        ...candidatePeers,
        ...normalizePeerSet(metadata.pexPeers || [], 'pex'),
      ]);
      metadataErrors.push(...metadata.errors);
      break;
    } catch (err) {
      metadataErrors.push(...(Array.isArray(err.errors) ? err.errors : [err.message]));

      if (attempt < 2 && options.enableDht !== false) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const retryDht = await collectDhtPeers(magnet.infoHash, options);
          candidatePeers = dedupePeers([
            ...candidatePeers,
            ...normalizePeerSet(retryDht.peers, 'dht'),
          ]);
          logger.log(`[dht] metadata retry peers=${retryDht.peers.length}`);
        } catch (retryErr) {
          metadataErrors.push(`dht-retry: ${retryErr.message}`);
        }
      }
    }
  }

  if (!finalInfoRaw) {
    const error = new Error('Failed to fetch magnet metadata');
    error.details = metadataErrors;
    throw error;
  }

  const meta = parseInfoDictBuffer(finalInfoRaw, {
    trackers: magnet.trackers,
  });

  logger.log(`[metadata] fetched from ${formatPeerLabel(metadataSourcePeer)}`);
  logger.event('metadata-ready', {
    infoHashHex: meta.infoHashHex,
    name: meta.name,
    totalLength: meta.totalLength,
    pieceCount: meta.pieceCount,
  });

  return {
    meta,
    initialPeers: candidatePeers,
    trackerResults,
    magnet,
  };
}

async function resolveTorrentMeta(options, peerId, logger, state) {
  if (options.torrentPath) {
    const meta = parseTorrentFile(options.torrentPath);
    state.infoHashHex = meta.infoHashHex;
    state.torrentName = meta.name;
    return {
      meta,
      initialPeers: normalizePeerSet(options.peers || [], 'manual'),
      trackerResults: [],
      magnet: null,
    };
  }

  if (options.torrentBuffer) {
    const meta = parseTorrentBuffer(options.torrentBuffer, {
      trackers: options.trackers || [],
    });
    state.infoHashHex = meta.infoHashHex;
    state.torrentName = meta.name;
    return {
      meta,
      initialPeers: normalizePeerSet(options.peers || [], 'manual'),
      trackerResults: [],
      magnet: null,
    };
  }

  if (options.magnetURI) {
    return resolveMetadataFromMagnet(options, peerId, logger, state);
  }

  throw new Error('Either torrentPath, torrentBuffer or magnetURI is required');
}

async function downloadFromPeer(peerInfo, context) {
  const transportPlan = buildTransportPlan(peerInfo, context.options, {
    preferTcpFirst: context.state.preferTcpFallback === true,
    disableUtp: context.state.disableUtpTemporarily === true,
  });
  const transportErrors = [];

  for (const transport of transportPlan) {
    if (typeof context.onTransportAttempt === 'function') {
      context.onTransportAttempt(peerInfo, transport);
    }

    const peer = new PeerClient(peerInfo, {
      pieceCount: context.meta.pieceCount,
      infoHash: context.meta.infoHash,
      peerId: context.peerId,
      timeoutMs: context.options.timeoutMs,
      enableExtensions: true,
      transport,
      utpConnectTimeoutMs: context.options.utpConnectTimeoutMs,
      utpRetransmitTimeoutMs: context.options.utpRetransmitTimeoutMs,
    });

    const onPex = (peers) => {
      if (context.options.enablePex === false) return;
      if (!Array.isArray(peers) || peers.length === 0) return;
      context.addDiscoveredPeers(peers, 'pex');
    };

    const logStage = (stageName, details = {}) => {
      context.logger.log(formatStageLine(stageName, peerInfo, details));
      context.logger.event('peer-stage', {
        stage: stageName,
        peer: {
          ip: peerInfo.ip,
          port: peerInfo.port,
          source: peerInfo.source || 'unknown',
          family: peerInfo.family || 'unknown',
        },
        ...details,
      });
    };

    const onTransportConnectedStage = (evt) => {
      const stageTransport = evt && evt.transport ? evt.transport : (peer.connectedTransport || transport);
      const stageName = stageTransport === 'utp' ? 'utp_connected' : 'tcp_connected';
      logStage(stageName, {
        transport: stageTransport,
      });
    };

    const onHandshake = (evt) => {
      logStage('bt_handshake_ok', {
        transport: (evt && evt.transport) || peer.connectedTransport || transport,
        ext: evt && evt.peerSupportsExtensions ? 1 : 0,
      });
    };

    const onBitfield = (evt) => {
      logStage('bitfield_seen', {
        transport: peer.connectedTransport || transport,
        source: evt && evt.source ? evt.source : '',
        have: evt && Number.isInteger(evt.haveCount) ? evt.haveCount : '',
        pieces: evt && Number.isInteger(evt.pieceCount) ? evt.pieceCount : '',
      });
    };

    const onUnchoke = () => {
      logStage('unchoked', {
        transport: peer.connectedTransport || transport,
      });
    };

    const onBlock = (evt) => {
      if (context.state.firstBlockReceived) return;
      context.state.firstBlockReceived = true;
      logStage('first_block_received', {
        transport: (evt && evt.transport) || peer.connectedTransport || transport,
        piece: evt && Number.isInteger(evt.index) ? evt.index : '',
        begin: evt && Number.isInteger(evt.begin) ? evt.begin : '',
        bytes: evt && Number.isInteger(evt.length) ? evt.length : '',
      });
    };

    peer.on('pex', onPex);
    peer.on('transport-connected', onTransportConnectedStage);
    peer.on('bt-handshake', onHandshake);
    peer.on('bitfield', onBitfield);
    peer.on('unchoke', onUnchoke);
    peer.on('block', onBlock);

    try {
      await peer.connect();

      if (typeof context.onTransportConnected === 'function') {
        context.onTransportConnected(peerInfo, peer.connectedTransport || transport);
      }

      while (true) {
        throwIfStopped(context.options);

        if (countCompleted(context.completed) === context.meta.pieceCount) {
          break;
        }

        const pieceIndex = pickNextPiece(
          context.completed,
          context.inflightPieces,
          peer,
          context.meta.pieceCount
        );
        if (pieceIndex === -1) {
          break;
        }

        context.inflightPieces.add(pieceIndex);

        const size = context.storage.pieceSize(pieceIndex);
        context.state.currentPiece = pieceIndex;
        let pieceReceivedBytes = 0;

        try {
          // eslint-disable-next-line no-await-in-loop
          const piece = await peer.downloadPiece(pieceIndex, size, {
            blockSize: context.options.blockSize,
            timeoutMs: context.options.timeoutMs,
            shouldStop: () => typeof context.options.shouldStop === 'function' && context.options.shouldStop(),
            onBlock: (bytes) => {
              pieceReceivedBytes += bytes;
              context.state.receivedBytes += bytes;
              context.state.inflightBytes += bytes;
              context.emitStatus();
            },
          });

          const digest = sha1(piece);
          if (!digest.equals(context.meta.pieceHashes[pieceIndex])) {
            throw new Error(`piece ${pieceIndex} SHA1 mismatch`);
          }

          // eslint-disable-next-line no-await-in-loop
          await context.storage.writePiece(pieceIndex, piece);
          context.completed[pieceIndex] = true;
          context.state.verifiedBytes += piece.length;

          if (!context.state.firstPieceVerified) {
            context.state.firstPieceVerified = true;
            logStage('first_piece_verified', {
              transport: peer.connectedTransport || transport,
              piece: pieceIndex,
              bytes: piece.length,
            });
          }

          // eslint-disable-next-line no-await-in-loop
          await context.progressStore.save(context.completed, {
            verifiedBytes: context.state.verifiedBytes,
          });

          context.emitStatus();
        } finally {
          context.inflightPieces.delete(pieceIndex);
          context.state.inflightBytes = Math.max(0, context.state.inflightBytes - pieceReceivedBytes);
          if (context.state.currentPiece === pieceIndex) {
            context.state.currentPiece = -1;
          }
        }
      }

      return {
        transport: peer.connectedTransport || transport,
      };
    } catch (err) {
      if (isStopRequestedError(err)) throw err;
      transportErrors.push(`${transport}: ${err.message}`);

      if (typeof context.onTransportFailed === 'function') {
        context.onTransportFailed(peerInfo, transport, err);
      }
    } finally {
      peer.off('pex', onPex);
      peer.off('transport-connected', onTransportConnectedStage);
      peer.off('bt-handshake', onHandshake);
      peer.off('bitfield', onBitfield);
      peer.off('unchoke', onUnchoke);
      peer.off('block', onBlock);
      peer.close();
    }
  }

  const error = new Error(`All transports failed for ${formatPeerLabel(peerInfo)} (${transportErrors.join(' | ')})`);
  error.transportErrors = transportErrors;
  throw error;
}

function defaultOptions(input = {}) {
  return {
    outDir: path.resolve(input.outDir || '/mnt/bt_share_192_168_1_140_1/BT'),
    port: Number.isInteger(input.port) && input.port > 0 ? input.port : 6881,
    timeoutMs: Number.isInteger(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 10000,
    blockSize: Number.isInteger(input.blockSize) && input.blockSize > 0 ? input.blockSize : 16 * 1024,
    maxRounds: Number.isInteger(input.maxRounds) && input.maxRounds > 0 ? input.maxRounds : 3,
    noResume: Boolean(input.noResume),
    peers: Array.isArray(input.peers) ? input.peers : [],
    progressFile: input.progressFile || '',
    trackers: Array.isArray(input.trackers) ? input.trackers : [],
    maxDhtQueries: Number.isInteger(input.maxDhtQueries) && input.maxDhtQueries > 0 ? input.maxDhtQueries : 40,
    maxDhtPeers: Number.isInteger(input.maxDhtPeers) && input.maxDhtPeers > 0 ? input.maxDhtPeers : 200,
    enableDht: input.enableDht !== false,
    enablePex: input.enablePex !== false,
    enableUtpProbe: input.enableUtpProbe !== false,
    maxUtpProbes: Number.isInteger(input.maxUtpProbes) && input.maxUtpProbes > 0 ? input.maxUtpProbes : 20,
    maxPeerConcurrency: Number.isInteger(input.maxPeerConcurrency) && input.maxPeerConcurrency > 0
      ? input.maxPeerConcurrency
      : 6,
    transportMode: typeof input.transportMode === 'string' ? input.transportMode : 'utp-preferred',
    allowTransportFallback: input.allowTransportFallback !== false,
    utpConnectTimeoutMs: Number.isInteger(input.utpConnectTimeoutMs) && input.utpConnectTimeoutMs > 0
      ? input.utpConnectTimeoutMs
      : 2500,
    utpRetransmitTimeoutMs: Number.isInteger(input.utpRetransmitTimeoutMs) && input.utpRetransmitTimeoutMs > 0
      ? input.utpRetransmitTimeoutMs
      : 900,
    shouldStop: typeof input.shouldStop === 'function' ? input.shouldStop : null,
    onLog: input.onLog,
    onEvent: input.onEvent,
    torrentPath: input.torrentPath || '',
    torrentBuffer: input.torrentBuffer || null,
    magnetURI: input.magnetURI || '',
  };
}

async function downloadTorrent(inputOptions = {}) {
  const options = defaultOptions(inputOptions);
  const logger = makeLogger(options);
  const peerId = generatePeerId();

  const state = {
    phase: 'initializing',
    round: 0,
    torrentName: '',
    infoHashHex: '',
    startTimeMs: Date.now(),
    verifiedBytes: 0,
    inflightBytes: 0,
    receivedBytes: 0,
    peersTried: 0,
    peersSucceeded: 0,
    peersKnown: 0,
    peersFromDht: 0,
    peersFromPex: 0,
    utpProbed: 0,
    utpReachable: 0,
    utpFailures: 0,
    utpSuccesses: 0,
    preferTcpFallback: false,
    disableUtpTemporarily: false,
    firstBlockReceived: false,
    firstPieceVerified: false,
    transportMode: options.transportMode,
    currentTransport: '',
    currentPeer: null,
    lastSuccessfulPeer: null,
    peerInventoryBySource: {},
    peerInventoryByFamily: {},
    peerAttemptsBySource: {},
    peerAttemptsByFamily: {},
    transportAttempts: {},
    transportSuccess: {},
    currentPiece: -1,
    error: '',
  };

  const emitStatus = (meta, completed, progressPath, extra = {}) => {
    logger.event('status', {
      status: statusSnapshot(meta, state, completed, progressPath, options.outDir, extra),
    });
  };

  let meta;
  let completed;
  let progressPath;
  let trackerHistory = [];

  try {
    throwIfStopped(options);

    const resolvedMeta = await resolveTorrentMeta(options, peerId, logger, state);
    meta = resolvedMeta.meta;
    trackerHistory = trackerHistory.concat(resolvedMeta.trackerResults || []);

    logger.event('meta', {
      meta: {
        name: meta.name,
        infoHashHex: meta.infoHashHex,
        totalLength: meta.totalLength,
        pieceCount: meta.pieceCount,
        pieceLength: meta.pieceLength,
        trackers: meta.trackers,
        files: meta.files,
      },
    });

    const storage = new TorrentStorage(meta, options.outDir);
    await storage.prepare();

    progressPath = options.progressFile || defaultProgressPath(options.outDir, meta.name, meta.infoHashHex);
    const progressStore = new ProgressStore(progressPath, meta.infoHashHex, meta.pieceCount);

    completed = Array(meta.pieceCount).fill(false);
    if (!options.noResume) {
      try {
        completed = await progressStore.load();
      } catch (err) {
        logger.log(`[resume] ignore progress file: ${err.message}`);
        completed = Array(meta.pieceCount).fill(false);
      }
    }

    state.phase = 'verifying';
    emitStatus(meta, completed, progressPath);

    state.verifiedBytes = await verifyResumedPieces(meta, storage, completed);
    await progressStore.save(completed, {
      verifiedBytes: state.verifiedBytes,
    });

    state.phase = 'downloading';
    state.startTimeMs = Date.now();
    emitStatus(meta, completed, progressPath);

    logger.log(`Torrent: ${meta.name}`);
    logger.log(`Info hash: ${meta.infoHashHex}`);
    logger.log(`Total size: ${formatBytes(meta.totalLength)} (${meta.totalLength} bytes)`);
    logger.log(`Pieces: ${meta.pieceCount} x ${meta.pieceLength}`);
    logger.log(`Output dir: ${options.outDir}`);
    logger.log(`Progress file: ${progressPath}`);

    let startedAnnounced = false;
    let discoveredPexPeers = [];
    let discoveredDhtPeers = [];
    const manualPeers = normalizePeerSet(options.peers || [], 'manual');
    let magnetSeedPeers = normalizePeerSet(resolvedMeta.initialPeers || [], '');
    const probedUtp = new Set();
    const inflightPieces = new Set();
    let dhtLookupInFlight = null;

    const addDiscoveredPeers = (peers, source) => {
      if (!Array.isArray(peers) || peers.length === 0) return;
      const normalized = normalizePeerSet(peers, source);

      if (source === 'pex') {
        discoveredPexPeers = dedupePeers([...discoveredPexPeers, ...normalized]);
        state.peersFromPex = discoveredPexPeers.length;
      } else if (source === 'dht') {
        discoveredDhtPeers = dedupePeers([...discoveredDhtPeers, ...normalized]);
        state.peersFromDht = discoveredDhtPeers.length;
      }
    };

    const collectRoundPeers = (trackerPeers) => dedupePeers([
      ...manualPeers,
      ...magnetSeedPeers,
      ...trackerPeers,
      ...discoveredDhtPeers,
      ...discoveredPexPeers,
    ]);

    const runDhtLookup = (reason) => {
      if (!options.enableDht || meta.isPrivate) return Promise.resolve(null);
      if (dhtLookupInFlight) return dhtLookupInFlight;

      dhtLookupInFlight = (async () => {
        try {
          const dhtResult = await collectDhtPeers(meta.infoHash, options);
          addDiscoveredPeers(dhtResult.peers, 'dht');
          logger.log(`[dht] queried=${dhtResult.queriedCount} peers=${dhtResult.peers.length} reason=${reason}`);
          emitStatus(meta, completed, progressPath);
          return dhtResult;
        } catch (err) {
          logger.log(`[dht] round lookup failed (${reason}): ${err.message}`);
          return null;
        } finally {
          dhtLookupInFlight = null;
        }
      })();

      return dhtLookupInFlight;
    };

    for (let round = 1; round <= options.maxRounds; round += 1) {
      throwIfStopped(options);
      if (countCompleted(completed) === meta.pieceCount) break;

      state.round = round;
      logger.log(`\n[round ${round}] collecting peers`);

      const trackerParams = {
        infoHash: meta.infoHash,
        peerId,
        port: options.port,
        uploaded: 0,
        downloaded: state.verifiedBytes,
        left: Math.max(0, meta.totalLength - state.verifiedBytes),
        event: startedAnnounced ? undefined : 'started',
      };

      let trackerPeers = [];
      if (meta.trackers.length > 0) {
        const announced = await announceForPeers(meta.trackers, trackerParams, options.timeoutMs);
        trackerPeers = normalizePeerSet(announced.peers, 'tracker');
        trackerHistory = trackerHistory.concat(announced.results);

        for (const item of announced.results) {
          if (item.ok) logger.log(`[tracker] ok ${item.tracker} peers=${item.peerCount}`);
          else logger.log(`[tracker] fail ${item.tracker} ${item.error}`);
        }
      }

      startedAnnounced = true;

      const shouldQueryDht = options.enableDht
        && !meta.isPrivate
        && (round === 1 || trackerPeers.length < TRACKER_PEER_BOOTSTRAP_THRESHOLD);
      const deferDhtForStartup = shouldQueryDht
        && round === 1
        && trackerPeers.length >= TRACKER_PEER_BOOTSTRAP_THRESHOLD;

      let dhtLookupPromise = null;
      if (shouldQueryDht && !deferDhtForStartup) {
        dhtLookupPromise = runDhtLookup(`round-${round}-pre-dial`);
      } else if (deferDhtForStartup) {
        logger.log(`[dht] defer until dial starts: tracker peers=${trackerPeers.length}`);
      }

      let peers = collectRoundPeers(trackerPeers);

      state.peersKnown = peers.length;
      state.peerInventoryBySource = summarizePeersBy(peers, (peer) => peer.source || 'unknown');
      state.peerInventoryByFamily = summarizePeersBy(peers, (peer) => peer.family || 'unknown');
      emitStatus(meta, completed, progressPath);

      if (peers.length === 0) {
        if (shouldQueryDht) {
          dhtLookupPromise = dhtLookupPromise || runDhtLookup(`round-${round}-bootstrap`);
          await dhtLookupPromise;
          peers = collectRoundPeers(trackerPeers);

          state.peersKnown = peers.length;
          state.peerInventoryBySource = summarizePeersBy(peers, (peer) => peer.source || 'unknown');
          state.peerInventoryByFamily = summarizePeersBy(peers, (peer) => peer.family || 'unknown');
          emitStatus(meta, completed, progressPath);
        }

        if (peers.length === 0) {
          logger.log('[peer] no peers available in this round');
          continue;
        }
      }

      const maybeAdjustTransportBias = (sourceReason) => {
        if (options.transportMode === 'utp') return;

        const probeFloor = Math.min(options.maxUtpProbes, 6);
        if (!state.preferTcpFallback && state.utpReachable === 0 && state.utpProbed >= probeFloor) {
          state.preferTcpFallback = true;
          logger.log(`[transport] switch to tcp-first after uTP probes (${sourceReason})`);
        }

        if (!state.disableUtpTemporarily && state.utpSuccesses === 0 && state.utpFailures >= 12) {
          state.disableUtpTemporarily = true;
          logger.log(`[transport] temporarily disable uTP attempts after repeated failures (${sourceReason})`);
        }
      };

      const processPeer = async (peer) => {
        throwIfStopped(options);
        if (countCompleted(completed) === meta.pieceCount) return;

        state.peersTried += 1;
        const currentPeerSnapshot = {
          ip: peer.ip,
          port: peer.port,
          source: peer.source || 'unknown',
          family: peer.family || 'unknown',
        };
        state.currentPeer = currentPeerSnapshot;
        state.currentTransport = '';
        bumpCounter(state.peerAttemptsBySource, peer.source || 'unknown');
        bumpCounter(state.peerAttemptsByFamily, peer.family || 'unknown');

        const peerKey = `${peer.family || 'unknown'}|${peer.ip}|${peer.port}`;
        if (options.enableUtpProbe && !probedUtp.has(peerKey) && state.utpProbed < options.maxUtpProbes) {
          probedUtp.add(peerKey);
          state.utpProbed += 1;

          try {
            const utp = await probeUtpConnectivity(peer, {
              timeoutMs: Math.min(options.timeoutMs, 2500),
              retries: 1,
            });
            if (utp.ok) {
              state.utpReachable += 1;
            }
          } catch (_) {
            // best effort probe only
          }

          maybeAdjustTransportBias('probe');
        }

        try {
          const downloadResult = await downloadFromPeer(peer, {
            meta,
            storage,
            completed,
            progressStore,
            peerId,
            options,
            state,
            logger,
            inflightPieces,
            addDiscoveredPeers,
            emitStatus: () => emitStatus(meta, completed, progressPath),
            onTransportAttempt: (_peerInfo, transport) => {
              state.currentTransport = transport;
              bumpCounter(state.transportAttempts, transport);
              emitStatus(meta, completed, progressPath);
            },
            onTransportConnected: (_peerInfo, transport) => {
              state.currentTransport = transport;
              if (transport === 'utp') {
                state.utpSuccesses += 1;
                state.preferTcpFallback = false;
                state.disableUtpTemporarily = false;
              }
              emitStatus(meta, completed, progressPath);
            },
            onTransportFailed: (_peerInfo, transport) => {
              if (transport === 'utp') {
                state.utpFailures += 1;
                maybeAdjustTransportBias('connect');
              }
            },
          });

          state.peersSucceeded += 1;
          if (downloadResult && downloadResult.transport) {
            state.currentTransport = downloadResult.transport;
            bumpCounter(state.transportSuccess, downloadResult.transport);
            state.lastSuccessfulPeer = {
              ...currentPeerSnapshot,
              transport: downloadResult.transport,
            };
          }
          emitStatus(meta, completed, progressPath);
        } catch (err) {
          if (isStopRequestedError(err)) throw err;
          logger.log(`[peer ${formatPeerLabel(peer)}] ${err.message}`);
        }
      };

      const peerQueue = peers.slice();
      const workerCount = Math.max(1, Math.min(options.maxPeerConcurrency, peerQueue.length));
      logger.log(`[round ${round}] dialing peers=${peerQueue.length} concurrency=${workerCount}`);

      const workers = [];
      for (let i = 0; i < workerCount; i += 1) {
        workers.push((async () => {
          while (peerQueue.length > 0) {
            if (countCompleted(completed) === meta.pieceCount) return;
            const peer = peerQueue.shift();
            if (!peer) return;
            // eslint-disable-next-line no-await-in-loop
            await processPeer(peer);
          }
        })());
      }

      if (deferDhtForStartup) {
        runDhtLookup(`round-${round}-post-dial`);
      }

      await Promise.all(workers);
    }

    if (dhtLookupInFlight) {
      await dhtLookupInFlight;
    }

    const done = countCompleted(completed) === meta.pieceCount;

    if (done) {
      if (meta.trackers.length > 0) {
        try {
          await announceForPeers(meta.trackers, {
            infoHash: meta.infoHash,
            peerId,
            port: options.port,
            uploaded: 0,
            downloaded: meta.totalLength,
            left: 0,
            event: 'completed',
          }, options.timeoutMs);
        } catch (_) {
          // best effort only
        }
      }

      await progressStore.save(completed, {
        verifiedBytes: meta.totalLength,
        completedAt: new Date().toISOString(),
      });

      state.phase = 'completed';
      emitStatus(meta, completed, progressPath, { completed: true });
      logger.log('Download completed and SHA1 piece verification passed.');

      return {
        code: 0,
        done: true,
        stopped: false,
        meta,
        progressPath,
        trackerHistory,
        finalStatus: statusSnapshot(meta, state, completed, progressPath, options.outDir),
      };
    }

    state.phase = 'incomplete';
    emitStatus(meta, completed, progressPath, { completed: false });
    logger.log('Download incomplete: ran out of available peers before all pieces were verified.');

    return {
      code: 2,
      done: false,
      stopped: false,
      meta,
      progressPath,
      trackerHistory,
      finalStatus: statusSnapshot(meta, state, completed, progressPath, options.outDir),
    };
  } catch (err) {
    if (isStopRequestedError(err)) {
      state.phase = 'stopped';
      emitStatus(meta || null, completed || null, progressPath || '', { stopped: true });
      return {
        code: 3,
        done: false,
        stopped: true,
        meta: meta || null,
        progressPath: progressPath || '',
        trackerHistory,
        finalStatus: statusSnapshot(meta || null, state, completed || null, progressPath || '', options.outDir, {
          stopped: true,
        }),
      };
    }

    state.phase = 'error';
    state.error = err.message;
    emitStatus(meta || null, completed || null, progressPath || '', {
      error: err.message,
    });
    throw err;
  }
}

module.exports = {
  downloadTorrent,
  formatBytes,
  generatePeerId,
  StopRequestedError,
  isStopRequestedError,
};
