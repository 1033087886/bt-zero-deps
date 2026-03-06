'use strict';

const fs = require('fs');
const path = require('path');

function sanitizePathPart(part) {
  const cleaned = String(part || '')
    .replace(/[\\/]/g, '_')
    .replace(/\0/g, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '_';
  }
  return cleaned;
}

function ensureInside(baseDir, targetPath) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(targetPath);
  if (resolved === base) return resolved;
  if (!resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error(`Refusing to write outside target directory: ${resolved}`);
  }
  return resolved;
}

class TorrentStorage {
  constructor(meta, outDir) {
    this.meta = meta;
    this.outDir = path.resolve(outDir);
    this.layout = this.buildLayout();
  }

  buildLayout() {
    const files = [];
    let cursor = 0;

    for (const entry of this.meta.files) {
      const safeParts = entry.pathParts.map(sanitizePathPart);
      const absPath = ensureInside(this.outDir, path.join(this.outDir, ...safeParts));
      const length = entry.length;

      files.push({
        absPath,
        length,
        start: cursor,
        end: cursor + length,
      });
      cursor += length;
    }

    return files;
  }

  async prepare() {
    await fs.promises.mkdir(this.outDir, { recursive: true });
    for (const file of this.layout) {
      await fs.promises.mkdir(path.dirname(file.absPath), { recursive: true });
      const handle = await fs.promises.open(file.absPath, 'a');
      await handle.close();
    }
  }

  pieceSize(index) {
    const start = index * this.meta.pieceLength;
    const remaining = this.meta.totalLength - start;
    if (remaining <= 0) return 0;
    return Math.min(this.meta.pieceLength, remaining);
  }

  async writePiece(index, pieceBuffer) {
    const expected = this.pieceSize(index);
    if (pieceBuffer.length !== expected) {
      throw new Error(`Piece ${index} size mismatch: expected ${expected}, got ${pieceBuffer.length}`);
    }

    const pieceStart = index * this.meta.pieceLength;
    const pieceEnd = pieceStart + pieceBuffer.length;

    for (const file of this.layout) {
      if (file.end <= pieceStart) continue;
      if (file.start >= pieceEnd) break;

      const writeStart = Math.max(pieceStart, file.start);
      const writeEnd = Math.min(pieceEnd, file.end);
      const chunkLen = writeEnd - writeStart;

      const sourceOffset = writeStart - pieceStart;
      const fileOffset = writeStart - file.start;
      const chunk = pieceBuffer.subarray(sourceOffset, sourceOffset + chunkLen);

      await this.writeToFile(file.absPath, fileOffset, chunk);
    }
  }

  async readPiece(index) {
    const size = this.pieceSize(index);
    const output = Buffer.alloc(size);

    const pieceStart = index * this.meta.pieceLength;
    const pieceEnd = pieceStart + size;

    for (const file of this.layout) {
      if (file.end <= pieceStart) continue;
      if (file.start >= pieceEnd) break;

      const readStart = Math.max(pieceStart, file.start);
      const readEnd = Math.min(pieceEnd, file.end);
      const chunkLen = readEnd - readStart;

      const targetOffset = readStart - pieceStart;
      const fileOffset = readStart - file.start;

      await this.readFromFile(file.absPath, fileOffset, output, targetOffset, chunkLen);
    }

    return output;
  }

  async writeToFile(filePath, offset, data) {
    let handle;
    try {
      handle = await fs.promises.open(filePath, 'r+');
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      handle = await fs.promises.open(filePath, 'w+');
    }

    try {
      await handle.write(data, 0, data.length, offset);
    } finally {
      await handle.close();
    }
  }

  async readFromFile(filePath, offset, target, targetOffset, length) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const { bytesRead } = await handle.read(target, targetOffset, length, offset);
      if (bytesRead !== length) {
        throw new Error(`Short read in ${filePath}; expected ${length}, got ${bytesRead}`);
      }
    } finally {
      await handle.close();
    }
  }
}

module.exports = {
  TorrentStorage,
  sanitizePathPart,
};
