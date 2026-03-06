'use strict';

const crypto = require('crypto');
const dgram = require('dgram');

const { encode, decode } = require('./bencode');
const { parseCompactPeers, parseCompactPeers6, dedupePeers } = require('./tracker');

const DEFAULT_BOOTSTRAP = [
  { host: 'router.bittorrent.com', port: 6881 },
  { host: 'dht.transmissionbt.com', port: 6881 },
  { host: 'router.utorrent.com', port: 6881 },
];

function valueToString(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'string') return value;
  return '';
}

function parseNodesCompact(buffer) {
  if (!Buffer.isBuffer(buffer)) return [];

  const nodes = [];
  for (let i = 0; i + 26 <= buffer.length; i += 26) {
    const ip = `${buffer[i + 20]}.${buffer[i + 21]}.${buffer[i + 22]}.${buffer[i + 23]}`;
    const port = buffer.readUInt16BE(i + 24);
    if (!port || port <= 0 || port > 65535) continue;

    nodes.push({
      id: buffer.subarray(i, i + 20),
      host: ip,
      port,
    });
  }

  return nodes;
}

function parseValuesPeers(values) {
  if (!Array.isArray(values)) return [];

  const peers = [];
  for (const value of values) {
    if (Buffer.isBuffer(value)) {
      peers.push(...parseCompactPeers(value, {
        source: 'dht',
        family: 'ipv4',
        transports: ['tcp', 'utp'],
      }));
    }
  }

  return peers;
}

function parseValuesPeers6(values) {
  if (!Array.isArray(values)) return [];

  const peers = [];
  for (const value of values) {
    if (Buffer.isBuffer(value)) {
      peers.push(...parseCompactPeers6(value, {
        source: 'dht',
        family: 'ipv6',
        transports: ['tcp', 'utp'],
      }));
    }
  }

  return peers;
}

function normalizeBootstrap(bootstrap) {
  if (!Array.isArray(bootstrap) || bootstrap.length === 0) {
    return DEFAULT_BOOTSTRAP.map((item) => ({ ...item }));
  }

  const output = [];
  for (const item of bootstrap) {
    if (!item || typeof item !== 'object') continue;
    const host = typeof item.host === 'string' && item.host.trim() ? item.host.trim() : '';
    const port = Number(item.port);
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    output.push({ host, port });
  }

  if (output.length === 0) {
    return DEFAULT_BOOTSTRAP.map((item) => ({ ...item }));
  }

  return output;
}

class DhtClient {
  constructor(options = {}) {
    this.nodeId = options.nodeId && Buffer.isBuffer(options.nodeId)
      ? Buffer.from(options.nodeId)
      : crypto.randomBytes(20);
    if (this.nodeId.length !== 20) {
      throw new Error('DHT nodeId must be 20 bytes');
    }

    this.timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 4000;
    this.maxQueries = Number.isInteger(options.maxQueries) && options.maxQueries > 0 ? options.maxQueries : 48;
    this.maxPeers = Number.isInteger(options.maxPeers) && options.maxPeers > 0 ? options.maxPeers : 200;
    this.bootstrap = normalizeBootstrap(options.bootstrap);
  }

  async getPeers(infoHash, options = {}) {
    if (!Buffer.isBuffer(infoHash) || infoHash.length !== 20) {
      throw new Error('DHT getPeers expects a 20-byte infoHash');
    }

    const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : this.timeoutMs;
    const maxQueries = Number.isInteger(options.maxQueries) && options.maxQueries > 0 ? options.maxQueries : this.maxQueries;
    const maxPeers = Number.isInteger(options.maxPeers) && options.maxPeers > 0 ? options.maxPeers : this.maxPeers;

    const socket = dgram.createSocket('udp4');
    const pending = new Map();

    const cleanupPending = (reason) => {
      const values = Array.from(pending.values());
      pending.clear();
      for (const item of values) {
        clearTimeout(item.timer);
        item.reject(reason);
      }
    };

    socket.on('message', (msg) => {
      let packet;
      try {
        packet = decode(msg);
      } catch (_) {
        return;
      }

      const tx = packet ? packet.t : null;
      if (!Buffer.isBuffer(tx)) return;

      const key = tx.toString('hex');
      const pendingItem = pending.get(key);
      if (!pendingItem) return;

      pending.delete(key);
      clearTimeout(pendingItem.timer);
      pendingItem.resolve(packet);
    });

    socket.on('error', (err) => {
      cleanupPending(err);
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        socket.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        socket.off('error', onError);
        resolve();
      };

      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(0, '0.0.0.0');
    });

    const sendGetPeers = (host, port) => new Promise((resolve, reject) => {
      const tx = crypto.randomBytes(2);
      const txKey = tx.toString('hex');
      const payload = encode({
        t: tx,
        y: 'q',
        q: 'get_peers',
        a: {
          id: this.nodeId,
          info_hash: infoHash,
        },
      });

      const timer = setTimeout(() => {
        pending.delete(txKey);
        reject(new Error(`DHT timeout ${host}:${port}`));
      }, timeoutMs);

      pending.set(txKey, {
        timer,
        resolve,
        reject,
      });

      socket.send(payload, port, host, (err) => {
        if (!err) return;

        const pendingItem = pending.get(txKey);
        if (!pendingItem) return;
        pending.delete(txKey);
        clearTimeout(pendingItem.timer);
        pendingItem.reject(err);
      });
    });

    const queue = this.bootstrap.map((item) => ({ host: item.host, port: item.port }));
    const visited = new Set();
    const peers = [];
    let queries = 0;

    try {
      while (queue.length > 0 && queries < maxQueries && peers.length < maxPeers) {
        const target = queue.shift();
        if (!target) break;

        const key = `${target.host}:${target.port}`;
        if (visited.has(key)) continue;
        visited.add(key);
        queries += 1;

        let response;
        try {
          // eslint-disable-next-line no-await-in-loop
          response = await sendGetPeers(target.host, target.port);
        } catch (_) {
          continue;
        }

        const y = valueToString(response.y);
        if (y !== 'r') continue;

        const r = response.r;
        if (!r || typeof r !== 'object' || Array.isArray(r)) continue;

        const valuePeers = [
          ...parseValuesPeers(r.values),
          ...parseValuesPeers6(r.values6),
        ];
        if (valuePeers.length > 0) {
          peers.push(...valuePeers);
          if (peers.length >= maxPeers) break;
        }

        const nodes = parseNodesCompact(r.nodes);
        for (const node of nodes) {
          const nodeKey = `${node.host}:${node.port}`;
          if (visited.has(nodeKey)) continue;
          queue.push({ host: node.host, port: node.port });
        }
      }
    } finally {
      cleanupPending(new Error('DHT query aborted'));
      await new Promise((resolve) => socket.close(() => resolve()));
    }

    return {
      peers: dedupePeers(peers).slice(0, maxPeers),
      queriedCount: queries,
      visitedCount: visited.size,
    };
  }
}

module.exports = {
  DhtClient,
  DEFAULT_BOOTSTRAP,
  parseNodesCompact,
};
