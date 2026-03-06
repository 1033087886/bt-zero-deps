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
const { normalizePeer, normalizeTransportList, peerKey: buildPeerKey } = require('./peer_utils');

const TRACKER_PEER_BOOTSTRAP_THRESHOLD = 5;
const VALID_NET_PROFILES = new Set(['default', 'cn']);
const PUBLIC_TRACKER_BOOTSTRAP_DEFAULT = Object.freeze([
  'udp://tracker.opentrackr.org:1337/announce',
  'https://tracker.opentrackr.org:443/announce',
  'udp://tracker.ipv6tracker.org:6969/announce',
  'https://tracker.ipv6tracker.org:443/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.internetwarriors.net:1337/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
]);
const PUBLIC_TRACKER_BOOTSTRAP_CN = Object.freeze([
  'https://tracker.opentrackr.org:443/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://tracker.ipv6tracker.org:6969/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
]);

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

function normalizeNetProfile(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw || raw === 'auto') return 'cn';
  if (VALID_NET_PROFILES.has(raw)) return raw;
  return 'cn';
}

function toPositiveInt(value, fallback) {
  if (Number.isInteger(value) && value > 0) return value;
  return fallback;
}

function clampInt(value, min, max) {
  const safeValue = Number.isFinite(value) ? value : min;
  if (safeValue < min) return min;
  if (safeValue > max) return max;
  return Math.round(safeValue);
}

function dedupeTrackerURLs(trackers) {
  const output = [];
  const seen = new Set();
  for (const item of trackers || []) {
    if (typeof item !== 'string') continue;
    const tracker = item.trim();
    if (!tracker) continue;
    if (seen.has(tracker)) continue;
    seen.add(tracker);
    output.push(tracker);
  }
  return output;
}

function buildMagnetTrackerPlan(trackers, options) {
  const originalTrackers = dedupeTrackerURLs(trackers || []);
  const bootstrapPool = dedupeTrackerURLs(options.metadataBootstrapTrackers || []);
  const minTrackerCount = toPositiveInt(options.metadataTrackerBootstrapMin, 3);
  const shouldBootstrap = options.enableMetadataTrackerBootstrap !== false
    && originalTrackers.length < minTrackerCount;

  const seen = new Set(originalTrackers);
  const injectedTrackers = [];
  if (shouldBootstrap) {
    for (const tracker of bootstrapPool) {
      if (seen.has(tracker)) continue;
      seen.add(tracker);
      injectedTrackers.push(tracker);
    }
  }

  return {
    trackers: dedupeTrackerURLs([...originalTrackers, ...injectedTrackers]),
    originalTrackers,
    injectedTrackers,
  };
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pieceSizeFromMeta(meta, index) {
  const start = index * meta.pieceLength;
  const remaining = meta.totalLength - start;
  return Math.min(meta.pieceLength, remaining);
}

function pieceBlockCount(pieceSize, blockSize) {
  return Math.max(1, Math.ceil(pieceSize / blockSize));
}

function createPieceWork(index, size, blockSize) {
  return {
    index,
    size,
    blockSize,
    totalBlocks: pieceBlockCount(size, blockSize),
    receivedOffsets: new Set(),
    buffer: Buffer.alloc(size),
    receivedBytes: 0,
    failures: 0,
    createdAt: Date.now(),
    lastTouchedAt: Date.now(),
  };
}

function classifyPeerFailure(err) {
  const parts = [];
  if (err && err.message) parts.push(err.message);
  else if (err) parts.push(String(err));
  if (err && Array.isArray(err.transportErrors)) {
    parts.push(...err.transportErrors);
  }
  const message = parts.join(' | ').toLowerCase();
  if (!message) return 'unknown';
  if (message.includes('bitfield timeout')) return 'no-bitfield';
  if (message.includes('unchoke timeout')) return 'unchoke-timeout';
  if (message.includes('block timeout')) return 'block-timeout';
  if (message.includes('metadata')) return 'metadata-error';
  if (message.includes('peer disconnected')) return 'disconnected';
  if (message.includes('peer timeout')) return 'peer-timeout';
  if (message.includes('sha1 mismatch')) return 'sha1-mismatch';
  if (message.includes('econnrefused') || message.includes('enetunreach') || message.includes('etimedout')) {
    return 'connect-fail';
  }
  if (message.includes('timeout')) return 'timeout';
  return 'other';
}

function penaltyForFailure(failureClass, runtime = null) {
  if (failureClass === 'no-bitfield') return { points: 5, cooldownMs: 45 * 1000 };
  if (failureClass === 'connect-fail') return { points: 4, cooldownMs: 30 * 1000 };
  if (failureClass === 'disconnected') return { points: 4, cooldownMs: 25 * 1000 };
  if (failureClass === 'peer-timeout') return { points: 4, cooldownMs: 30 * 1000 };
  if (failureClass === 'unchoke-timeout') return { points: 4, cooldownMs: 30 * 1000 };
  if (failureClass === 'block-timeout') {
    const streak = runtime && Number.isInteger(runtime.blockTimeoutStreak)
      ? Math.max(1, runtime.blockTimeoutStreak)
      : 1;
    return {
      points: clampInt(5 + ((streak - 1) * 3), 5, 18),
      cooldownMs: clampInt((20 + ((streak - 1) * 12)) * 1000, 20 * 1000, 120 * 1000),
    };
  }
  if (failureClass === 'timeout') return { points: 4, cooldownMs: 24 * 1000 };
  if (failureClass === 'sha1-mismatch') return { points: 6, cooldownMs: 60 * 1000 };
  return { points: 2, cooldownMs: 12 * 1000 };
}

function ensurePeerRuntime(runtimeMap, peer) {
  const key = buildPeerKey(peer) || `${peer.family || 'unknown'}|${peer.ip}|${peer.port}`;
  let runtime = runtimeMap.get(key);
  if (!runtime) {
    runtime = {
      key,
      ip: peer.ip,
      port: peer.port,
      family: peer.family || 'unknown',
      source: peer.source || 'unknown',
      attempts: 0,
      sessionsSucceeded: 0,
      sessionsFailed: 0,
      connected: 0,
      handshakeSeen: 0,
      bitfieldSeen: 0,
      unchokeSeen: 0,
      blocksReceived: 0,
      downloadedBytes: 0,
      verifiedBytes: 0,
      verifiedPieces: 0,
      noDataSessions: 0,
      blockTimeoutStreak: 0,
      penaltyPoints: 0,
      penaltyUntil: 0,
      lastFailureClass: '',
      lastFailureAt: 0,
      lastSuccessAt: 0,
      active: false,
      currentInflight: 0,
      maxInflight: 0,
    };
    runtimeMap.set(key, runtime);
  }
  return runtime;
}

function shouldPreferIpv6(options, state) {
  if (options.preferIpv6 === true) return true;

  const ipv6Known = Number((state.peerInventoryByFamily || {}).ipv6 || 0);
  if (ipv6Known <= 0) return false;

  const ipv4Attempts = Number((state.peerAttemptsByFamily || {}).ipv4 || 0);
  const ipv4Success = Number((state.peerSuccessByFamily || {}).ipv4 || 0);
  if (ipv4Attempts < 8) return false;

  return ipv4Success * 4 < ipv4Attempts;
}

function peerPriorityScore(peer, runtime, state, now) {
  const activePenalty = runtime.penaltyUntil > now ? 120 : 0;
  const recentSuccessBoost = runtime.lastSuccessAt > 0 && (now - runtime.lastSuccessAt) < 45 * 1000 ? 8 : 0;
  const throughputScore = runtime.sessionsSucceeded > 0
    ? Math.floor((runtime.verifiedBytes / runtime.sessionsSucceeded) / (256 * 1024))
    : 0;
  const base = runtime.verifiedPieces * 22
    + runtime.sessionsSucceeded * 8
    + throughputScore
    + recentSuccessBoost
    + Math.floor(runtime.verifiedBytes / (256 * 1024))
    + Math.floor(runtime.downloadedBytes / (512 * 1024))
    + runtime.handshakeSeen
    + runtime.bitfieldSeen * 2
    + runtime.unchokeSeen * 2
    - runtime.blockTimeoutStreak * 8
    - runtime.noDataSessions * 3
    - runtime.penaltyPoints * 5
    - runtime.sessionsFailed * 2
    - activePenalty;

  const ipv6Bonus = (state.runtimePreferIpv6 && peer.family === 'ipv6') ? 10 : 0;
  const ipv4Penalty = (state.runtimePreferIpv6 && peer.family === 'ipv4') ? 4 : 0;
  return base + ipv6Bonus - ipv4Penalty;
}

function computeAdaptivePipelineDepth(context, runtime, session, pieceWork) {
  const base = toPositiveInt(context.options.downloadPipelineDepth, 8);
  const minDepthRaw = toPositiveInt(
    context.options.downloadPipelineDepthMin,
    Math.max(4, Math.floor(base / 2))
  );
  const maxDepthRaw = toPositiveInt(
    context.options.downloadPipelineDepthMax,
    Math.max(base, Math.min(64, base * 3))
  );
  const minDepth = Math.max(1, minDepthRaw);
  const maxDepth = Math.max(minDepth, maxDepthRaw);

  let depth = base;
  if ((runtime.verifiedPieces || 0) >= 2 || (runtime.verifiedBytes || 0) >= (1024 * 1024)) depth += 4;
  if ((runtime.sessionsSucceeded || 0) >= 3) depth += 2;
  if ((session.verifiedPieces || 0) > 0) depth += 2;
  if ((session.blocksReceived || 0) >= 64) depth += 2;
  if (pieceWork && pieceWork.receivedBytes > 0) depth += 2;
  if ((runtime.noDataSessions || 0) > 0) depth -= 2;
  if ((runtime.blockTimeoutStreak || 0) > 0) depth -= (runtime.blockTimeoutStreak * 3);
  if ((session.blockTimeouts || 0) > 0) depth -= (session.blockTimeouts * 4);
  if ((context.state.activeDownloadPeers || 0) <= 2) depth += 2;
  if ((context.state.activeDownloadPeers || 0) >= 8) depth -= 1;

  return clampInt(depth, minDepth, maxDepth);
}

function computePeerIdleGraceCycles(context, runtime, session) {
  const base = toPositiveInt(context.options.peerIdleGraceCycles, 6);
  let cycles = base;

  if ((runtime.verifiedPieces || 0) > 0 || (runtime.downloadedBytes || 0) >= (256 * 1024)) cycles += 4;
  if ((runtime.verifiedPieces || 0) >= 4 || (runtime.verifiedBytes || 0) >= (2 * 1024 * 1024)) cycles += 4;
  if ((session.blocksReceived || 0) >= 32) cycles += 2;
  if (context.pieceWorkMap.size > 0) cycles += 2;
  if ((runtime.blockTimeoutStreak || 0) > 0) cycles -= Math.min(6, runtime.blockTimeoutStreak * 2);

  return clampInt(cycles, 2, 24);
}

function pickNextPiece(context, peer) {
  const {
    completed,
    inflightPieces,
    pieceWorkMap,
    meta,
    state,
  } = context;

  let partialCandidate = -1;
  let partialScore = Number.NEGATIVE_INFINITY;
  const now = Date.now();

  for (const [index, work] of pieceWorkMap.entries()) {
    if (completed[index]) continue;
    if (inflightPieces.has(index)) continue;
    if (!peer.hasPiece(index)) continue;
    if (work.receivedBytes <= 0) continue;

    const remainingBlocks = work.totalBlocks - work.receivedOffsets.size;
    if (remainingBlocks <= 0) continue;

    const completionRatio = work.receivedBytes / Math.max(1, work.size);
    const agePenalty = Math.min(120, Math.floor((now - work.lastTouchedAt) / 1000));
    const candidateScore = Math.floor(completionRatio * 1000) - (remainingBlocks * 40) - agePenalty;

    if (candidateScore > partialScore) {
      partialCandidate = index;
      partialScore = candidateScore;
    }
  }

  if (partialCandidate !== -1) {
    return partialCandidate;
  }

  if (!state.firstPieceVerified) {
    const lastIndex = meta.pieceCount - 1;
    const lastPieceSize = pieceSizeFromMeta(meta, lastIndex);
    if (lastPieceSize > 0
      && lastPieceSize < meta.pieceLength
      && !completed[lastIndex]
      && !inflightPieces.has(lastIndex)
      && peer.hasPiece(lastIndex)) {
      state.nextPieceCursor = (lastIndex + 1) % Math.max(1, meta.pieceCount);
      return lastIndex;
    }
  }

  const pieceCount = meta.pieceCount;
  const start = Number.isInteger(state.nextPieceCursor) ? state.nextPieceCursor : 0;
  for (let offset = 0; offset < pieceCount; offset += 1) {
    const index = (start + offset) % pieceCount;
    if (completed[index]) continue;
    if (inflightPieces.has(index)) continue;
    if (!peer.hasPiece(index)) continue;
    state.nextPieceCursor = (index + 1) % Math.max(1, pieceCount);
    return index;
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

function prioritizePeersByFamily(peers, preferIpv6) {
  if (!Array.isArray(peers) || peers.length <= 1) {
    return Array.isArray(peers) ? peers.slice() : [];
  }

  const preferred = [];
  const fallback = [];
  for (const peer of peers) {
    if (!peer || typeof peer !== 'object') continue;
    if (preferIpv6 === true) {
      if (peer.family === 'ipv6') preferred.push(peer);
      else fallback.push(peer);
    } else if (peer.family === 'ipv4') {
      preferred.push(peer);
    } else {
      fallback.push(peer);
    }
  }

  return [...preferred, ...fallback];
}

function defaultMetadataBootstrapTrackers(netProfile) {
  return netProfile === 'cn' ? PUBLIC_TRACKER_BOOTSTRAP_CN : PUBLIC_TRACKER_BOOTSTRAP_DEFAULT;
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
    metadataStage: state.metadataStage || '',
    metadataStrategy: state.metadataStrategy || '',
    metadataPeersTried: state.metadataPeersTried || 0,
    metadataTransportAttempts: state.metadataTransportAttempts || 0,
    metadataPeersFailed: state.metadataPeersFailed || 0,
    metadataTrackerCount: state.metadataTrackerCount || 0,
    metadataTrackerBootstrapInjected: state.metadataTrackerBootstrapInjected || 0,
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
    activeDownloadPeers: state.activeDownloadPeers || 0,
    effectivePeers: state.effectivePeers || 0,
    penalizedPeers: state.penalizedPeers || 0,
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
    peerSuccessByFamily: state.peerSuccessByFamily || {},
    peerConnectedByFamily: state.peerConnectedByFamily || {},
    peerActiveByFamily: state.peerActiveByFamily || {},
    transportAttempts: state.transportAttempts || {},
    transportSuccess: state.transportSuccess || {},
    preferIpv6: state.preferIpv6 === true,
    runtimePreferIpv6: state.runtimePreferIpv6 === true,
    inflightRequests: state.inflightRequests || 0,
    maxInflightRequests: state.maxInflightRequests || 0,
    pipelineDepth: state.pipelineDepth || 0,
    activePeerPipelines: state.activePeerPipelines || {},
    partialPieces: state.partialPieces || 0,
    verifiedInflightRatio: state.inflightBytes > 0 ? Number((state.verifiedBytes / state.inflightBytes).toFixed(2)) : null,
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

async function announceForPeers(trackers, params, timeoutMs, announceOptions = {}) {
  if (!Array.isArray(trackers) || trackers.length === 0) {
    return {
      peers: [],
      results: [],
    };
  }

  return announceTrackers(trackers, params, timeoutMs, announceOptions);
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

async function resolveMetadataFromMagnet(options, peerId, logger, state, emitMetadataStatus) {
  const magnet = parseMagnetURI(options.magnetURI);
  state.phase = 'metadata';
  state.infoHashHex = magnet.infoHashHex;
  state.torrentName = magnet.displayName || '(magnet)';
  state.metadataStrategy = 'tracker-first';

  const publishMetadataStage = (stage, details = {}) => {
    state.metadataStage = stage;
    if (Number.isInteger(details.metadataPeersTried) && details.metadataPeersTried >= 0) {
      state.metadataPeersTried = details.metadataPeersTried;
    }
    if (Number.isInteger(details.metadataTransportAttempts) && details.metadataTransportAttempts >= 0) {
      state.metadataTransportAttempts = details.metadataTransportAttempts;
    }
    if (Number.isInteger(details.metadataPeersFailed) && details.metadataPeersFailed >= 0) {
      state.metadataPeersFailed = details.metadataPeersFailed;
    }
    if (Number.isInteger(details.candidatePeers) && details.candidatePeers >= 0) {
      state.peersKnown = details.candidatePeers;
    }
    if (Number.isInteger(details.trackers) && details.trackers >= 0) {
      state.metadataTrackerCount = details.trackers;
    }
    if (Number.isInteger(details.bootstrapInjected) && details.bootstrapInjected >= 0) {
      state.metadataTrackerBootstrapInjected = details.bootstrapInjected;
    }

    const detailText = Object.keys(details)
      .filter((key) => details[key] !== null && details[key] !== undefined && details[key] !== '')
      .map((key) => `${key}=${details[key]}`)
      .join(' ');
    logger.log(detailText ? `[metadata-stage] ${stage} ${detailText}` : `[metadata-stage] ${stage}`);
    logger.event('metadata-stage', {
      stage,
      ...details,
    });

    if (typeof emitMetadataStatus === 'function') {
      emitMetadataStatus({
        metadataStage: stage,
        ...details,
      });
    }
  };

  logger.log(`Magnet infohash: ${magnet.infoHashHex}`);
  logger.event('metadata-started', {
    infoHashHex: magnet.infoHashHex,
    trackers: magnet.trackers,
  });
  publishMetadataStage('infohash-ready', {
    trackers: magnet.trackers.length,
  });

  throwIfStopped(options);

  const trackerPlan = buildMagnetTrackerPlan(magnet.trackers, options);
  const metadataTrackers = trackerPlan.trackers;
  state.metadataTrackerCount = metadataTrackers.length;
  state.metadataTrackerBootstrapInjected = trackerPlan.injectedTrackers.length;
  if (trackerPlan.injectedTrackers.length > 0) {
    logger.log(`[tracker] metadata bootstrap injected=${trackerPlan.injectedTrackers.length}`);
  }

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
  if (metadataTrackers.length > 0) {
    publishMetadataStage('tracker-announcing', {
      trackers: metadataTrackers.length,
      bootstrapInjected: trackerPlan.injectedTrackers.length,
    });
    const announced = await announceForPeers(
      metadataTrackers,
      trackerParams,
      options.metadataTrackerTimeoutMs,
      {
        preferIpv6: options.preferIpv6 === true,
        announceIpv4: options.trackerAnnounceIpv4,
        announceIpv6: options.trackerAnnounceIpv6,
      }
    );
    trackerPeers = announced.peers;
    trackerResults = announced.results;

    for (const item of trackerResults) {
      if (item.ok) {
        const fam = item.peerCountByFamily || {};
        logger.log(`[tracker] ok ${item.tracker} peers=${item.peerCount} ipv4=${fam.ipv4 || 0} ipv6=${fam.ipv6 || 0}`);
      }
      else logger.log(`[tracker] fail ${item.tracker} ${item.error}`);
    }
  } else {
    publishMetadataStage('tracker-unavailable', {
      trackers: 0,
    });
  }

  let candidatePeers = dedupePeers([
    ...normalizePeerSet(options.peers || [], 'manual'),
    ...normalizePeerSet(magnet.peerHints, 'magnet'),
    ...normalizePeerSet(trackerPeers, 'tracker'),
  ]);
  candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
  state.peerInventoryBySource = summarizePeersBy(candidatePeers, (peer) => peer.source || 'unknown');
  state.peerInventoryByFamily = summarizePeersBy(candidatePeers, (peer) => peer.family || 'unknown');
  publishMetadataStage('candidate-prepared', {
    candidatePeers: candidatePeers.length,
  });

  logger.log(`[metadata] candidate peers=${candidatePeers.length} strategy=tracker-first`);

  const metadataErrors = [];
  let finalInfoRaw = null;
  let metadataSourcePeer = null;
  let metadataFetchStats = null;
  const trackerOnlyFirst = options.metadataTrackerOnlyFirst !== false;

  const runMetadataFetch = async (stageName, peers) => {
    if (!Array.isArray(peers) || peers.length === 0) return null;
    publishMetadataStage(stageName, {
      candidatePeers: peers.length,
    });

    // Keep metadata bootstrap on TCP-first with aggressive failure detection.
    return fetchMetadataFromPeers({
      infoHash: magnet.infoHash,
      peerId,
      peers,
      timeoutMs: options.metadataConnectTimeoutMs,
      extensionTimeoutMs: options.metadataExtensionTimeoutMs,
      pieceTimeoutMs: options.metadataPieceTimeoutMs,
      maxPeerConcurrency: options.maxMetadataPeerConcurrency,
      transportMode: options.transportMode,
      allowTransportFallback: options.allowTransportFallback,
      utpConnectTimeoutMs: options.utpConnectTimeoutMs,
      utpRetransmitTimeoutMs: options.utpRetransmitTimeoutMs,
      preferTcpFirst: options.metadataPreferTcpFirst !== false,
      onPexPeers: (peersFromPex) => {
        candidatePeers = dedupePeers([
          ...candidatePeers,
          ...normalizePeerSet(peersFromPex, 'pex'),
        ]);
        candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
      },
      onPeerAttempt: (peer, snapshot) => {
        logger.log(`[metadata] peer-attempt ${snapshot.peersTried}/${snapshot.peersTotal} ${formatPeerLabel(peer)}`);
        if (typeof emitMetadataStatus === 'function') {
          emitMetadataStatus({
            metadataPeersTried: snapshot.peersTried,
            metadataTransportAttempts: snapshot.transportAttempts,
          });
        }
      },
      onPeerFailure: (peer, transport, _err, failureClass, snapshot) => {
        logger.log(`[metadata] peer-fail ${formatPeerLabel(peer)} transport=${transport} class=${failureClass}`);
        if (typeof emitMetadataStatus === 'function') {
          emitMetadataStatus({
            metadataPeersFailed: snapshot.peersFailed,
            metadataTransportAttempts: snapshot.transportAttempts,
          });
        }
      },
    });
  };

  if (trackerOnlyFirst && candidatePeers.length > 0) {
    try {
      const metadata = await runMetadataFetch('tracker-only-fetch', candidatePeers);
      if (!metadata) {
        throw new Error('No peers available for tracker-only metadata fetch');
      }
      finalInfoRaw = metadata.infoRaw;
      metadataSourcePeer = metadata.peer;
      metadataFetchStats = metadata.stats || null;
      candidatePeers = dedupePeers([
        ...candidatePeers,
        ...normalizePeerSet(metadata.pexPeers || [], 'pex'),
      ]);
      candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
      metadataErrors.push(...metadata.errors);
    } catch (err) {
      metadataErrors.push(...(Array.isArray(err.errors) ? err.errors : [err.message]));
    }
  }

  if (!finalInfoRaw && !trackerOnlyFirst) {
    try {
      const metadata = await runMetadataFetch('metadata-fetch', candidatePeers);
      if (!metadata) {
        throw new Error('No peers available for metadata fetch');
      }
      finalInfoRaw = metadata.infoRaw;
      metadataSourcePeer = metadata.peer;
      metadataFetchStats = metadata.stats || null;
      candidatePeers = dedupePeers([
        ...candidatePeers,
        ...normalizePeerSet(metadata.pexPeers || [], 'pex'),
      ]);
      candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
      metadataErrors.push(...metadata.errors);
    } catch (err) {
      metadataErrors.push(...(Array.isArray(err.errors) ? err.errors : [err.message]));
    }
  }

  if (!finalInfoRaw && options.enableDht !== false) {
    const dhtRetryRounds = toPositiveInt(options.metadataDhtRetryRounds, 1);
    for (let round = 1; round <= dhtRetryRounds; round += 1) {
      throwIfStopped(options);
      publishMetadataStage('dht-bootstrap', {
        dhtRound: round,
      });

      try {
        // eslint-disable-next-line no-await-in-loop
        const dhtResult = await collectDhtPeers(magnet.infoHash, {
          ...options,
          timeoutMs: options.metadataDhtTimeoutMs,
        });
        candidatePeers = dedupePeers([
          ...candidatePeers,
          ...normalizePeerSet(dhtResult.peers, 'dht'),
        ]);
        candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
        state.peerInventoryBySource = summarizePeersBy(candidatePeers, (peer) => peer.source || 'unknown');
        state.peerInventoryByFamily = summarizePeersBy(candidatePeers, (peer) => peer.family || 'unknown');
        logger.log(`[dht] metadata retry round=${round} queried=${dhtResult.queriedCount} peers=${dhtResult.peers.length}`);
      } catch (retryErr) {
        metadataErrors.push(`dht-retry-${round}: ${retryErr.message}`);
        logger.log(`[dht] metadata retry failed round=${round} ${retryErr.message}`);
      }

      if (candidatePeers.length === 0) continue;

      try {
        // eslint-disable-next-line no-await-in-loop
        const metadata = await runMetadataFetch(`dht-fetch-${round}`, candidatePeers);
        if (!metadata) {
          throw new Error('No peers available after DHT bootstrap');
        }
        finalInfoRaw = metadata.infoRaw;
        metadataSourcePeer = metadata.peer;
        metadataFetchStats = metadata.stats || null;
        candidatePeers = dedupePeers([
          ...candidatePeers,
          ...normalizePeerSet(metadata.pexPeers || [], 'pex'),
        ]);
        candidatePeers = prioritizePeersByFamily(candidatePeers, options.preferIpv6 === true);
        metadataErrors.push(...metadata.errors);
        break;
      } catch (err) {
        metadataErrors.push(...(Array.isArray(err.errors) ? err.errors : [err.message]));
      }
    }
  }

  if (!finalInfoRaw) {
    publishMetadataStage('metadata-failed', {
      candidatePeers: candidatePeers.length,
    });
    const error = new Error('Failed to fetch magnet metadata');
    error.details = metadataErrors;
    throw error;
  }

  const meta = parseInfoDictBuffer(finalInfoRaw, {
    trackers: metadataTrackers.length > 0 ? metadataTrackers : magnet.trackers,
  });

  logger.log(`[metadata] fetched from ${formatPeerLabel(metadataSourcePeer)}`);
  if (metadataFetchStats) {
    state.metadataPeersTried = metadataFetchStats.peersTried || state.metadataPeersTried || 0;
    state.metadataTransportAttempts = metadataFetchStats.transportAttempts || state.metadataTransportAttempts || 0;
    state.metadataPeersFailed = metadataFetchStats.peersFailed || state.metadataPeersFailed || 0;
  }
  publishMetadataStage('metadata-ready', {
    candidatePeers: candidatePeers.length,
    metadataPeersTried: state.metadataPeersTried || 0,
    metadataTransportAttempts: state.metadataTransportAttempts || 0,
    metadataPeersFailed: state.metadataPeersFailed || 0,
  });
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
    magnet: {
      ...magnet,
      trackers: metadataTrackers.length > 0 ? metadataTrackers : magnet.trackers,
    },
  };
}

async function resolveTorrentMeta(options, peerId, logger, state, emitMetadataStatus) {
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
    return resolveMetadataFromMagnet(options, peerId, logger, state, emitMetadataStatus);
  }

  throw new Error('Either torrentPath, torrentBuffer or magnetURI is required');
}

async function downloadFromPeer(peerInfo, context) {
  const transportPlan = buildTransportPlan(peerInfo, context.options, {
    preferTcpFirst: context.state.preferTcpFallback === true,
    disableUtp: context.state.disableUtpTemporarily === true,
  });
  const transportErrors = [];
  const aggregateSession = {
    downloadedBytes: 0,
    verifiedBytes: 0,
    verifiedPieces: 0,
    blocksReceived: 0,
    blockTimeouts: 0,
    maxPipelineDepth: 0,
    handshakeSeen: false,
    bitfieldSeen: false,
    unchokeSeen: false,
  };

  const mergeSession = (target, delta) => {
    target.downloadedBytes += delta.downloadedBytes || 0;
    target.verifiedBytes += delta.verifiedBytes || 0;
    target.verifiedPieces += delta.verifiedPieces || 0;
    target.blocksReceived += delta.blocksReceived || 0;
    target.blockTimeouts += delta.blockTimeouts || 0;
    target.maxPipelineDepth = Math.max(target.maxPipelineDepth || 0, delta.maxPipelineDepth || 0);
    target.handshakeSeen = target.handshakeSeen || delta.handshakeSeen === true;
    target.bitfieldSeen = target.bitfieldSeen || delta.bitfieldSeen === true;
    target.unchokeSeen = target.unchokeSeen || delta.unchokeSeen === true;
  };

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
    const session = {
      downloadedBytes: 0,
      verifiedBytes: 0,
      verifiedPieces: 0,
      blocksReceived: 0,
      blockTimeouts: 0,
      maxPipelineDepth: 0,
      handshakeSeen: false,
      bitfieldSeen: false,
      unchokeSeen: false,
    };
    let idleCycles = 0;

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
      session.handshakeSeen = true;
      if (typeof context.onPeerSignal === 'function') {
        context.onPeerSignal('handshake', peerInfo);
      }
      logStage('bt_handshake_ok', {
        transport: (evt && evt.transport) || peer.connectedTransport || transport,
        ext: evt && evt.peerSupportsExtensions ? 1 : 0,
      });
    };

    const onBitfield = (evt) => {
      session.bitfieldSeen = true;
      if (typeof context.onPeerSignal === 'function') {
        context.onPeerSignal('bitfield', peerInfo);
      }
      logStage('bitfield_seen', {
        transport: peer.connectedTransport || transport,
        source: evt && evt.source ? evt.source : '',
        have: evt && Number.isInteger(evt.haveCount) ? evt.haveCount : '',
        pieces: evt && Number.isInteger(evt.pieceCount) ? evt.pieceCount : '',
      });
    };

    const onUnchoke = () => {
      session.unchokeSeen = true;
      if (typeof context.onPeerSignal === 'function') {
        context.onPeerSignal('unchoke', peerInfo);
      }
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

      if (context.options.downloadBitfieldTimeoutMs > 0 && !session.bitfieldSeen) {
        try {
          await peer.waitForBitfield(context.options.downloadBitfieldTimeoutMs);
          session.bitfieldSeen = true;
          if (typeof context.onPeerSignal === 'function') {
            context.onPeerSignal('bitfield', peerInfo);
          }
        } catch (bitfieldErr) {
          const trustedPeer = context.peerRuntime && context.peerRuntime.verifiedPieces > 0;
          if (!trustedPeer) {
            throw bitfieldErr;
          }
          logStage('bitfield_wait_skipped', {
            transport: peer.connectedTransport || transport,
            trusted: 1,
          });
        }
      }

      while (true) {
        throwIfStopped(context.options);

        if (countCompleted(context.completed) === context.meta.pieceCount) {
          break;
        }

        const pieceIndex = pickNextPiece(context, peer);
        if (pieceIndex === -1) {
          const holdPeer = typeof context.shouldHoldPeer === 'function'
            ? context.shouldHoldPeer(peerInfo, session, idleCycles)
            : false;
          if (holdPeer) {
            idleCycles += 1;
            // eslint-disable-next-line no-await-in-loop
            await sleep(context.options.peerIdleWaitMs);
            // eslint-disable-next-line no-continue
            continue;
          }
          break;
        }
        idleCycles = 0;

        context.inflightPieces.add(pieceIndex);

        const size = context.storage.pieceSize(pieceIndex);
        context.state.currentPiece = pieceIndex;
        let pieceWork = context.pieceWorkMap.get(pieceIndex);
        if (!pieceWork || pieceWork.size !== size || pieceWork.blockSize !== context.options.blockSize) {
          if (pieceWork && pieceWork.receivedBytes > 0) {
            context.state.partialPieceBytes = Math.max(0, context.state.partialPieceBytes - pieceWork.receivedBytes);
          }
          pieceWork = createPieceWork(pieceIndex, size, context.options.blockSize);
          context.pieceWorkMap.set(pieceIndex, pieceWork);
          context.state.partialPieces = context.pieceWorkMap.size;
          context.state.inflightBytes = context.state.partialPieceBytes;
        }
        pieceWork.lastTouchedAt = Date.now();

        try {
          const pipelineDepth = computeAdaptivePipelineDepth(context, context.peerRuntime || {}, session, pieceWork);
          context.state.pipelineDepth = pipelineDepth;
          session.maxPipelineDepth = Math.max(session.maxPipelineDepth || 0, pipelineDepth);

          // eslint-disable-next-line no-await-in-loop
          const piece = await peer.downloadPiece(pieceIndex, size, {
            blockSize: context.options.blockSize,
            timeoutMs: context.options.timeoutMs,
            blockTimeoutMs: context.options.downloadBlockTimeoutMs,
            unchokeTimeoutMs: context.options.downloadUnchokeTimeoutMs,
            pipelineDepth,
            pieceBuffer: pieceWork.buffer,
            receivedBlockOffsets: pieceWork.receivedOffsets,
            shouldStop: () => typeof context.options.shouldStop === 'function' && context.options.shouldStop(),
            onRequestStateChange: (evt) => {
              if (typeof context.onPeerRequestState === 'function') {
                context.onPeerRequestState(peerInfo, evt && Number.isInteger(evt.inFlight) ? evt.inFlight : 0);
              }
            },
            onBlock: (bytes, details = {}) => {
              if (details && details.isNewBlock === true) {
                pieceWork.receivedBytes += bytes;
                pieceWork.lastTouchedAt = Date.now();
                context.state.receivedBytes += bytes;
                context.state.partialPieceBytes += bytes;
                context.state.inflightBytes = context.state.partialPieceBytes;
                session.downloadedBytes += bytes;
                session.blocksReceived += 1;
                if (typeof context.onPeerSignal === 'function') {
                  context.onPeerSignal('data', peerInfo, bytes);
                }
              }
              context.emitStatus();
            },
            onBlockTimeout: (details = {}) => {
              session.blockTimeouts += 1;
              if (typeof context.onPeerSignal === 'function') {
                context.onPeerSignal('block-timeout', peerInfo, details);
              }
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
          session.verifiedPieces += 1;
          session.verifiedBytes += piece.length;
          if (pieceWork.receivedBytes > 0) {
            context.state.partialPieceBytes = Math.max(0, context.state.partialPieceBytes - pieceWork.receivedBytes);
            context.state.inflightBytes = context.state.partialPieceBytes;
          }
          context.pieceWorkMap.delete(pieceIndex);
          context.state.partialPieces = context.pieceWorkMap.size;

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
        } catch (err) {
          pieceWork.failures += 1;
          pieceWork.lastTouchedAt = Date.now();

          const isCorrupted = String(err.message || '').includes('SHA1 mismatch');
          const maxFailures = pieceWork.receivedBytes > 0
            ? (context.options.partialPieceMaxFailures + 2)
            : Math.max(2, Math.floor(context.options.partialPieceMaxFailures / 2));

          if (isCorrupted || pieceWork.failures >= maxFailures) {
            if (pieceWork.receivedBytes > 0) {
              context.state.partialPieceBytes = Math.max(0, context.state.partialPieceBytes - pieceWork.receivedBytes);
              context.state.inflightBytes = context.state.partialPieceBytes;
            }
            context.pieceWorkMap.delete(pieceIndex);
            context.state.partialPieces = context.pieceWorkMap.size;
          }

          throw err;
        } finally {
          context.inflightPieces.delete(pieceIndex);
          if (context.state.currentPiece === pieceIndex) {
            context.state.currentPiece = -1;
          }
        }
      }

      mergeSession(aggregateSession, session);
      return {
        transport: peer.connectedTransport || transport,
        ...session,
      };
    } catch (err) {
      if (isStopRequestedError(err)) throw err;
      transportErrors.push(`${transport}: ${err.message}`);
      mergeSession(aggregateSession, session);

      if (typeof context.onTransportFailed === 'function') {
        context.onTransportFailed(peerInfo, transport, err, {
          ...session,
        });
      }
    } finally {
      if (typeof context.onPeerRequestState === 'function') {
        context.onPeerRequestState(peerInfo, 0);
      }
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
  error.session = aggregateSession;
  throw error;
}

function defaultOptions(input = {}) {
  const timeoutMs = Number.isInteger(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 10000;
  const maxPeerConcurrency = Number.isInteger(input.maxPeerConcurrency) && input.maxPeerConcurrency > 0
    ? input.maxPeerConcurrency
    : 6;
  const netProfile = normalizeNetProfile(input.netProfile);
  const profileIsCn = netProfile === 'cn';
  const downloadPipelineDepthBase = Number.isInteger(input.downloadPipelineDepth) && input.downloadPipelineDepth > 0
    ? input.downloadPipelineDepth
    : Math.max(8, Math.min(24, maxPeerConcurrency * 2));
  const downloadPipelineDepthMinRaw = Number.isInteger(input.downloadPipelineDepthMin) && input.downloadPipelineDepthMin > 0
    ? input.downloadPipelineDepthMin
    : Math.max(4, Math.floor(downloadPipelineDepthBase / 2));
  const downloadPipelineDepthMaxRaw = Number.isInteger(input.downloadPipelineDepthMax) && input.downloadPipelineDepthMax > 0
    ? input.downloadPipelineDepthMax
    : Math.max(downloadPipelineDepthBase, Math.min(64, downloadPipelineDepthBase * 3));
  const downloadPipelineDepthMin = Math.max(1, downloadPipelineDepthMinRaw);
  const downloadPipelineDepthMax = Math.max(downloadPipelineDepthMin, downloadPipelineDepthMaxRaw);

  const metadataBootstrapTrackers = dedupeTrackerURLs(
    Array.isArray(input.metadataBootstrapTrackers) && input.metadataBootstrapTrackers.length > 0
      ? input.metadataBootstrapTrackers
      : defaultMetadataBootstrapTrackers(netProfile)
  );

  return {
    outDir: path.resolve(input.outDir || '/mnt/bt_share_192_168_1_140_1/BT'),
    port: Number.isInteger(input.port) && input.port > 0 ? input.port : 6881,
    timeoutMs,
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
    maxPeerConcurrency,
    preferIpv6: input.preferIpv6 === true,
    transportMode: typeof input.transportMode === 'string' ? input.transportMode : 'utp-preferred',
    allowTransportFallback: input.allowTransportFallback !== false,
    utpConnectTimeoutMs: Number.isInteger(input.utpConnectTimeoutMs) && input.utpConnectTimeoutMs > 0
      ? input.utpConnectTimeoutMs
      : 2500,
    utpRetransmitTimeoutMs: Number.isInteger(input.utpRetransmitTimeoutMs) && input.utpRetransmitTimeoutMs > 0
      ? input.utpRetransmitTimeoutMs
      : 900,
    downloadPipelineDepth: downloadPipelineDepthBase,
    downloadPipelineDepthMin,
    downloadPipelineDepthMax,
    downloadBlockTimeoutMs: Number.isInteger(input.downloadBlockTimeoutMs) && input.downloadBlockTimeoutMs > 0
      ? input.downloadBlockTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 6000 : 8000),
    downloadUnchokeTimeoutMs: Number.isInteger(input.downloadUnchokeTimeoutMs) && input.downloadUnchokeTimeoutMs > 0
      ? input.downloadUnchokeTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 3500 : 5000),
    downloadBitfieldTimeoutMs: Number.isInteger(input.downloadBitfieldTimeoutMs) && input.downloadBitfieldTimeoutMs > 0
      ? input.downloadBitfieldTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 3000 : 4500),
    peerIdleWaitMs: Number.isInteger(input.peerIdleWaitMs) && input.peerIdleWaitMs > 0
      ? input.peerIdleWaitMs
      : 250,
    peerIdleGraceCycles: Number.isInteger(input.peerIdleGraceCycles) && input.peerIdleGraceCycles > 0
      ? input.peerIdleGraceCycles
      : 6,
    partialPieceMaxFailures: Number.isInteger(input.partialPieceMaxFailures) && input.partialPieceMaxFailures > 0
      ? input.partialPieceMaxFailures
      : 6,
    shouldStop: typeof input.shouldStop === 'function' ? input.shouldStop : null,
    onLog: input.onLog,
    onEvent: input.onEvent,
    torrentPath: input.torrentPath || '',
    torrentBuffer: input.torrentBuffer || null,
    magnetURI: input.magnetURI || '',
    netProfile,
    metadataPreferTcpFirst: input.metadataPreferTcpFirst !== false,
    maxMetadataPeerConcurrency: Number.isInteger(input.maxMetadataPeerConcurrency) && input.maxMetadataPeerConcurrency > 0
      ? input.maxMetadataPeerConcurrency
      : Math.max(maxPeerConcurrency, profileIsCn ? 16 : 10),
    metadataConnectTimeoutMs: Number.isInteger(input.metadataConnectTimeoutMs) && input.metadataConnectTimeoutMs > 0
      ? input.metadataConnectTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 4500 : 6500),
    metadataExtensionTimeoutMs: Number.isInteger(input.metadataExtensionTimeoutMs) && input.metadataExtensionTimeoutMs > 0
      ? input.metadataExtensionTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 2200 : 3500),
    metadataPieceTimeoutMs: Number.isInteger(input.metadataPieceTimeoutMs) && input.metadataPieceTimeoutMs > 0
      ? input.metadataPieceTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 2600 : 4000),
    metadataDhtTimeoutMs: Number.isInteger(input.metadataDhtTimeoutMs) && input.metadataDhtTimeoutMs > 0
      ? input.metadataDhtTimeoutMs
      : timeoutMs,
    metadataDhtRetryRounds: Number.isInteger(input.metadataDhtRetryRounds) && input.metadataDhtRetryRounds > 0
      ? input.metadataDhtRetryRounds
      : (profileIsCn ? 2 : 1),
    metadataTrackerTimeoutMs: Number.isInteger(input.metadataTrackerTimeoutMs) && input.metadataTrackerTimeoutMs > 0
      ? input.metadataTrackerTimeoutMs
      : Math.min(timeoutMs, profileIsCn ? 6500 : timeoutMs),
    metadataTrackerOnlyFirst: input.metadataTrackerOnlyFirst !== false,
    enableMetadataTrackerBootstrap: input.enableMetadataTrackerBootstrap !== false,
    metadataTrackerBootstrapMin: Number.isInteger(input.metadataTrackerBootstrapMin) && input.metadataTrackerBootstrapMin > 0
      ? input.metadataTrackerBootstrapMin
      : (profileIsCn ? 4 : 2),
    metadataBootstrapTrackers,
    trackerAnnounceIpv4: typeof input.trackerAnnounceIpv4 === 'string' ? input.trackerAnnounceIpv4.trim() : '',
    trackerAnnounceIpv6: typeof input.trackerAnnounceIpv6 === 'string' ? input.trackerAnnounceIpv6.trim() : '',
  };
}

async function downloadTorrent(inputOptions = {}) {
  const options = defaultOptions(inputOptions);
  const logger = makeLogger(options);
  const peerId = generatePeerId();

  const state = {
    phase: 'initializing',
    metadataStage: '',
    metadataStrategy: '',
    metadataPeersTried: 0,
    metadataTransportAttempts: 0,
    metadataPeersFailed: 0,
    metadataTrackerCount: 0,
    metadataTrackerBootstrapInjected: 0,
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
    activeDownloadPeers: 0,
    effectivePeers: 0,
    penalizedPeers: 0,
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
    preferIpv6: options.preferIpv6 === true,
    runtimePreferIpv6: options.preferIpv6 === true,
    currentTransport: '',
    currentPeer: null,
    lastSuccessfulPeer: null,
    peerInventoryBySource: {},
    peerInventoryByFamily: {},
    peerAttemptsBySource: {},
    peerAttemptsByFamily: {},
    peerSuccessByFamily: {},
    peerConnectedByFamily: {},
    peerActiveByFamily: {},
    transportAttempts: {},
    transportSuccess: {},
    inflightRequests: 0,
    maxInflightRequests: 0,
    pipelineDepth: options.downloadPipelineDepth,
    activePeerPipelines: {},
    partialPieceBytes: 0,
    partialPieces: 0,
    nextPieceCursor: 0,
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

    const resolvedMeta = await resolveTorrentMeta(options, peerId, logger, state, (extra = {}) => {
      emitStatus(null, null, '', extra);
    });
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
    const pieceWorkMap = new Map();
    const peerRuntimeMap = new Map();
    const activePeerKeys = new Set();
    const peerInflightRequestMap = new Map();
    let dhtLookupInFlight = null;

    const refreshPeerPipelineSnapshot = () => {
      const entries = Array.from(peerInflightRequestMap.entries())
        .filter((entry) => Number(entry[1]) > 0)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 8);

      const pipelines = {};
      let inflightRequests = 0;
      for (const [key, count] of entries) {
        pipelines[key] = Number(count);
      }
      for (const count of peerInflightRequestMap.values()) {
        inflightRequests += Number(count || 0);
      }

      state.activePeerPipelines = pipelines;
      state.inflightRequests = inflightRequests;
      state.maxInflightRequests = Math.max(state.maxInflightRequests || 0, inflightRequests);
    };

    const refreshRuntimeStatus = () => {
      let effectivePeers = 0;
      let penalizedPeers = 0;
      const activeByFamily = {};

      for (const runtime of peerRuntimeMap.values()) {
        if ((runtime.verifiedPieces || 0) > 0 || (runtime.downloadedBytes || 0) > 0) {
          effectivePeers += 1;
        }
        if (runtime.penaltyUntil > Date.now()) {
          penalizedPeers += 1;
        }
      }

      for (const key of activePeerKeys.values()) {
        const runtime = peerRuntimeMap.get(key);
        if (!runtime) continue;
        bumpCounter(activeByFamily, runtime.family || 'unknown');
      }

      state.activeDownloadPeers = activePeerKeys.size;
      state.effectivePeers = effectivePeers;
      state.penalizedPeers = penalizedPeers;
      state.peerActiveByFamily = activeByFamily;
      refreshPeerPipelineSnapshot();
    };

    const cleanupStalePieceWork = () => {
      const now = Date.now();

      for (const [index, work] of pieceWorkMap.entries()) {
        if (completed[index]) {
          pieceWorkMap.delete(index);
          continue;
        }

        const staleAgeMs = work.receivedBytes > 0 ? (6 * 60 * 1000) : (90 * 1000);
        const maxFailures = work.receivedBytes > 0
          ? (options.partialPieceMaxFailures + 2)
          : Math.max(2, Math.floor(options.partialPieceMaxFailures / 2));
        const stale = (now - work.lastTouchedAt) > staleAgeMs;
        if (!stale && work.failures < maxFailures) continue;

        if (work.receivedBytes > 0) {
          state.partialPieceBytes = Math.max(0, state.partialPieceBytes - work.receivedBytes);
          state.inflightBytes = state.partialPieceBytes;
        }
        pieceWorkMap.delete(index);
      }

      state.partialPieces = pieceWorkMap.size;
    };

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
        const announced = await announceForPeers(
          meta.trackers,
          trackerParams,
          options.timeoutMs,
          {
            preferIpv6: options.preferIpv6 === true || state.runtimePreferIpv6 === true,
            announceIpv4: options.trackerAnnounceIpv4,
            announceIpv6: options.trackerAnnounceIpv6,
          }
        );
        trackerPeers = normalizePeerSet(announced.peers, 'tracker');
        trackerHistory = trackerHistory.concat(announced.results);

        for (const item of announced.results) {
          if (item.ok) {
            const fam = item.peerCountByFamily || {};
            logger.log(`[tracker] ok ${item.tracker} peers=${item.peerCount} ipv4=${fam.ipv4 || 0} ipv6=${fam.ipv6 || 0}`);
          }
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
      state.runtimePreferIpv6 = shouldPreferIpv6(options, state);
      peers = prioritizePeersByFamily(peers, state.runtimePreferIpv6);
      cleanupStalePieceWork();
      refreshRuntimeStatus();
      emitStatus(meta, completed, progressPath);

      if (peers.length === 0) {
        if (shouldQueryDht) {
          dhtLookupPromise = dhtLookupPromise || runDhtLookup(`round-${round}-bootstrap`);
          await dhtLookupPromise;
          peers = collectRoundPeers(trackerPeers);

          state.peersKnown = peers.length;
          state.peerInventoryBySource = summarizePeersBy(peers, (peer) => peer.source || 'unknown');
          state.peerInventoryByFamily = summarizePeersBy(peers, (peer) => peer.family || 'unknown');
          state.runtimePreferIpv6 = shouldPreferIpv6(options, state);
          peers = prioritizePeersByFamily(peers, state.runtimePreferIpv6);
          cleanupStalePieceWork();
          refreshRuntimeStatus();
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

      const buildRoundQueue = (candidatePeers) => {
        const now = Date.now();
        const rankedCandidates = prioritizePeersByFamily(candidatePeers, state.runtimePreferIpv6);
        const scored = rankedCandidates.map((peer) => {
          const runtime = ensurePeerRuntime(peerRuntimeMap, peer);
          const score = peerPriorityScore(peer, runtime, state, now);
          return {
            peer,
            runtime,
            score,
            penalized: runtime.penaltyUntil > now,
          };
        });

        const ordered = scored.sort((a, b) => {
          if (a.penalized !== b.penalized) return a.penalized ? 1 : -1;
          if (state.runtimePreferIpv6) {
            const aRank = a.peer.family === 'ipv6' ? 0 : 1;
            const bRank = b.peer.family === 'ipv6' ? 0 : 1;
            if (aRank !== bRank) return aRank - bRank;
          }
          if (a.score !== b.score) return b.score - a.score;
          return 0;
        });

        const queue = [];
        const ready = ordered.filter((entry) => !entry.penalized);
        const delayed = ordered.filter((entry) => entry.penalized);
        for (const entry of ready) {
          queue.push(entry.peer);
        }

        const minQueue = Math.max(options.maxPeerConcurrency * 2, 6);
        if (queue.length < minQueue) {
          for (const entry of delayed) {
            queue.push(entry.peer);
            if (queue.length >= minQueue) break;
          }
        }

        state.penalizedPeers = delayed.length;
        return queue;
      };

      const processPeer = async (peer) => {
        throwIfStopped(options);
        if (countCompleted(completed) === meta.pieceCount) return;

        const runtime = ensurePeerRuntime(peerRuntimeMap, peer);
        const runtimeKey = runtime.key;
        state.peersTried += 1;
        runtime.attempts += 1;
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

        if (options.enableUtpProbe && !probedUtp.has(runtimeKey) && state.utpProbed < options.maxUtpProbes) {
          probedUtp.add(runtimeKey);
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

        const closePeerSession = () => {
          runtime.active = false;
          runtime.currentInflight = 0;
          activePeerKeys.delete(runtimeKey);
          peerInflightRequestMap.delete(runtimeKey);
          refreshRuntimeStatus();
        };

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
            pieceWorkMap,
            peerRuntime: runtime,
            addDiscoveredPeers,
            emitStatus: () => emitStatus(meta, completed, progressPath),
            shouldHoldPeer: (_peerInfo, session, idleCycles) => {
              const graceCycles = computePeerIdleGraceCycles({
                options,
                pieceWorkMap,
              }, runtime, session || {});
              if (idleCycles >= graceCycles) return false;

              const remainingPieces = Math.max(0, meta.pieceCount - countCompleted(completed));
              const hasQualitySignal = runtime.verifiedPieces > 0
                || (session && session.verifiedPieces > 0)
                || (session && session.downloadedBytes > 0)
                || (session && session.handshakeSeen && session.unchokeSeen);
              if (!hasQualitySignal) return false;

              const inEndgame = remainingPieces <= Math.max(2, options.maxPeerConcurrency * 2);
              return inflightPieces.size > 0 || pieceWorkMap.size > 0 || inEndgame;
            },
            onPeerSignal: (signal) => {
              if (signal === 'handshake') runtime.handshakeSeen += 1;
              if (signal === 'bitfield') runtime.bitfieldSeen += 1;
              if (signal === 'unchoke') runtime.unchokeSeen += 1;
              if (signal === 'block-timeout') {
                runtime.blockTimeoutStreak += 1;
              }
            },
            onPeerRequestState: (_peerInfo, inFlight) => {
              const safeInFlight = Number.isInteger(inFlight) && inFlight >= 0 ? inFlight : 0;
              runtime.currentInflight = safeInFlight;
              runtime.maxInflight = Math.max(runtime.maxInflight || 0, safeInFlight);
              if (safeInFlight > 0) {
                peerInflightRequestMap.set(runtimeKey, safeInFlight);
              } else {
                peerInflightRequestMap.delete(runtimeKey);
              }
              refreshRuntimeStatus();
            },
            onTransportAttempt: (_peerInfo, transport) => {
              state.currentTransport = transport;
              bumpCounter(state.transportAttempts, transport);
              emitStatus(meta, completed, progressPath);
            },
            onTransportConnected: (_peerInfo, transport) => {
              state.currentTransport = transport;
              runtime.connected += 1;
              runtime.active = true;
              activePeerKeys.add(runtimeKey);
              bumpCounter(state.peerConnectedByFamily, peer.family || 'unknown');
              if (transport === 'utp') {
                state.utpSuccesses += 1;
                state.preferTcpFallback = false;
                state.disableUtpTemporarily = false;
              }
              refreshRuntimeStatus();
              emitStatus(meta, completed, progressPath);
            },
            onTransportFailed: (_peerInfo, transport, _err, session) => {
              if (transport === 'utp') {
                state.utpFailures += 1;
                maybeAdjustTransportBias('connect');
              }
            },
          });

          closePeerSession();

          if ((downloadResult.downloadedBytes || 0) > 0 || (downloadResult.verifiedPieces || 0) > 0) {
            state.peersSucceeded += 1;
            runtime.sessionsSucceeded += 1;
            runtime.noDataSessions = 0;
            runtime.downloadedBytes += downloadResult.downloadedBytes || 0;
            runtime.blocksReceived += downloadResult.blocksReceived || 0;
            runtime.verifiedBytes += downloadResult.verifiedBytes || 0;
            runtime.verifiedPieces += downloadResult.verifiedPieces || 0;
            runtime.penaltyPoints = Math.max(0, runtime.penaltyPoints - 3);
            runtime.penaltyUntil = 0;
            if ((downloadResult.blockTimeouts || 0) === 0) {
              runtime.blockTimeoutStreak = Math.max(0, runtime.blockTimeoutStreak - 2);
            } else {
              runtime.blockTimeoutStreak = Math.max(0, runtime.blockTimeoutStreak - 1);
            }
            runtime.lastSuccessAt = Date.now();
            bumpCounter(state.peerSuccessByFamily, peer.family || 'unknown');
          } else {
            runtime.noDataSessions += 1;
            if (runtime.noDataSessions >= 2) {
              runtime.penaltyPoints += 2;
              runtime.penaltyUntil = Math.max(runtime.penaltyUntil, Date.now() + 12 * 1000);
            }
          }

          if (downloadResult && downloadResult.transport) {
            state.currentTransport = downloadResult.transport;
            bumpCounter(state.transportSuccess, downloadResult.transport);
            state.lastSuccessfulPeer = {
              ...currentPeerSnapshot,
              transport: downloadResult.transport,
            };
          }
          refreshRuntimeStatus();
          emitStatus(meta, completed, progressPath);
        } catch (err) {
          closePeerSession();
          if (isStopRequestedError(err)) throw err;

          const failureClass = classifyPeerFailure(err);
          if (failureClass === 'block-timeout') runtime.blockTimeoutStreak += 1;
          else if (failureClass === 'timeout' || failureClass === 'peer-timeout' || failureClass === 'unchoke-timeout') {
            runtime.blockTimeoutStreak = Math.max(0, runtime.blockTimeoutStreak - 1);
          } else {
            runtime.blockTimeoutStreak = 0;
          }

          const penalty = penaltyForFailure(failureClass, runtime);
          runtime.sessionsFailed += 1;
          runtime.lastFailureClass = failureClass;
          runtime.lastFailureAt = Date.now();
          runtime.penaltyPoints += penalty.points;
          runtime.penaltyUntil = Math.max(runtime.penaltyUntil, Date.now() + penalty.cooldownMs);
          if (err && err.session) {
            runtime.downloadedBytes += err.session.downloadedBytes || 0;
            runtime.blocksReceived += err.session.blocksReceived || 0;
            runtime.verifiedBytes += err.session.verifiedBytes || 0;
            runtime.verifiedPieces += err.session.verifiedPieces || 0;
          }

          logger.log(`[peer ${formatPeerLabel(peer)}] ${err.message}`);
          logger.log(`[peer-penalty] ${formatPeerLabel(peer)} class=${failureClass} cooldownMs=${penalty.cooldownMs} points=${runtime.penaltyPoints}`);
          refreshRuntimeStatus();
        }
      };

      const peerQueue = buildRoundQueue(peers);
      const workerCount = Math.max(1, Math.min(options.maxPeerConcurrency, peerQueue.length));
      logger.log(`[round ${round}] dialing peers=${peerQueue.length} concurrency=${workerCount} preferIpv6=${state.runtimePreferIpv6 ? 1 : 0} penalized=${state.penalizedPeers || 0}`);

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
      cleanupStalePieceWork();
      refreshRuntimeStatus();
      emitStatus(meta, completed, progressPath);
    }

    if (dhtLookupInFlight) {
      await dhtLookupInFlight;
    }
    cleanupStalePieceWork();
    refreshRuntimeStatus();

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
          }, options.timeoutMs, {
            preferIpv6: options.preferIpv6 === true || state.runtimePreferIpv6 === true,
            announceIpv4: options.trackerAnnounceIpv4,
            announceIpv6: options.trackerAnnounceIpv6,
          });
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
