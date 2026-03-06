'use strict';

function decodeBase32(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = String(input || '').toUpperCase().replace(/=+$/g, '');
  if (!cleaned) {
    throw new Error('Empty base32 input');
  }

  let bits = 0;
  let value = 0;
  const output = [];

  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid base32 character: ${ch}`);
    }
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 0xff);
    }
  }

  return Buffer.from(output);
}

function parsePeerHint(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const sep = text.lastIndexOf(':');
  if (sep <= 0 || sep === text.length - 1) return null;

  const host = text.slice(0, sep);
  const port = Number(text.slice(sep + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (!host) return null;

  return {
    ip: host,
    port,
  };
}

function parseInfoHash(xtValues) {
  for (const xt of xtValues) {
    if (typeof xt !== 'string') continue;

    const lowered = xt.toLowerCase();
    if (!lowered.startsWith('urn:btih:')) continue;

    const rawHash = xt.slice('urn:btih:'.length).trim();
    if (/^[0-9a-fA-F]{40}$/.test(rawHash)) {
      return Buffer.from(rawHash, 'hex');
    }

    if (/^[A-Za-z2-7]{32}$/.test(rawHash)) {
      const decoded = decodeBase32(rawHash);
      if (decoded.length === 20) {
        return decoded;
      }
    }
  }

  throw new Error('Magnet URI missing valid btih infohash');
}

function parseMagnetURI(uri) {
  if (typeof uri !== 'string' || !uri.trim()) {
    throw new Error('Magnet URI must be a non-empty string');
  }

  const trimmed = uri.trim();
  if (!/^magnet:\?/i.test(trimmed)) {
    throw new Error('Input is not a magnet URI');
  }

  const queryIndex = trimmed.indexOf('?');
  const query = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const params = new URLSearchParams(query);

  const infoHash = parseInfoHash(params.getAll('xt'));

  const trackers = [];
  for (const tracker of params.getAll('tr')) {
    if (typeof tracker !== 'string') continue;
    const text = tracker.trim();
    if (text) trackers.push(text);
  }

  const peerHints = [];
  for (const peerRaw of params.getAll('x.pe')) {
    const peer = parsePeerHint(peerRaw);
    if (peer) peerHints.push(peer);
  }

  const seenTrackers = new Set();
  const dedupedTrackers = [];
  for (const tracker of trackers) {
    if (seenTrackers.has(tracker)) continue;
    seenTrackers.add(tracker);
    dedupedTrackers.push(tracker);
  }

  return {
    uri: trimmed,
    infoHash,
    infoHashHex: infoHash.toString('hex'),
    displayName: params.get('dn') || '',
    trackers: dedupedTrackers,
    peerHints,
  };
}

module.exports = {
  parseMagnetURI,
  decodeBase32,
};
