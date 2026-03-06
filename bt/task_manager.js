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
const DELETE_WITH_STOP_STATES = new Set(['running', 'stopping']);
const DEFAULT_STOP_TIMEOUT_MS = 30000;
const DELETE_VERIFY_RETRIES = 12;
const DELETE_VERIFY_DELAY_MS = 120;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    this.engineOptions = options.engineOptions && typeof options.engineOptions === 'object'
      ? { ...options.engineOptions }
      : {};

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
      ...this.engineOptions,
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
      preferIpv6: this.engineOptions.preferIpv6 === true,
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
      canDelete: DELETABLE_TASK_STATES.has(this.state) || DELETE_WITH_STOP_STATES.has(this.state),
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
      netProfile: typeof options.netProfile === 'string' ? options.netProfile : 'cn',
      allowTransportFallback: options.allowTransportFallback !== false,
      utpConnectTimeoutMs: Number.isInteger(options.utpConnectTimeoutMs) && options.utpConnectTimeoutMs > 0
        ? options.utpConnectTimeoutMs
        : 2500,
      utpRetransmitTimeoutMs: Number.isInteger(options.utpRetransmitTimeoutMs) && options.utpRetransmitTimeoutMs > 0
        ? options.utpRetransmitTimeoutMs
        : 900,
      preferIpv6: options.preferIpv6 === true,
    };

    this.tasks = new Map();
  }

  createFromMagnet(magnetURI, outDir, taskOptions = {}) {
    const task = new DownloadTask({
      kind: 'magnet',
      magnetURI,
      outDir: sanitizeOutDir(this.baseOutDir, outDir),
      engineOptions: {
        preferIpv6: taskOptions.preferIpv6 === true,
      },
    });

    this.tasks.set(task.id, task);
    return task;
  }

  createFromTorrentBuffer(torrentBuffer, torrentName, outDir, taskOptions = {}) {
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
      engineOptions: {
        preferIpv6: taskOptions.preferIpv6 === true,
      },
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

  resolveTaskOutDir(task) {
    return path.resolve(task.outDir || this.baseOutDir);
  }

  collectTaskMetaFiles(task) {
    const output = [];
    const seen = new Set();
    const sources = [];

    if (task.meta && Array.isArray(task.meta.files)) {
      sources.push(task.meta.files);
    }
    if (task.result && task.result.meta && Array.isArray(task.result.meta.files)) {
      sources.push(task.result.meta.files);
    }

    for (const list of sources) {
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.pathParts) || entry.pathParts.length === 0) continue;
        const key = entry.pathParts.join('\0');
        if (seen.has(key)) continue;
        seen.add(key);
        output.push(entry);
      }
    }

    return output;
  }

  collectTaskNames(task) {
    const names = new Set();
    const addName = (name) => {
      if (typeof name !== 'string') return;
      const trimmed = name.trim();
      if (!trimmed) return;
      names.add(trimmed);
    };

    addName(task.meta && task.meta.name);
    addName(task.result && task.result.meta && task.result.meta.name);
    addName(task.status && task.status.torrentName);
    addName(task.result && task.result.finalStatus && task.result.finalStatus.torrentName);
    addName(task.torrentName);

    return Array.from(names.values());
  }

  collectTaskInfoHashes(task) {
    const infoHashes = new Set();
    const addHash = (value) => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (!trimmed) return;
      infoHashes.add(trimmed);
    };

    addHash(task.meta && task.meta.infoHashHex);
    addHash(task.result && task.result.meta && task.result.meta.infoHashHex);
    addHash(task.status && task.status.infoHashHex);
    addHash(task.result && task.result.finalStatus && task.result.finalStatus.infoHashHex);

    return Array.from(infoHashes.values());
  }

  collectTaskOutputTargets(task) {
    const outDir = this.resolveTaskOutDir(task);
    const targets = new Set();
    const metaFiles = this.collectTaskMetaFiles(task);

    for (const entry of metaFiles) {
      const safeParts = entry.pathParts.map((part) => sanitizePathPart(part));
      const filePath = path.resolve(outDir, ...safeParts);
      if (!isInsideDir(outDir, filePath)) continue;
      if (filePath === outDir) continue;
      targets.add(filePath);
    }

    return Array.from(targets.values());
  }

  collectTaskOutputRootTargets(task) {
    const outDir = this.resolveTaskOutDir(task);
    const targets = new Set();
    const metaFiles = this.collectTaskMetaFiles(task);

    for (const entry of metaFiles) {
      const rootPart = sanitizePathPart(entry.pathParts[0]);
      const rootPath = path.resolve(outDir, rootPart);
      if (!isInsideDir(outDir, rootPath)) continue;
      if (rootPath === outDir || rootPath === this.baseOutDir) continue;
      targets.add(rootPath);
    }

    if (targets.size > 0) {
      return Array.from(targets.values());
    }

    for (const name of this.collectTaskNames(task)) {
      const fallback = path.resolve(outDir, sanitizePathPart(name));
      if (!isInsideDir(outDir, fallback)) continue;
      if (fallback === outDir || fallback === this.baseOutDir) continue;
      targets.add(fallback);
    }

    return Array.from(targets.values());
  }

  async collectTaskProgressTargets(task) {
    const outDir = this.resolveTaskOutDir(task);
    const candidates = new Set();

    if (task.result && typeof task.result.progressPath === 'string' && task.result.progressPath) {
      candidates.add(task.result.progressPath);
    }
    if (task.status && typeof task.status.progressPath === 'string' && task.status.progressPath) {
      candidates.add(task.status.progressPath);
    }
    if (task.result && task.result.finalStatus && typeof task.result.finalStatus.progressPath === 'string' && task.result.finalStatus.progressPath) {
      candidates.add(task.result.finalStatus.progressPath);
    }

    const names = this.collectTaskNames(task);
    const infoHashes = this.collectTaskInfoHashes(task);
    for (const infoHashHex of infoHashes) {
      if (names.length === 0) {
        candidates.add(defaultProgressPath(outDir, 'torrent', infoHashHex));
      } else {
        for (const name of names) {
          candidates.add(defaultProgressPath(outDir, name, infoHashHex));
        }
      }
    }

    if (infoHashes.length > 0) {
      let fileNames = [];
      try {
        fileNames = await fs.promises.readdir(outDir);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }

      for (const fileName of fileNames) {
        if (typeof fileName !== 'string' || !fileName.startsWith('.')) continue;
        for (const infoHashHex of infoHashes) {
          if (fileName.endsWith(`.${infoHashHex}.bt-progress.json`)) {
            candidates.add(path.join(outDir, fileName));
          }
        }
      }
    }

    const targets = [];
    for (const candidate of candidates.values()) {
      const progressPath = path.resolve(candidate);
      if (!isInsideDir(outDir, progressPath)) continue;
      if (progressPath === this.baseOutDir || progressPath === outDir) continue;
      targets.push(progressPath);
    }

    return targets;
  }

  async pathExists(targetPath) {
    try {
      await fs.promises.lstat(targetPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
  }

  async waitForPathMissing(targetPath) {
    for (let attempt = 0; attempt <= DELETE_VERIFY_RETRIES; attempt += 1) {
      const exists = await this.pathExists(targetPath);
      if (!exists) return;
      if (attempt === DELETE_VERIFY_RETRIES) {
        throw new Error(`Delete verification failed, path still exists: ${targetPath}`);
      }
      // SMB mount metadata visibility may lag briefly after rm(2).
      // eslint-disable-next-line no-await-in-loop
      await sleep(DELETE_VERIFY_DELAY_MS);
    }
  }

  async removePathAndVerify(targetPath, options = {}) {
    const existedBefore = await this.pathExists(targetPath);
    await fs.promises.rm(targetPath, {
      recursive: options.recursive === true,
      force: true,
      maxRetries: 4,
      retryDelay: 100,
    });
    if (existedBefore) {
      await this.waitForPathMissing(targetPath);
    }
    return existedBefore;
  }

  async waitForTaskStop(task, timeoutMs) {
    if (!task.runPromise) return;

    const waitMs = Number.isInteger(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_STOP_TIMEOUT_MS;

    let timer = null;
    try {
      await Promise.race([
        task.runPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(createTaskError('TASK_STOP_TIMEOUT', 409, `Task did not stop within ${waitMs}ms`));
          }, waitMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async deleteTaskFiles(task) {
    const outputTargets = this.collectTaskOutputTargets(task);
    const outputRootTargets = this.collectTaskOutputRootTargets(task);
    const progressTargets = await this.collectTaskProgressTargets(task);
    const deletedPaths = [];
    const outputDeleteTargets = outputRootTargets.length > 0 ? outputRootTargets : outputTargets;

    const outputSorted = outputDeleteTargets.sort((a, b) => b.length - a.length);
    for (const outputPath of outputSorted) {
      // eslint-disable-next-line no-await-in-loop
      const removed = await this.removePathAndVerify(outputPath, { recursive: true });
      if (removed) {
        deletedPaths.push(outputPath);
      }
    }

    for (const progressPath of progressTargets) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const stat = await fs.promises.lstat(progressPath);
        if (stat.isDirectory()) continue;
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }

      // eslint-disable-next-line no-await-in-loop
      const removed = await this.removePathAndVerify(progressPath, { recursive: false });
      if (removed) {
        deletedPaths.push(progressPath);
      }
    }

    return deletedPaths;
  }

  async deleteTask(id, options = {}) {
    const task = this.getTask(id);
    if (!task) {
      throw createTaskError('TASK_NOT_FOUND', 404, 'Task not found');
    }

    const stopAndDelete = options.stopAndDelete !== false;
    const stopTimeoutMs = Number.isInteger(options.stopTimeoutMs) && options.stopTimeoutMs > 0
      ? options.stopTimeoutMs
      : DEFAULT_STOP_TIMEOUT_MS;
    let waitedForStop = false;

    if (task.runPromise || DELETE_WITH_STOP_STATES.has(task.state)) {
      if (!stopAndDelete) {
        throw createTaskError('TASK_RUNNING', 409, 'Task is still running. Stop it before deleting.');
      }

      task.stop();
      waitedForStop = true;
      await this.waitForTaskStop(task, stopTimeoutMs);
    }

    if (task.state === 'stopping' && !task.runPromise) {
      task.state = 'stopped';
      task.touch();
    }

    if (task.runPromise || DELETE_WITH_STOP_STATES.has(task.state)) {
      throw createTaskError('TASK_RUNNING', 409, 'Task is still running. Stop+delete is not finished yet, please retry.');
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
      waitedForStop,
      deletedPaths,
    };
  }
}

module.exports = {
  TaskManager,
};
