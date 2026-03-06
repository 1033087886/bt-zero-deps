'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { downloadTorrent } = require('./engine');
const { defaultProgressPath } = require('./progress');
const { sanitizePathPart } = require('./storage');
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

const DELETABLE_TASK_STATES = new Set(['idle', 'completed', 'error', 'stopped', 'incomplete']);

function isInsideDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir);
  const candidate = path.resolve(candidatePath);
  return candidate === base || candidate.startsWith(`${base}${path.sep}`);
}

function createTaskError(code, statusCode, message) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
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
      canDelete: !this.runPromise && DELETABLE_TASK_STATES.has(this.state),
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

  collectTaskOutputTargets(task) {
    const outDir = path.resolve(task.outDir || this.baseOutDir);
    const targets = new Set();
    const metaFiles = task.meta && Array.isArray(task.meta.files) ? task.meta.files : [];

    for (const entry of metaFiles) {
      if (!entry || !Array.isArray(entry.pathParts) || entry.pathParts.length === 0) continue;
      const safeParts = entry.pathParts.map((part) => sanitizePathPart(part));
      const filePath = path.resolve(outDir, ...safeParts);
      if (!isInsideDir(outDir, filePath)) continue;
      if (filePath === outDir) continue;
      targets.add(filePath);
    }

    return Array.from(targets.values());
  }

  collectTaskProgressTargets(task) {
    const outDir = path.resolve(task.outDir || this.baseOutDir);
    const candidates = new Set();

    if (task.result && typeof task.result.progressPath === 'string' && task.result.progressPath) {
      candidates.add(task.result.progressPath);
    }
    if (task.status && typeof task.status.progressPath === 'string' && task.status.progressPath) {
      candidates.add(task.status.progressPath);
    }
    if (task.meta && task.meta.infoHashHex) {
      candidates.add(defaultProgressPath(outDir, task.meta.name || task.torrentName || 'torrent', task.meta.infoHashHex));
    }

    const targets = [];
    for (const candidate of candidates.values()) {
      const progressPath = path.resolve(candidate);
      if (!isInsideDir(outDir, progressPath)) continue;
      if (progressPath === this.baseOutDir) continue;
      if (progressPath === outDir) continue;
      targets.push(progressPath);
    }

    return targets;
  }

  async deleteTaskFiles(task) {
    const outDir = path.resolve(task.outDir || this.baseOutDir);
    const outputTargets = this.collectTaskOutputTargets(task);
    const progressTargets = this.collectTaskProgressTargets(task);
    const deletedPaths = [];
    const candidateDirs = new Set();

    for (const filePath of outputTargets) {
      await fs.promises.rm(filePath, {
        recursive: true,
        force: true,
      });
      deletedPaths.push(filePath);

      let dirPath = path.dirname(filePath);
      while (isInsideDir(outDir, dirPath) && dirPath !== outDir) {
        candidateDirs.add(dirPath);
        const parent = path.dirname(dirPath);
        if (parent === dirPath) break;
        dirPath = parent;
      }
    }

    for (const progressPath of progressTargets) {
      try {
        const stat = await fs.promises.lstat(progressPath);
        if (stat.isDirectory()) continue;
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }

      await fs.promises.rm(progressPath, { force: true });
      deletedPaths.push(progressPath);
    }

    const dirsDesc = Array.from(candidateDirs.values()).sort((a, b) => b.length - a.length);
    for (const dirPath of dirsDesc) {
      if (dirPath === outDir || dirPath === this.baseOutDir) continue;
      try {
        await fs.promises.rmdir(dirPath);
      } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY')) {
          throw err;
        }
      }
    }

    return deletedPaths;
  }

  async deleteTask(id, options = {}) {
    const task = this.getTask(id);
    if (!task) {
      throw createTaskError('TASK_NOT_FOUND', 404, 'Task not found');
    }

    if (task.runPromise || task.state === 'running' || task.state === 'stopping') {
      throw createTaskError('TASK_RUNNING', 409, 'Task is still running. Stop it before deleting.');
    }

    if (!DELETABLE_TASK_STATES.has(task.state)) {
      throw createTaskError('TASK_STATE_NOT_DELETABLE', 409, `Task in state "${task.state}" cannot be deleted right now`);
    }

    const deleteFiles = options.deleteFiles === true;
    let deletedPaths = [];
    if (deleteFiles) {
      deletedPaths = await this.deleteTaskFiles(task);
    }

    this.tasks.delete(id);
    return {
      id: task.id,
      state: task.state,
      deleteFiles,
      deletedPaths,
    };
  }
}

module.exports = {
  TaskManager,
};
