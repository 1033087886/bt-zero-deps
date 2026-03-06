'use strict';

const fs = require('fs');
const path = require('path');

function toBitset(completed) {
  const bytes = Buffer.alloc(Math.ceil(completed.length / 8));
  for (let i = 0; i < completed.length; i += 1) {
    if (!completed[i]) continue;
    const byteIndex = Math.floor(i / 8);
    const bitIndex = i % 8;
    bytes[byteIndex] |= (0x80 >> bitIndex);
  }
  return bytes;
}

function fromBitset(bitsetBase64, pieceCount) {
  const output = Array(pieceCount).fill(false);
  if (!bitsetBase64) return output;

  const bytes = Buffer.from(bitsetBase64, 'base64');
  for (let i = 0; i < pieceCount; i += 1) {
    const byteIndex = Math.floor(i / 8);
    const bitIndex = i % 8;
    const byte = bytes[byteIndex] || 0;
    output[i] = (byte & (0x80 >> bitIndex)) !== 0;
  }
  return output;
}

function countCompleted(completed) {
  let count = 0;
  for (const item of completed) {
    if (item) count += 1;
  }
  return count;
}

function safeName(input) {
  return String(input || 'torrent')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 80) || 'torrent';
}

function defaultProgressPath(outDir, torrentName, infoHashHex) {
  const fileName = `.${safeName(torrentName)}.${infoHashHex}.bt-progress.json`;
  return path.join(path.resolve(outDir), fileName);
}

class ProgressStore {
  constructor(filePath, infoHashHex, pieceCount) {
    this.filePath = filePath;
    this.infoHashHex = infoHashHex;
    this.pieceCount = pieceCount;
    this._saveChain = Promise.resolve();
  }

  async load() {
    let raw;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return Array(this.pieceCount).fill(false);
      }
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Progress file is not valid JSON: ${this.filePath}`);
    }

    if (parsed.infoHash !== this.infoHashHex) {
      throw new Error(`Progress infoHash mismatch: ${this.filePath}`);
    }
    if (parsed.pieceCount !== this.pieceCount) {
      throw new Error(`Progress pieceCount mismatch: ${this.filePath}`);
    }

    const completed = fromBitset(parsed.completedBitset, this.pieceCount);
    return completed;
  }

  async save(completed, extra = {}) {
    if (!Array.isArray(completed) || completed.length !== this.pieceCount) {
      throw new Error('Invalid completed array when saving progress');
    }

    const payload = {
      version: 1,
      infoHash: this.infoHashHex,
      pieceCount: this.pieceCount,
      completedCount: countCompleted(completed),
      completedBitset: toBitset(completed).toString('base64'),
      updatedAt: new Date().toISOString(),
      ...extra,
    };

    const json = JSON.stringify(payload, null, 2);
    this._saveChain = this._saveChain.then(async () => {
      const dir = path.dirname(this.filePath);
      await fs.promises.mkdir(dir, { recursive: true });

      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmpPath, json, 'utf8');

      try {
        await fs.promises.rename(tmpPath, this.filePath);
      } catch (err) {
        // SMB/CIFS can be flaky with rename semantics for rapidly rewritten temp files.
        // Fall back to copy+unlink so progress persistence doesn't kill active peers.
        if (err && (err.code === 'ENOENT' || err.code === 'EXDEV' || err.code === 'EACCES' || err.code === 'EPERM')) {
          await fs.promises.copyFile(tmpPath, this.filePath);
          await fs.promises.unlink(tmpPath).catch(() => {});
        } else {
          throw err;
        }
      }
    });

    return this._saveChain;
  }
}

module.exports = {
  ProgressStore,
  defaultProgressPath,
  toBitset,
  fromBitset,
};
