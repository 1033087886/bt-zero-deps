'use strict';

const net = require('net');

const VALID_TRANSPORTS = new Set(['tcp', 'utp']);
const VALID_FAMILIES = new Set(['ipv4', 'ipv6', 'unknown']);

function stripIPv6Brackets(host) {
  if (typeof host !== 'string') return '';
  const text = host.trim();
  if (text.startsWith('[') && text.endsWith(']') && text.length > 2) {
    return text.slice(1, -1);
  }
  return text;
}

function detectIpFamily(host) {
  const cleaned = stripIPv6Brackets(host);
  const family = net.isIP(cleaned);
  if (family === 4) return 'ipv4';
  if (family === 6) return 'ipv6';
  return 'unknown';
}

function normalizeIpForKey(ip, family) {
  if (typeof ip !== 'string') return '';
  const cleaned = stripIPv6Brackets(ip).trim();
  if (!cleaned) return '';
  if (family === 'ipv6') return cleaned.toLowerCase();
  return cleaned;
}

function normalizeTransportList(transports, fallback = ['tcp']) {
  const values = [];

  if (typeof transports === 'string') {
    values.push(transports);
  } else if (Array.isArray(transports)) {
    values.push(...transports);
  }

  const output = [];
  const seen = new Set();

  for (const value of values) {
    if (typeof value !== 'string') continue;
    const normalized = value.toLowerCase().trim();
    if (!VALID_TRANSPORTS.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    output.push(normalized);
  }

  if (output.length === 0) {
    for (const item of fallback) {
      if (typeof item !== 'string') continue;
      const normalized = item.toLowerCase().trim();
      if (!VALID_TRANSPORTS.has(normalized) || seen.has(normalized)) continue;
      seen.add(normalized);
      output.push(normalized);
    }
  }

  if (output.length === 0) {
    output.push('tcp');
  }

  return output;
}

function coercePort(portValue) {
  const port = Number(portValue);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return null;
  }
  return port;
}

function coerceFamily(value, ip) {
  if (typeof value === 'string') {
    const lowered = value.toLowerCase().trim();
    if (VALID_FAMILIES.has(lowered)) {
      if (lowered === 'unknown') {
        return detectIpFamily(ip);
      }
      return lowered;
    }
  }

  return detectIpFamily(ip);
}

function mergePeerMeta(existingPeer, incomingPeer) {
  const merged = {
    ...existingPeer,
  };

  const incomingFamily = incomingPeer.family || 'unknown';
  const existingFamily = merged.family || 'unknown';
  if (existingFamily === 'unknown' && incomingFamily !== 'unknown') {
    merged.family = incomingFamily;
  }

  const existingSource = merged.source || '';
  const incomingSource = incomingPeer.source || '';
  if (!existingSource && incomingSource) {
    merged.source = incomingSource;
  }

  const existingTransports = Array.isArray(merged.transports) ? merged.transports : [];
  const incomingTransports = Array.isArray(incomingPeer.transports) ? incomingPeer.transports : [];

  merged.transports = normalizeTransportList([
    ...incomingTransports,
    ...existingTransports,
  ]);

  return merged;
}

function normalizePeer(peer, defaults = {}) {
  if (!peer || typeof peer !== 'object') return null;

  const hostRaw = peer.ip != null ? peer.ip : peer.host;
  if (typeof hostRaw !== 'string') return null;

  const host = stripIPv6Brackets(hostRaw).trim();
  if (!host) return null;

  const port = coercePort(peer.port);
  if (!port) return null;

  const family = coerceFamily(peer.family || defaults.family, host);
  const source = typeof peer.source === 'string'
    ? peer.source.trim()
    : (typeof defaults.source === 'string' ? defaults.source.trim() : '');

  const transports = normalizeTransportList(
    peer.transports || peer.transport || defaults.transports,
    defaults.transports || ['tcp']
  );

  return {
    ...peer,
    ip: host,
    port,
    family,
    source,
    transports,
  };
}

function parsePeerEndpoint(spec, defaults = {}) {
  if (typeof spec !== 'string') return null;

  const text = spec.trim();
  if (!text) return null;

  let host = '';
  let portText = '';

  if (text.startsWith('[')) {
    const closeIndex = text.indexOf(']');
    if (closeIndex <= 1) return null;
    host = text.slice(1, closeIndex).trim();

    const rest = text.slice(closeIndex + 1).trim();
    if (!rest.startsWith(':')) return null;
    portText = rest.slice(1).trim();
  } else {
    const firstColon = text.indexOf(':');
    const lastColon = text.lastIndexOf(':');

    if (firstColon === -1 || lastColon === -1 || lastColon === text.length - 1) {
      return null;
    }

    if (firstColon === lastColon) {
      host = text.slice(0, lastColon).trim();
      portText = text.slice(lastColon + 1).trim();
    } else {
      const candidateHost = text.slice(0, lastColon).trim();
      const candidatePort = text.slice(lastColon + 1).trim();
      if (!candidateHost || !candidatePort) return null;

      if (net.isIP(candidateHost) === 6) {
        host = candidateHost;
        portText = candidatePort;
      } else {
        return null;
      }
    }
  }

  return normalizePeer({ ip: host, port: portText }, defaults);
}

function peerKey(peer) {
  if (!peer) return '';
  const family = peer.family || detectIpFamily(peer.ip || '');
  const ip = normalizeIpForKey(peer.ip || '', family);
  const port = coercePort(peer.port);
  if (!ip || !port) return '';
  return `${family}|${ip}|${port}`;
}

function dedupeNormalizedPeers(peers, defaults = {}) {
  const output = [];
  const indexMap = new Map();

  for (const item of peers || []) {
    const peer = normalizePeer(item, defaults);
    if (!peer) continue;

    const key = peerKey(peer);
    if (!key) continue;

    const existingIndex = indexMap.get(key);
    if (existingIndex === undefined) {
      indexMap.set(key, output.length);
      output.push(peer);
      continue;
    }

    output[existingIndex] = mergePeerMeta(output[existingIndex], peer);
  }

  return output;
}

module.exports = {
  stripIPv6Brackets,
  detectIpFamily,
  normalizeTransportList,
  normalizePeer,
  parsePeerEndpoint,
  peerKey,
  mergePeerMeta,
  dedupeNormalizedPeers,
};
