'use strict';

const http = require('http');
const https = require('https');
const dgram = require('dgram');
const { URL } = require('url');
const { decode } = require('./bencode');

function percentEncodeBinary(buffer) {
  let out = '';
  for (const byte of buffer) {
    out += `%${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
}

function parseCompactPeers(compact) {
  if (!Buffer.isBuffer(compact)) return [];
  const peers = [];
  for (let i = 0; i + 6 <= compact.length; i += 6) {
    const ip = `${compact[i]}.${compact[i + 1]}.${compact[i + 2]}.${compact[i + 3]}`;
    const port = compact.readUInt16BE(i + 4);
    peers.push({ ip, port });
  }
  return peers;
}

function normalizePeerList(value) {
  if (!value) return [];
  if (Buffer.isBuffer(value)) {
    return parseCompactPeers(value);
  }

  if (Array.isArray(value)) {
    const peers = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const ipValue = item.ip;
      const portValue = item.port;

      let ip;
      if (Buffer.isBuffer(ipValue)) ip = ipValue.toString('utf8');
      else if (typeof ipValue === 'string') ip = ipValue;
      else continue;

      if (typeof portValue !== 'number' || !Number.isInteger(portValue) || portValue <= 0) {
        continue;
      }
      peers.push({ ip, port: portValue });
    }
    return peers;
  }

  return [];
}

function dedupePeers(peers) {
  const seen = new Set();
  const output = [];
  for (const peer of peers) {
    if (!peer || !peer.ip || !peer.port) continue;
    const key = `${peer.ip}:${peer.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(peer);
  }
  return output;
}

function buildHttpAnnounceURL(trackerURL, params) {
  const base = new URL(trackerURL);
  const query = [
    `info_hash=${percentEncodeBinary(params.infoHash)}`,
    `peer_id=${percentEncodeBinary(params.peerId)}`,
    `port=${params.port}`,
    `uploaded=${params.uploaded}`,
    `downloaded=${params.downloaded}`,
    `left=${params.left}`,
    'compact=1',
    'numwant=50',
  ];

  if (params.event) {
    query.push(`event=${encodeURIComponent(params.event)}`);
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

async function announceHttp(trackerURL, params, timeoutMs = 8000) {
  const urlObject = buildHttpAnnounceURL(trackerURL, params);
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

  return {
    interval: typeof response.interval === 'number' ? response.interval : 0,
    peers: normalizePeerList(response.peers),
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

async function announceUdp(trackerURL, params, timeoutMs = 8000) {
  const parsed = new URL(trackerURL);
  const host = parsed.hostname;
  const port = Number(parsed.port || 80);

  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid UDP tracker URL: ${trackerURL}`);
  }

  const socket = dgram.createSocket('udp4');

  try {
    const connectTx = (Math.random() * 0xffffffff) >>> 0;
    const connectReq = Buffer.alloc(16);
    connectReq.writeUInt32BE(0x00000417, 0);
    connectReq.writeUInt32BE(0x27101980, 4);
    connectReq.writeUInt32BE(0, 8);
    connectReq.writeUInt32BE(connectTx, 12);

    const connectResp = await sendUdpAndReceive(socket, connectReq, port, host, timeoutMs);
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

    const announceResp = await sendUdpAndReceive(socket, announceReq, port, host, timeoutMs);
    if (announceResp.length < 20) {
      throw new Error('Short UDP announce response');
    }

    const action = announceResp.readUInt32BE(0);
    const respTx = announceResp.readUInt32BE(4);
    if (action !== 1 || respTx !== announceTx) {
      throw new Error('Invalid UDP announce response');
    }

    const interval = announceResp.readUInt32BE(8);
    const peers = parseCompactPeers(announceResp.subarray(20));

    return {
      interval,
      peers,
    };
  } finally {
    socket.close();
  }
}

async function announceTracker(trackerURL, params, timeoutMs = 8000) {
  const lowered = trackerURL.toLowerCase();
  if (lowered.startsWith('http://') || lowered.startsWith('https://')) {
    return announceHttp(trackerURL, params, timeoutMs);
  }
  if (lowered.startsWith('udp://')) {
    return announceUdp(trackerURL, params, timeoutMs);
  }
  throw new Error(`Unsupported tracker protocol: ${trackerURL}`);
}

async function announceTrackers(trackers, params, timeoutMs = 8000) {
  const results = [];
  const allPeers = [];

  for (const trackerURL of trackers) {
    try {
      const result = await announceTracker(trackerURL, params, timeoutMs);
      allPeers.push(...result.peers);
      results.push({
        tracker: trackerURL,
        ok: true,
        peerCount: result.peers.length,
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
    peers: dedupePeers(allPeers),
    results,
  };
}

module.exports = {
  announceTrackers,
  announceTracker,
  announceHttp,
  announceUdp,
  parseCompactPeers,
  dedupePeers,
};
