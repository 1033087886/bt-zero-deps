'use strict';

const http = require('http');
const https = require('https');
const dgram = require('dgram');
const dns = require('dns');
const os = require('os');
const { URL } = require('url');

const { decode } = require('./bencode');
const {
  detectIpFamily,
  stripIPv6Brackets,
  normalizePeer,
  dedupeNormalizedPeers,
} = require('./peer_utils');

function percentEncodeBinary(buffer) {
  let out = '';
  for (const byte of buffer) {
    out += `%${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
}

function formatIPv6FromBuffer(buffer, offset = 0) {
  const groups = [];
  for (let i = 0; i < 8; i += 1) {
    groups.push(buffer.readUInt16BE(offset + i * 2));
  }

  // RFC 5952 style shortest zero run compression.
  let bestStart = -1;
  let bestLength = 0;
  let runStart = -1;

  for (let i = 0; i <= groups.length; i += 1) {
    const value = i < groups.length ? groups[i] : -1;
    if (value === 0) {
      if (runStart === -1) runStart = i;
      continue;
    }

    if (runStart !== -1) {
      const length = i - runStart;
      if (length > bestLength && length > 1) {
        bestStart = runStart;
        bestLength = length;
      }
      runStart = -1;
    }
  }

  if (bestStart !== -1) {
    const left = groups.slice(0, bestStart).map((value) => value.toString(16)).join(':');
    const right = groups.slice(bestStart + bestLength).map((value) => value.toString(16)).join(':');
    if (!left && !right) return '::';
    if (!left) return `::${right}`;
    if (!right) return `${left}::`;
    return `${left}::${right}`;
  }

  return groups.map((value) => value.toString(16)).join(':');
}

function transportsFromPexFlag(flagByte, fallback) {
  const base = Array.isArray(fallback) && fallback.length > 0 ? fallback : ['tcp', 'utp'];
  if ((flagByte & 0x04) !== 0) {
    return ['utp', ...base.filter((item) => item !== 'utp')];
  }
  return base;
}

function buildPeerRecord(ip, port, options = {}, index = 0) {
  const peerInput = {
    ip,
    port,
    family: options.family,
    source: options.source,
    transports: options.transports,
  };

  if (Buffer.isBuffer(options.flags) && index < options.flags.length) {
    peerInput.transports = transportsFromPexFlag(options.flags[index], options.transports);
    peerInput.pexFlags = options.flags[index];
  }

  return normalizePeer(peerInput, {
    family: options.family,
    source: options.source,
    transports: options.transports || ['tcp', 'utp'],
  });
}

function parseCompactPeers(compact, options = {}) {
  if (!Buffer.isBuffer(compact)) return [];

  const peers = [];
  for (let i = 0; i + 6 <= compact.length; i += 6) {
    const ip = `${compact[i]}.${compact[i + 1]}.${compact[i + 2]}.${compact[i + 3]}`;
    const port = compact.readUInt16BE(i + 4);
    const peer = buildPeerRecord(ip, port, options, i / 6);
    if (peer) peers.push(peer);
  }

  return peers;
}

function parseCompactPeers6(compact, options = {}) {
  if (!Buffer.isBuffer(compact)) return [];

  const peers = [];
  for (let i = 0; i + 18 <= compact.length; i += 18) {
    const ip = formatIPv6FromBuffer(compact, i);
    const port = compact.readUInt16BE(i + 16);
    const peer = buildPeerRecord(ip, port, {
      ...options,
      family: 'ipv6',
    }, i / 18);
    if (peer) peers.push(peer);
  }

  return peers;
}

function normalizePeerList(value, options = {}) {
  if (!value) return [];

  if (Buffer.isBuffer(value)) {
    if (options.family === 'ipv6') {
      return parseCompactPeers6(value, options);
    }

    if (options.family === 'ipv4') {
      return parseCompactPeers(value, options);
    }

    // For DHT values we may receive either 6-byte or 18-byte tuples.
    if (value.length % 18 === 0 && value.length % 6 !== 0) {
      return parseCompactPeers6(value, options);
    }

    const ipv4 = parseCompactPeers(value, options);
    if (ipv4.length > 0 || value.length % 18 !== 0) {
      return ipv4;
    }
    return parseCompactPeers6(value, options);
  }

  if (Array.isArray(value)) {
    const peers = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;

      const ipValue = item.ip || item.host || item['ip6'];
      const portValue = item.port;

      let ip = '';
      if (Buffer.isBuffer(ipValue)) ip = ipValue.toString('utf8');
      else if (typeof ipValue === 'string') ip = ipValue;
      else continue;

      const peer = normalizePeer({
        ip,
        port: portValue,
        source: options.source,
        family: options.family,
        transports: options.transports,
      }, {
        source: options.source,
        family: options.family,
        transports: options.transports || ['tcp', 'utp'],
      });

      if (peer) peers.push(peer);
    }
    return peers;
  }

  return [];
}

function dedupePeers(peers) {
  return dedupeNormalizedPeers(peers, {
    transports: ['tcp', 'utp'],
  });
}

function countPeersByFamily(peers) {
  const output = {
    ipv4: 0,
    ipv6: 0,
    unknown: 0,
  };

  for (const peer of peers || []) {
    const family = peer && typeof peer.family === 'string' ? peer.family : 'unknown';
    if (family === 'ipv4') output.ipv4 += 1;
    else if (family === 'ipv6') output.ipv6 += 1;
    else output.unknown += 1;
  }

  return output;
}

function prioritizePeersByFamily(peers, preferIpv6) {
  if (!Array.isArray(peers) || peers.length <= 1) return peers;

  const preferred = [];
  const fallback = [];
  for (const peer of peers) {
    if (!peer || typeof peer !== 'object') {
      fallback.push(peer);
      continue;
    }

    if (preferIpv6 === true) {
      if (peer.family === 'ipv6') preferred.push(peer);
      else fallback.push(peer);
    } else {
      if (peer.family === 'ipv4') preferred.push(peer);
      else fallback.push(peer);
    }
  }

  return [...preferred, ...fallback];
}

function parseUdpAnnouncePeers(compact, tracker = {}) {
  const isIpv6Tracker = tracker.family === 'ipv6' || tracker.socketType === 'udp6';
  const commonOptions = {
    source: 'tracker',
    transports: ['tcp', 'utp'],
  };

  if (isIpv6Tracker) {
    return parseCompactPeers6(compact, {
      ...commonOptions,
      family: 'ipv6',
    });
  }

  return parseCompactPeers(compact, {
    ...commonOptions,
    family: 'ipv4',
  });
}

function stripZoneId(ip) {
  if (typeof ip !== 'string') return '';
  const index = ip.indexOf('%');
  if (index === -1) return ip;
  return ip.slice(0, index);
}

function normalizeAnnounceAddress(value, family = '') {
  if (typeof value !== 'string') return '';
  const cleaned = stripZoneId(stripIPv6Brackets(value).trim());
  if (!cleaned) return '';
  const detectedFamily = detectIpFamily(cleaned);
  if (!family || family === detectedFamily) return cleaned;
  return '';
}

function isPublicIpv4(ip) {
  const parts = String(ip).split('.').map((item) => Number(item));
  if (parts.length !== 4 || parts.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) {
    return false;
  }

  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

function isGlobalIpv6(ip) {
  const normalized = normalizeAnnounceAddress(ip, 'ipv6').toLowerCase();
  if (!normalized || normalized === '::' || normalized === '::1') return false;

  const firstText = normalized.split(':')[0] || '0';
  const first = Number.parseInt(firstText, 16);
  if (!Number.isInteger(first) || first < 0 || first > 0xffff) return false;

  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xff00) === 0xff00) return false; // multicast ff00::/8
  return true;
}

function discoverAnnounceAddressHints() {
  const hints = {
    ipv4: '',
    ipv6: '',
  };
  const interfaces = os.networkInterfaces();

  for (const records of Object.values(interfaces || {})) {
    if (!Array.isArray(records)) continue;
    for (const item of records) {
      if (!item || item.internal) continue;
      const address = typeof item.address === 'string' ? item.address : '';
      const normalized = normalizeAnnounceAddress(address);
      const family = detectIpFamily(normalized);
      if (!normalized || family === 'unknown') continue;

      if (!hints.ipv4 && family === 'ipv4' && isPublicIpv4(normalized)) {
        hints.ipv4 = normalized;
      }
      if (!hints.ipv6 && family === 'ipv6' && isGlobalIpv6(normalized)) {
        hints.ipv6 = normalized;
      }

      if (hints.ipv4 && hints.ipv6) return hints;
    }
  }

  return hints;
}

function resolveAnnounceAddressHints(params = {}, options = {}) {
  const hints = {
    ipv4: normalizeAnnounceAddress(params.ipv4 || options.announceIpv4, 'ipv4'),
    ipv6: normalizeAnnounceAddress(params.ipv6 || options.announceIpv6, 'ipv6'),
  };

  const genericIp = normalizeAnnounceAddress(params.ip || options.announceIp);
  const genericFamily = detectIpFamily(genericIp);
  if (!hints.ipv4 && genericFamily === 'ipv4') hints.ipv4 = genericIp;
  if (!hints.ipv6 && genericFamily === 'ipv6') hints.ipv6 = genericIp;

  if (!hints.ipv4 || !hints.ipv6) {
    const discovered = discoverAnnounceAddressHints();
    if (!hints.ipv4) hints.ipv4 = discovered.ipv4;
    if (!hints.ipv6) hints.ipv6 = discovered.ipv6;
  }

  return hints;
}

function buildHttpAnnounceURL(trackerURL, params, options = {}) {
  const base = new URL(trackerURL);
  const numwant = Number.isInteger(params.numwant) && params.numwant > 0
    ? params.numwant
    : 80;
  const addressHints = resolveAnnounceAddressHints(params, options);
  const query = [
    `info_hash=${percentEncodeBinary(params.infoHash)}`,
    `peer_id=${percentEncodeBinary(params.peerId)}`,
    `port=${params.port}`,
    `uploaded=${params.uploaded}`,
    `downloaded=${params.downloaded}`,
    `left=${params.left}`,
    'compact=1',
    `numwant=${numwant}`,
  ];

  if (params.event) {
    query.push(`event=${encodeURIComponent(params.event)}`);
  }
  if (addressHints.ipv4) {
    query.push(`ipv4=${encodeURIComponent(addressHints.ipv4)}`);
  }
  if (addressHints.ipv6) {
    query.push(`ipv6=${encodeURIComponent(addressHints.ipv6)}`);
  }

  const preferredIp = options.preferIpv6 === true
    ? (addressHints.ipv6 || addressHints.ipv4)
    : (addressHints.ipv4 || addressHints.ipv6);
  if (preferredIp) {
    query.push(`ip=${encodeURIComponent(preferredIp)}`);
  }

  base.search = query.join('&');
  return base;
}

function httpGetBuffer(urlObject, timeoutMs) {
  const client = urlObject.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = client.get(urlObject, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        resolve(body);
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP tracker timeout after ${timeoutMs}ms`));
    });

    req.on('error', reject);
  });
}

async function announceHttp(trackerURL, params, timeoutMs = 8000, options = {}) {
  const urlObject = buildHttpAnnounceURL(trackerURL, params, options);
  const body = await httpGetBuffer(urlObject, timeoutMs);

  const response = decode(body);
  if (!response || typeof response !== 'object') {
    throw new Error('Invalid HTTP tracker response');
  }

  if (response['failure reason']) {
    const fail = Buffer.isBuffer(response['failure reason'])
      ? response['failure reason'].toString('utf8')
      : String(response['failure reason']);
    throw new Error(`HTTP tracker failure: ${fail}`);
  }

  const peersValue = response.peers;
  const peersV4 = Buffer.isBuffer(peersValue)
    ? normalizePeerList(peersValue, {
      family: 'ipv4',
      source: 'tracker',
      transports: ['tcp', 'utp'],
    })
    : normalizePeerList(peersValue, {
      source: 'tracker',
      transports: ['tcp', 'utp'],
    });

  const peers6Value = response.peers6 || response['peers 6'] || response.peers_ipv6 || response.peers6_compact;
  const peersV6 = normalizePeerList(peers6Value, {
    family: 'ipv6',
    source: 'tracker',
    transports: ['tcp', 'utp'],
  });

  const deduped = dedupePeers([...peersV4, ...peersV6]);
  return {
    interval: typeof response.interval === 'number' ? response.interval : 0,
    peers: prioritizePeersByFamily(deduped, options.preferIpv6 === true),
  };
}

function writeUInt64BE(buffer, value, offset) {
  const v = BigInt(value);
  buffer.writeUInt32BE(Number((v >> 32n) & 0xffffffffn), offset);
  buffer.writeUInt32BE(Number(v & 0xffffffffn), offset + 4);
}

function eventToUdpCode(event) {
  if (event === 'completed') return 1;
  if (event === 'started') return 2;
  if (event === 'stopped') return 3;
  return 0;
}

function sendUdpAndReceive(socket, message, port, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(msg);
    };

    const onError = (err) => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      reject(err);
    };

    const timer = setTimeout(() => {
      socket.off('message', onMessage);
      socket.off('error', onError);
      reject(new Error(`UDP tracker timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.once('message', onMessage);
    socket.once('error', onError);
    socket.send(message, port, host, (err) => {
      if (!err) return;
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
      reject(err);
    });
  });
}

async function resolveTrackerHost(host, preferIpv6 = false) {
  const directFamily = detectIpFamily(host);
  if (directFamily === 'ipv4' || directFamily === 'ipv6') {
    return {
      host,
      family: directFamily,
      resolvedHost: host,
    };
  }

  let answers = [];
  try {
    answers = await dns.promises.lookup(host, {
      all: true,
      verbatim: true,
    });
  } catch (_) {
    answers = [];
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    return {
      host,
      family: 'unknown',
      resolvedHost: host,
    };
  }

  const sorted = answers.slice().sort((a, b) => {
    if (preferIpv6) {
      if (a.family === 6 && b.family !== 6) return -1;
      if (b.family === 6 && a.family !== 6) return 1;
      return 0;
    }
    if (a.family === 4 && b.family !== 4) return -1;
    if (b.family === 4 && a.family !== 4) return 1;
    return 0;
  });

  const selected = sorted[0];
  return {
    host,
    family: selected.family === 6 ? 'ipv6' : 'ipv4',
    resolvedHost: selected.address,
  };
}

async function parseUdpTrackerAddress(trackerURL, options = {}) {
  const parsed = new URL(trackerURL);
  const host = parsed.hostname;
  const port = Number(parsed.port || 80);

  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid UDP tracker URL: ${trackerURL}`);
  }

  const resolved = await resolveTrackerHost(host, options.preferIpv6 === true);
  const family = resolved.family;
  const resolvedHost = resolved.resolvedHost;
  const socketType = family === 'ipv6' ? 'udp6' : 'udp4';
  const bindHost = family === 'ipv6' ? '::' : '0.0.0.0';

  return {
    host,
    resolvedHost,
    port,
    family,
    socketType,
    bindHost,
  };
}

async function announceUdp(trackerURL, params, timeoutMs = 8000, options = {}) {
  const tracker = await parseUdpTrackerAddress(trackerURL, options);
  const socket = dgram.createSocket(tracker.socketType);

  await new Promise((resolve, reject) => {
    const onListening = () => {
      socket.off('error', onError);
      resolve();
    };
    const onError = (err) => {
      socket.off('listening', onListening);
      reject(err);
    };

    socket.once('listening', onListening);
    socket.once('error', onError);
    socket.bind(0, tracker.bindHost);
  });

  try {
    const connectTx = (Math.random() * 0xffffffff) >>> 0;
    const connectReq = Buffer.alloc(16);
    connectReq.writeUInt32BE(0x00000417, 0);
    connectReq.writeUInt32BE(0x27101980, 4);
    connectReq.writeUInt32BE(0, 8);
    connectReq.writeUInt32BE(connectTx, 12);

    const connectResp = await sendUdpAndReceive(socket, connectReq, tracker.port, tracker.resolvedHost, timeoutMs);
    if (connectResp.length < 16) {
      throw new Error('Short UDP connect response');
    }

    const connectAction = connectResp.readUInt32BE(0);
    const connectRespTx = connectResp.readUInt32BE(4);
    if (connectAction !== 0 || connectRespTx !== connectTx) {
      throw new Error('Invalid UDP connect response');
    }

    const connectionId = connectResp.subarray(8, 16);
    const announceTx = (Math.random() * 0xffffffff) >>> 0;
    const announceReq = Buffer.alloc(98);

    connectionId.copy(announceReq, 0);
    announceReq.writeUInt32BE(1, 8); // announce action
    announceReq.writeUInt32BE(announceTx, 12);
    params.infoHash.copy(announceReq, 16);
    params.peerId.copy(announceReq, 36);
    writeUInt64BE(announceReq, params.downloaded, 56);
    writeUInt64BE(announceReq, params.left, 64);
    writeUInt64BE(announceReq, params.uploaded, 72);
    announceReq.writeUInt32BE(eventToUdpCode(params.event), 80);
    announceReq.writeUInt32BE(0, 84); // default IP
    announceReq.writeUInt32BE((Math.random() * 0xffffffff) >>> 0, 88); // key
    announceReq.writeInt32BE(-1, 92); // num_want
    announceReq.writeUInt16BE(params.port, 96);

    const announceResp = await sendUdpAndReceive(socket, announceReq, tracker.port, tracker.resolvedHost, timeoutMs);
    if (announceResp.length < 20) {
      throw new Error('Short UDP announce response');
    }

    const action = announceResp.readUInt32BE(0);
    const respTx = announceResp.readUInt32BE(4);
    if (action !== 1 || respTx !== announceTx) {
      throw new Error('Invalid UDP announce response');
    }

    const interval = announceResp.readUInt32BE(8);
    const peers = parseUdpAnnouncePeers(announceResp.subarray(20), tracker);

    const prioritized = prioritizePeersByFamily(peers, options.preferIpv6 === true);
    return {
      interval,
      peers: prioritized,
    };
  } finally {
    socket.close();
  }
}

async function announceTracker(trackerURL, params, timeoutMs = 8000, options = {}) {
  const lowered = trackerURL.toLowerCase();
  if (lowered.startsWith('http://') || lowered.startsWith('https://')) {
    return announceHttp(trackerURL, params, timeoutMs, options);
  }
  if (lowered.startsWith('udp://')) {
    return announceUdp(trackerURL, params, timeoutMs, options);
  }
  throw new Error(`Unsupported tracker protocol: ${trackerURL}`);
}

async function announceTrackers(trackers, params, timeoutMs = 8000, options = {}) {
  const results = [];
  const allPeers = [];

  for (const trackerURL of trackers) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await announceTracker(trackerURL, params, timeoutMs, options);
      allPeers.push(...result.peers);
      results.push({
        tracker: trackerURL,
        ok: true,
        peerCount: result.peers.length,
        peerCountByFamily: countPeersByFamily(result.peers),
        interval: result.interval,
      });
    } catch (err) {
      results.push({
        tracker: trackerURL,
        ok: false,
        error: err.message,
      });
    }
  }

  return {
    peers: prioritizePeersByFamily(dedupePeers(allPeers), options.preferIpv6 === true),
    results,
  };
}

module.exports = {
  announceTrackers,
  announceTracker,
  announceHttp,
  announceUdp,
  parseCompactPeers,
  parseCompactPeers6,
  parseUdpAnnouncePeers,
  normalizePeerList,
  buildHttpAnnounceURL,
  resolveAnnounceAddressHints,
  dedupePeers,
};
