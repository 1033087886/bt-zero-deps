'use strict';

const path = require('path');
const crypto = require('crypto');

const { downloadTorrent } = require('./engine');
const { parseTorrentBuffer } = require('./torrent');

function createTaskId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function sanitizeOutDir(baseOutDir, requestedOutDir) {
  if (!requestedOutDir || typeof requestedOutDir !== 'string') {
    return path.resolve(baseOutDir);
  }

  return path.resolve(requestedOutDir);
}

function summarizeMeta(meta) {
  if (!meta) return null;
  return {
    name: meta.name,
    infoHashHex: meta.infoHashHex,
    totalLength: meta.totalLength,
    pieceLength: meta.pieceLength,
    pieceCount: meta.pieceCount,
    trackers: meta.trackers,
    files: meta.files,
    isPrivate: Boolean(meta.isPrivate),
  };
}

class DownloadTask {
  constructor(options) {
    this.id = createTaskId();
    this.createdAt = new Date().toISOString();
    this.updatedAt = this.createdAt;

    this.kind = options.kind;
    this.outDir = options.outDir;

    this.torrentBuffer = options.torrentBuffer || null;
    this.torrentName = options.torrentName || '';
    this.magnetURI = options.magnetURI || '';

    this.state = 'idle';
    this.error = '';
    this.logs = [];
    this.status = null;
    this.meta = options.meta || null;
    this.result = null;

    this.stopRequested = false;
    this.runPromise = null;

    this.maxLogs = 400;
  }

  touch() {
    this.updatedAt = new Date().toISOString();
  }

  addLog(line) {
    const text = String(line);
    this.logs.push({
      at: new Date().toISOString(),
      line: text,
    });

    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    this.touch();
  }

  applyEvent(evt) {
    if (!evt || typeof evt !== 'object') return;

    if (evt.type === 'status' && evt.status) {
      this.status = evt.status;
      this.touch();
      return;
    }

    if (evt.type === 'meta' && evt.meta) {
      this.meta = {
        ...evt.meta,
      };
      this.touch();
      return;
    }

    if (evt.type === 'metadata-ready' && evt.name && !this.meta) {
      this.meta = {
        name: evt.name,
        infoHashHex: evt.infoHashHex,
        totalLength: evt.totalLength,
        pieceCount: evt.pieceCount,
      };
      this.touch();
    }
  }

  async start(engineDefaults = {}) {
    if (this.runPromise) {
      return false;
    }

    this.stopRequested = false;
    this.error = '';
    this.state = 'running';
    this.result = null;
    this.touch();

    const run = downloadTorrent({
      ...engineDefaults,
      torrentBuffer: this.torrentBuffer,
      magnetURI: this.magnetURI,
      outDir: this.outDir,
      shouldStop: () => this.stopRequested,
      onLog: (line) => this.addLog(line),
      onEvent: (evt) => this.applyEvent(evt),
    })
      .then((result) => {
        this.result = result;
        if (result && result.meta) {
          this.meta = summarizeMeta(result.meta);
        }

        if (result && result.stopped) {
          this.state = 'stopped';
        } else if (result && result.done) {
          this.state = 'completed';
        } else {
          this.state = 'incomplete';
        }

        this.touch();
        return result;
      })
      .catch((err) => {
        this.state = 'error';
        this.error = err.message;
        this.addLog(`Fatal: ${err.message}`);
        this.touch();
        return {
          code: 1,
          done: false,
          stopped: false,
          error: err.message,
        };
      })
      .finally(() => {
        this.runPromise = null;
      });

    this.runPromise = run;
    return true;
  }

  stop() {
    if (!this.runPromise) {
      return false;
    }
    this.stopRequested = true;
    this.state = 'stopping';
    this.touch();
    return true;
  }

  async resume(engineDefaults = {}) {
    if (this.runPromise) {
      return false;
    }
    return this.start(engineDefaults);
  }

  toSummary() {
    return {
      id: this.id,
      kind: this.kind,
      state: this.state,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      outDir: this.outDir,
      torrentName: this.meta ? this.meta.name : this.torrentName,
      infoHashHex: this.meta ? this.meta.infoHashHex : (this.status ? this.status.infoHashHex : ''),
      error: this.error || (this.status ? this.status.error : ''),
      progress: this.status ? {
        phase: this.status.phase,
        percent: this.status.percent,
        speedBytes: this.status.speedBytes,
        peersKnown: this.status.peersKnown,
        peersSucceeded: this.status.peersSucceeded,
        peersTried: this.status.peersTried,
        completedPieces: this.status.completedPieces,
        pieceCount: this.status.pieceCount,
        visibleDone: this.status.visibleDone,
        totalLength: this.status.totalLength,
      } : null,
    };
  }

  toDetail() {
    return {
      ...this.toSummary(),
      status: this.status,
      meta: this.meta,
      magnetURI: this.kind === 'magnet' ? this.magnetURI : '',
      logs: this.logs.slice(-200),
      canStart: !this.runPromise && (this.state === 'idle' || this.state === 'incomplete' || this.state === 'stopped' || this.state === 'error'),
      canStop: Boolean(this.runPromise),
      canResume: !this.runPromise && (this.state === 'stopped' || this.state === 'incomplete' || this.state === 'error'),
    };
  }
}

class TaskManager {
  constructor(options = {}) {
    this.baseOutDir = path.resolve(options.baseOutDir || '/mnt/bt_share_192_168_1_140_1/BT');
    this.engineDefaults = {
      timeoutMs: Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10000,
      blockSize: Number.isInteger(options.blockSize) && options.blockSize > 0 ? options.blockSize : 16 * 1024,
      maxRounds: Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : 3,
      port: Number.isInteger(options.port) && options.port > 0 ? options.port : 6881,
      enableDht: options.enableDht !== false,
      enablePex: options.enablePex !== false,
      enableUtpProbe: options.enableUtpProbe !== false,
      maxDhtQueries: Number.isInteger(options.maxDhtQueries) && options.maxDhtQueries > 0 ? options.maxDhtQueries : 40,
      maxDhtPeers: Number.isInteger(options.maxDhtPeers) && options.maxDhtPeers > 0 ? options.maxDhtPeers : 200,
      maxUtpProbes: Number.isInteger(options.maxUtpProbes) && options.maxUtpProbes > 0 ? options.maxUtpProbes : 20,
      maxPeerConcurrency: Number.isInteger(options.maxPeerConcurrency) && options.maxPeerConcurrency > 0
        ? options.maxPeerConcurrency
        : 6,
      transportMode: typeof options.transportMode === 'string' ? options.transportMode : 'utp-preferred',
      allowTransportFallback: options.allowTransportFallback !== false,
      utpConnectTimeoutMs: Number.isInteger(options.utpConnectTimeoutMs) && options.utpConnectTimeoutMs > 0
        ? options.utpConnectTimeoutMs
        : 2500,
      utpRetransmitTimeoutMs: Number.isInteger(options.utpRetransmitTimeoutMs) && options.utpRetransmitTimeoutMs > 0
        ? options.utpRetransmitTimeoutMs
        : 900,
    };

    this.tasks = new Map();
  }

  createFromMagnet(magnetURI, outDir) {
    const task = new DownloadTask({
      kind: 'magnet',
      magnetURI,
      outDir: sanitizeOutDir(this.baseOutDir, outDir),
    });

    this.tasks.set(task.id, task);
    return task;
  }

  createFromTorrentBuffer(torrentBuffer, torrentName, outDir) {
    let previewMeta = null;
    try {
      previewMeta = summarizeMeta(parseTorrentBuffer(torrentBuffer));
    } catch (_) {
      previewMeta = null;
    }

    const task = new DownloadTask({
      kind: 'torrent',
      torrentBuffer: Buffer.from(torrentBuffer),
      torrentName: torrentName || '',
      outDir: sanitizeOutDir(this.baseOutDir, outDir),
      meta: previewMeta,
    });

    this.tasks.set(task.id, task);
    return task;
  }

  getTask(id) {
    return this.tasks.get(id) || null;
  }

  listTasks() {
    const items = Array.from(this.tasks.values()).map((task) => task.toSummary());
    items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return items;
  }

  async startTask(id) {
    const task = this.getTask(id);
    if (!task) return false;
    return task.start(this.engineDefaults);
  }

  stopTask(id) {
    const task = this.getTask(id);
    if (!task) return false;
    return task.stop();
  }

  async resumeTask(id) {
    const task = this.getTask(id);
    if (!task) return false;
    return task.resume(this.engineDefaults);
  }
}

module.exports = {
  TaskManager,
};
