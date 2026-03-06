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

function normalizeTrackers(root, extraTrackers = []) {
  const trackers = [];

  if (root && root.announce) {
    try {
      trackers.push(toUtf8(root.announce, 'announce'));
    } catch (_) {
      // Ignore malformed announce field
    }
  }

  const announceList = root ? root['announce-list'] : undefined;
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

  if (Array.isArray(extraTrackers)) {
    for (const tracker of extraTrackers) {
      if (typeof tracker === 'string' && tracker.trim()) {
        trackers.push(tracker.trim());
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

function parseInfoDict(info, infoRaw) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('Invalid info dictionary');
  }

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
    infoHash,
    infoHashHex,
    infoRaw: Buffer.from(infoRaw),
    name,
    pieceLength,
    pieceHashes,
    pieceCount: pieceHashes.length,
    files,
    totalLength,
    isMultiFile,
    isPrivate: info.private === 1,
  };
}

function parseTorrentBuffer(raw, options = {}) {
  const rawBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const rootNode = decodeNode(rawBuffer);

  if (rootNode.type !== 'dict') {
    throw new Error('Torrent root must be a bencode dictionary');
  }

  const root = rootNode.value;
  const infoEntry = rootNode.items.find((entry) => entry.key === 'info');
  if (!infoEntry || !infoEntry.valueNode || infoEntry.valueNode.type !== 'dict') {
    throw new Error('Torrent missing info dictionary');
  }

  const infoRaw = rawBuffer.subarray(infoEntry.valueNode.start, infoEntry.valueNode.end);
  const infoMeta = parseInfoDict(infoEntry.valueNode.value, infoRaw);

  let createdBy = '';
  let comment = '';
  try {
    if (root['created by']) createdBy = toUtf8(root['created by'], 'created by');
  } catch (_) {
    createdBy = '';
  }
  try {
    if (root.comment) comment = toUtf8(root.comment, 'comment');
  } catch (_) {
    comment = '';
  }

  return {
    torrentPath: options.torrentPath ? path.resolve(options.torrentPath) : '',
    raw: rawBuffer,
    ...infoMeta,
    trackers: normalizeTrackers(root, options.trackers || []),
    createdBy,
    creationDate: typeof root['creation date'] === 'number' ? root['creation date'] : null,
    comment,
  };
}

function parseInfoDictBuffer(infoRaw, options = {}) {
  const infoBuffer = Buffer.isBuffer(infoRaw) ? infoRaw : Buffer.from(infoRaw);
  const infoNode = decodeNode(infoBuffer);
  if (infoNode.type !== 'dict') {
    throw new Error('Magnet metadata info must be a bencode dictionary');
  }

  const infoMeta = parseInfoDict(infoNode.value, infoBuffer);
  return {
    torrentPath: options.torrentPath ? path.resolve(options.torrentPath) : '',
    raw: null,
    ...infoMeta,
    trackers: normalizeTrackers({}, options.trackers || []),
    createdBy: '',
    creationDate: null,
    comment: '',
  };
}

function parseTorrentFile(torrentPath) {
  const absPath = path.resolve(torrentPath);
  const raw = fs.readFileSync(absPath);
  return parseTorrentBuffer(raw, { torrentPath: absPath });
}

module.exports = {
  parseTorrentFile,
  parseTorrentBuffer,
  parseInfoDictBuffer,
};
