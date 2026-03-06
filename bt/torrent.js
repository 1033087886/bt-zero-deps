'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { decodeNode } = require('./bencode');

function toUtf8(value, fieldName) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'string') return value;
  throw new Error(`Invalid or missing UTF-8 field: ${fieldName}`);
}

function toInt(value, fieldName) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid integer field: ${fieldName}`);
  }
  return value;
}

function normalizeTrackers(root) {
  const trackers = [];

  if (root.announce) {
    try {
      trackers.push(toUtf8(root.announce, 'announce'));
    } catch (_) {
      // Ignore malformed announce field
    }
  }

  const announceList = root['announce-list'];
  if (Array.isArray(announceList)) {
    for (const tier of announceList) {
      if (!Array.isArray(tier)) continue;
      for (const item of tier) {
        try {
          trackers.push(toUtf8(item, 'announce-list item'));
        } catch (_) {
          // Ignore malformed tracker entries
        }
      }
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const tracker of trackers) {
    if (!tracker || seen.has(tracker)) continue;
    seen.add(tracker);
    deduped.push(tracker);
  }
  return deduped;
}

function parseFileEntries(info, torrentName) {
  if (Array.isArray(info.files)) {
    const files = [];
    let totalLength = 0;

    for (const item of info.files) {
      if (!item || typeof item !== 'object') {
        throw new Error('Invalid file entry in multi-file torrent');
      }

      const length = toInt(item.length, 'files[].length');
      const pathPartsRaw = item.path;
      if (!Array.isArray(pathPartsRaw) || pathPartsRaw.length === 0) {
        throw new Error('Invalid files[].path in multi-file torrent');
      }

      const pathParts = pathPartsRaw.map((part, idx) => toUtf8(part, `files[].path[${idx}]`));
      files.push({
        length,
        pathParts: [torrentName, ...pathParts],
      });
      totalLength += length;
    }

    return {
      isMultiFile: true,
      files,
      totalLength,
    };
  }

  const length = toInt(info.length, 'length');
  return {
    isMultiFile: false,
    files: [{
      length,
      pathParts: [torrentName],
    }],
    totalLength: length,
  };
}

function parseTorrentFile(torrentPath) {
  const absPath = path.resolve(torrentPath);
  const raw = fs.readFileSync(absPath);
  const rootNode = decodeNode(raw);

  if (rootNode.type !== 'dict') {
    throw new Error('Torrent root must be a bencode dictionary');
  }

  const root = rootNode.value;
  const infoEntry = rootNode.items.find((entry) => entry.key === 'info');
  if (!infoEntry) {
    throw new Error('Torrent missing info dictionary');
  }

  const info = root.info;
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('Invalid info dictionary');
  }

  const infoRaw = raw.subarray(infoEntry.valueNode.start, infoEntry.valueNode.end);
  const infoHash = crypto.createHash('sha1').update(infoRaw).digest();
  const infoHashHex = infoHash.toString('hex');

  const name = toUtf8(info.name, 'info.name');
  const pieceLength = toInt(info['piece length'], 'info.piece length');
  if (pieceLength <= 0) {
    throw new Error('Invalid info.piece length; must be > 0');
  }

  if (!Buffer.isBuffer(info.pieces) || info.pieces.length % 20 !== 0) {
    throw new Error('Invalid info.pieces field; expected Buffer with 20-byte hashes');
  }

  const pieceHashes = [];
  for (let i = 0; i < info.pieces.length; i += 20) {
    pieceHashes.push(Buffer.from(info.pieces.subarray(i, i + 20)));
  }

  const { isMultiFile, files, totalLength } = parseFileEntries(info, name);
  const expectedPieces = Math.ceil(totalLength / pieceLength);
  if (expectedPieces !== pieceHashes.length) {
    throw new Error(`Piece hash count mismatch: expected ${expectedPieces}, got ${pieceHashes.length}`);
  }

  return {
    torrentPath: absPath,
    raw,
    infoHash,
    infoHashHex,
    infoRaw,
    name,
    pieceLength,
    pieceHashes,
    pieceCount: pieceHashes.length,
    files,
    totalLength,
    isMultiFile,
    trackers: normalizeTrackers(root),
    createdBy: root['created by'] ? toUtf8(root['created by'], 'created by') : '',
    creationDate: typeof root['creation date'] === 'number' ? root['creation date'] : null,
    comment: root.comment ? toUtf8(root.comment, 'comment') : '',
    isPrivate: info.private === 1,
  };
}

module.exports = {
  parseTorrentFile,
};
