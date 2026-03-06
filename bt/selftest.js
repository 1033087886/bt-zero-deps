'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

const { encode, decode, decodePrefixNode } = require('./bencode');
const { parseTorrentFile } = require('./torrent');
const {
  announceTrackers,
  parseCompactPeers,
  parseCompactPeers6,
  parseUdpAnnouncePeers,
  buildHttpAnnounceURL,
  resolveAnnounceAddressHints,
  dedupePeers,
} = require('./tracker');
const { PeerClient, buildHandshake, bitfieldHasPiece } = require('./peer');
const { TorrentStorage } = require('./storage');
const { ProgressStore } = require('./progress');
const { parseMagnetURI } = require('./magnet');
const { parseNodesCompact } = require('./dht');
const {
  buildPacket,
  parsePacket,
  UTP_TYPE_DATA,
  UTP_TYPE_FIN,
  UTP_TYPE_STATE,
  UTP_TYPE_SYN,
} = require('./utp');
const { parsePeerEndpoint } = require('./peer_utils');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest();
}

function buildMessage(id, payload = Buffer.alloc(0)) {
  const msg = Buffer.alloc(4 + 1 + payload.length);
  msg.writeUInt32BE(1 + payload.length, 0);
  msg.writeUInt8(id, 4);
  payload.copy(msg, 5);
  return msg;
}

function makeCompactPeer(ip, port) {
  const parts = ip.split('.').map((x) => Number(x));
  if (parts.length !== 4) throw new Error(`Invalid IPv4 ${ip}`);
  const out = Buffer.alloc(6);
  out[0] = parts[0];
  out[1] = parts[1];
  out[2] = parts[2];
  out[3] = parts[3];
  out.writeUInt16BE(port, 4);
  return out;
}

function parseIpv6TextToBuffer(ip) {
  if (net.isIP(ip) !== 6) {
    throw new Error(`Invalid IPv6 ${ip}`);
  }

  let text = ip.toLowerCase();
  const zoneIndex = text.indexOf('%');
  if (zoneIndex !== -1) {
    text = text.slice(0, zoneIndex);
  }

  const expandPart = (part) => {
    if (!part) return [];
    const segments = part.split(':');
    const output = [];
    for (const segment of segments) {
      if (!segment) continue;
      if (segment.includes('.')) {
        const nums = segment.split('.').map((x) => Number(x));
        if (nums.length !== 4 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          throw new Error(`Invalid embedded IPv4 in IPv6 ${ip}`);
        }
        output.push((nums[0] << 8) | nums[1]);
        output.push((nums[2] << 8) | nums[3]);
      } else {
        output.push(Number.parseInt(segment, 16));
      }
    }
    return output;
  };

  let groups;
  const doubleIndex = text.indexOf('::');
  if (doubleIndex === -1) {
    groups = expandPart(text);
    if (groups.length !== 8) {
      throw new Error(`IPv6 group count mismatch for ${ip}`);
    }
  } else {
    const left = expandPart(text.slice(0, doubleIndex));
    const right = expandPart(text.slice(doubleIndex + 2));
    const zeros = 8 - (left.length + right.length);
    if (zeros < 0) {
      throw new Error(`IPv6 compressed form invalid for ${ip}`);
    }
    groups = left.concat(new Array(zeros).fill(0), right);
  }

  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(groups[i] & 0xffff, i * 2);
  }
  return out;
}

function makeCompactPeer6(ip, port) {
  const out = Buffer.alloc(18);
  parseIpv6TextToBuffer(ip).copy(out, 0);
  out.writeUInt16BE(port, 16);
  return out;
}

async function closeNetServer(server) {
  await new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function closeUdpServer(socket) {
  await new Promise((resolve) => {
    socket.close(() => resolve());
  });
}

function pieceSize(totalLength, pieceLength, index) {
  const start = index * pieceLength;
  return Math.min(pieceLength, totalLength - start);
}

async function runOfflineModuleTests(tempRoot, log) {
  // 1) bencode encode/decode
  const encoded = encode({
    a: Buffer.from('hello', 'utf8'),
    b: 42,
    c: [Buffer.from('x'), 'y'],
  });
  const decoded = decode(encoded);
  assert(Buffer.isBuffer(decoded.a), 'bencode bytes should decode to Buffer');
  assert(decoded.a.toString('utf8') === 'hello', 'bencode bytes value mismatch');
  assert(decoded.b === 42, 'bencode integer value mismatch');

  const prefixPayload = Buffer.concat([encode({ x: 1 }), Buffer.from('tail')]);
  const prefixNode = decodePrefixNode(prefixPayload);
  assert(prefixNode.node.value.x === 1, 'bencode prefix decode value mismatch');
  assert(prefixNode.offset > 0 && prefixNode.offset < prefixPayload.length, 'bencode prefix decode offset mismatch');

  // 2) tracker/peer utility helpers
  const compact = Buffer.concat([
    makeCompactPeer('127.0.0.1', 6881),
    makeCompactPeer('127.0.0.1', 6881),
    makeCompactPeer('10.0.0.2', 51413),
  ]);
  const parsedPeers = parseCompactPeers(compact);
  assert(parsedPeers.length === 3, 'compact peer parse length mismatch');
  const uniquePeers = dedupePeers(parsedPeers);
  assert(uniquePeers.length === 2, 'peer dedupe mismatch');

  const compact6 = Buffer.concat([
    makeCompactPeer6('::1', 7001),
    makeCompactPeer6('2001:db8::1', 7002),
  ]);
  const parsedPeers6 = parseCompactPeers6(compact6);
  assert(parsedPeers6.length === 2, 'compact peer6 parse length mismatch');
  assert(parsedPeers6[0].family === 'ipv6', 'compact peer6 family mismatch');

  const compact6UdpOnly = makeCompactPeer6('2001:b011:1::1', 7003);
  const wrongV4View = parseCompactPeers(compact6UdpOnly);
  assert(
    wrongV4View.some((peer) => peer.ip === '32.1.176.17'),
    'sanity check failed: IPv6 payload should look like fake IPv4 when misparsed as v4'
  );
  const parsedUdpPeers6 = parseUdpAnnouncePeers(compact6UdpOnly, {
    family: 'ipv6',
    socketType: 'udp6',
  });
  assert(parsedUdpPeers6.length === 1, 'udp announce ipv6 parse length mismatch');
  assert(parsedUdpPeers6[0].family === 'ipv6', 'udp announce ipv6 family mismatch');
  assert(parsedUdpPeers6[0].ip === '2001:b011:1::1', 'udp announce ipv6 address mismatch');

  const parsedPeerHintV4 = parsePeerEndpoint('127.0.0.1:6881');
  assert(parsedPeerHintV4 && parsedPeerHintV4.family === 'ipv4', 'peer endpoint IPv4 parse mismatch');
  const parsedPeerHintV6 = parsePeerEndpoint('[2001:db8::2]:6881');
  assert(parsedPeerHintV6 && parsedPeerHintV6.family === 'ipv6', 'peer endpoint IPv6 parse mismatch');

  const magnet = parseMagnetURI('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&tr=udp://tracker.example.com:80/announce');
  assert(magnet.infoHashHex === '0123456789abcdef0123456789abcdef01234567', 'magnet infohash parse mismatch');
  assert(magnet.trackers.length === 1, 'magnet tracker parse mismatch');

  const synPacket = buildPacket(UTP_TYPE_SYN, 500, 7, 0);
  const synParsed = parsePacket(synPacket);
  assert(synParsed.type === UTP_TYPE_SYN, 'uTP packet type mismatch');
  assert(synParsed.connectionId === 500, 'uTP connection id mismatch');
  assert(synParsed.seqNr === 7, 'uTP seq mismatch');

  const compactNode = Buffer.alloc(26);
  compactNode.writeUInt16BE(0x0102, 0);
  compactNode[20] = 1;
  compactNode[21] = 2;
  compactNode[22] = 3;
  compactNode[23] = 4;
  compactNode.writeUInt16BE(6881, 24);
  const dhtNodes = parseNodesCompact(compactNode);
  assert(dhtNodes.length === 1 && dhtNodes[0].host === '1.2.3.4', 'dht compact node parse mismatch');

  const fakeInfoHash = sha1(Buffer.from('offline-info-hash', 'utf8'));
  const fakePeerId = Buffer.from('-ST0001-OFFLINE-PEER1', 'utf8').subarray(0, 20);

  const explicitHints = resolveAnnounceAddressHints({
    ipv4: '198.51.100.9',
    ipv6: '2001:db8::9',
  });
  assert(explicitHints.ipv4 === '198.51.100.9', 'announce hints ipv4 mismatch');
  assert(explicitHints.ipv6 === '2001:db8::9', 'announce hints ipv6 mismatch');

  const announceUrl = buildHttpAnnounceURL('https://tracker.example.com/announce', {
    infoHash: fakeInfoHash,
    peerId: fakePeerId,
    port: 6881,
    uploaded: 0,
    downloaded: 0,
    left: 1024,
    event: 'started',
    ipv4: '198.51.100.9',
    ipv6: '2001:db8::9',
  }, {
    preferIpv6: true,
  });
  assert(announceUrl.searchParams.get('ipv4') === '198.51.100.9', 'http announce ipv4 param mismatch');
  assert(announceUrl.searchParams.get('ipv6') === '2001:db8::9', 'http announce ipv6 param mismatch');
  assert(announceUrl.searchParams.get('ip') === '2001:db8::9', 'http announce preferred ip mismatch');
  const handshake = buildHandshake(fakeInfoHash, fakePeerId);
  assert(handshake.length === 68, 'handshake length mismatch');
  assert(handshake.readUInt8(0) === 19, 'handshake pstrlen mismatch');

  const bitfield = Buffer.from([0b10100000]);
  assert(bitfieldHasPiece(bitfield, 0) === true, 'bitfield index 0 mismatch');
  assert(bitfieldHasPiece(bitfield, 1) === false, 'bitfield index 1 mismatch');
  assert(bitfieldHasPiece(bitfield, 2) === true, 'bitfield index 2 mismatch');

  const wirePeer = new PeerClient({ ip: '127.0.0.1', port: 6553 }, {
    pieceCount: 10,
    infoHash: fakeInfoHash,
    peerId: fakePeerId,
    timeoutMs: 3000,
  });
  wirePeer.handleMessage(14, Buffer.alloc(0));
  assert(wirePeer.bitfieldSeen === true, 'have_all should mark bitfield seen');
  assert(wirePeer.hasPiece(0) === true, 'have_all should mark piece 0 available');
  assert(wirePeer.hasPiece(9) === true, 'have_all should mark last piece available');

  wirePeer.handleMessage(15, Buffer.alloc(0));
  assert(wirePeer.hasPiece(0) === false, 'have_none should clear availability');
  assert(wirePeer.hasPiece(9) === false, 'have_none should clear last piece availability');

  let rejectSeen = false;
  wirePeer.pendingBlocks.set('2:0', {
    expectedLength: 16,
    resolve: () => {},
    reject: () => { rejectSeen = true; },
  });
  const rejectPayload = Buffer.alloc(12);
  rejectPayload.writeUInt32BE(2, 0);
  rejectPayload.writeUInt32BE(0, 4);
  rejectPayload.writeUInt32BE(16, 8);
  wirePeer.handleMessage(16, rejectPayload);
  assert(rejectSeen === true, 'request reject should fail pending block');
  assert(wirePeer.pendingBlocks.has('2:0') === false, 'rejected block should be removed from pending map');

  // 3) synthetic torrent build + parse
  const content = Buffer.from('OpenClaw synthetic BitTorrent payload for local test only.', 'utf8');
  const pieceLength = 16;
  const pieceHashes = [];
  for (let i = 0; i < content.length; i += pieceLength) {
    pieceHashes.push(sha1(content.subarray(i, i + pieceLength)));
  }

  const infoDict = {
    name: 'synthetic.bin',
    'piece length': pieceLength,
    length: content.length,
    pieces: Buffer.concat(pieceHashes),
  };
  const infoHash = sha1(encode(infoDict));

  const torrentPath = path.join(tempRoot, 'offline-synthetic.torrent');
  const torrentObject = {
    announce: 'http://127.0.0.1:8080/announce',
    'announce-list': [['http://127.0.0.1:8080/announce'], ['udp://127.0.0.1:9000/announce']],
    info: infoDict,
  };
  await fs.promises.writeFile(torrentPath, encode(torrentObject));

  const meta = parseTorrentFile(torrentPath);
  assert(meta.infoHash.equals(infoHash), 'torrent infoHash mismatch');
  assert(meta.pieceCount === pieceHashes.length, 'torrent piece count mismatch');
  assert(meta.trackers.length === 2, 'tracker count mismatch');

  // 4) storage read/write (single + multi)
  const singleOut = path.join(tempRoot, 'single-output');
  const singleStorage = new TorrentStorage(meta, singleOut);
  await singleStorage.prepare();
  for (let i = 0; i < meta.pieceCount; i += 1) {
    const start = i * meta.pieceLength;
    const end = start + pieceSize(meta.totalLength, meta.pieceLength, i);
    await singleStorage.writePiece(i, content.subarray(start, end));
  }
  const verifyPieces = [];
  for (let i = 0; i < meta.pieceCount; i += 1) {
    verifyPieces.push(await singleStorage.readPiece(i));
  }
  assert(Buffer.concat(verifyPieces).equals(content), 'single-file storage mismatch');

  const multiMeta = {
    pieceLength: 8,
    totalLength: 14,
    files: [
      { length: 5, pathParts: ['multi', 'a.bin'] },
      { length: 9, pathParts: ['multi', 'b.bin'] },
    ],
  };
  const multiData = Buffer.from('abcdefghijklmn', 'utf8');
  const multiStorage = new TorrentStorage(multiMeta, path.join(tempRoot, 'multi-output'));
  await multiStorage.prepare();
  await multiStorage.writePiece(0, multiData.subarray(0, 8));
  await multiStorage.writePiece(1, multiData.subarray(8, 14));
  const multiJoined = Buffer.concat([
    await multiStorage.readPiece(0),
    await multiStorage.readPiece(1),
  ]);
  assert(multiJoined.equals(multiData), 'multi-file storage mismatch');

  // 5) progress save/load
  const progressPath = path.join(tempRoot, 'resume.bt-progress.json');
  const progress = new ProgressStore(progressPath, meta.infoHashHex, meta.pieceCount);
  const completed = Array(meta.pieceCount).fill(false);
  completed[0] = true;
  await progress.save(completed, { note: 'offline-self-test' });
  const loaded = await progress.load();
  assert(loaded[0] === true, 'progress load piece 0 mismatch');
  assert(loaded[1] === false, 'progress load piece 1 mismatch');

  log('[self-test] offline module checks passed');

  return { meta, content, pieceLength };
}

function incSeq16(value) {
  return (value + 1) & 0xffff;
}

function createMockPeerServer({ content, infoHash, pieceLength }) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let handshakeDone = false;
    const remotePeerId = Buffer.from('-ST0001-REMOTE-PEERID', 'utf8').subarray(0, 20);
    const pieceCount = Math.ceil(content.length / pieceLength);
    const bitfield = Buffer.alloc(Math.ceil(pieceCount / 8));
    for (let i = 0; i < pieceCount; i += 1) {
      const byteIndex = Math.floor(i / 8);
      const bitIndex = i % 8;
      bitfield[byteIndex] |= (0x80 >> bitIndex);
    }

    function tryParse() {
      if (!handshakeDone) {
        if (buffer.length < 1) return;
        const pstrlen = buffer.readUInt8(0);
        const hsLen = 49 + pstrlen;
        if (buffer.length < hsLen) return;

        const handshake = buffer.subarray(0, hsLen);
        buffer = buffer.subarray(hsLen);

        const protocol = handshake.subarray(1, 1 + pstrlen).toString('utf8');
        const gotInfoHash = handshake.subarray(1 + pstrlen + 8, 1 + pstrlen + 8 + 20);
        if (protocol !== 'BitTorrent protocol' || !gotInfoHash.equals(infoHash)) {
          socket.destroy();
          return;
        }

        socket.write(buildHandshake(infoHash, remotePeerId));
        socket.write(buildMessage(5, bitfield));
        handshakeDone = true;
      }

      while (buffer.length >= 4) {
        const msgLen = buffer.readUInt32BE(0);
        if (buffer.length < 4 + msgLen) return;

        const packet = buffer.subarray(4, 4 + msgLen);
        buffer = buffer.subarray(4 + msgLen);

        if (msgLen === 0) continue;

        const id = packet.readUInt8(0);
        const payload = packet.subarray(1);

        if (id === 2) {
          socket.write(buildMessage(1));
          continue;
        }

        if (id === 6 && payload.length === 12) {
          const index = payload.readUInt32BE(0);
          const begin = payload.readUInt32BE(4);
          const length = payload.readUInt32BE(8);

          const globalStart = index * pieceLength + begin;
          const globalEnd = globalStart + length;
          if (globalStart >= content.length || globalEnd > content.length) {
            socket.destroy();
            return;
          }

          const block = content.subarray(globalStart, globalEnd);
          const piecePayload = Buffer.alloc(8 + block.length);
          piecePayload.writeUInt32BE(index, 0);
          piecePayload.writeUInt32BE(begin, 4);
          block.copy(piecePayload, 8);
          socket.write(buildMessage(7, piecePayload));
        }
      }
    }

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      tryParse();
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
      });
    });
  });
}

function createMockUtpPeerServer({ content, infoHash, pieceLength }) {
  const socket = dgram.createSocket('udp4');
  const sessions = new Map();
  const remotePeerId = Buffer.from('-ST0001-REMOTE-U-PEER', 'utf8').subarray(0, 20);
  const pieceCount = Math.ceil(content.length / pieceLength);
  const bitfield = Buffer.alloc(Math.ceil(pieceCount / 8));
  for (let i = 0; i < pieceCount; i += 1) {
    const byteIndex = Math.floor(i / 8);
    const bitIndex = i % 8;
    bitfield[byteIndex] |= (0x80 >> bitIndex);
  }

  const sessionKey = (rinfo) => `${rinfo.address}:${rinfo.port}`;

  function sendPacket(session, type, seqNr, payload = Buffer.alloc(0)) {
    const packet = buildPacket(
      type,
      session.sendConnectionId,
      seqNr,
      session.lastClientSeq,
      payload
    );
    socket.send(packet, session.port, session.address);
  }

  function sendState(session) {
    sendPacket(session, UTP_TYPE_STATE, session.serverSeq, Buffer.alloc(0));
  }

  function sendData(session, payload) {
    for (let offset = 0; offset < payload.length; offset += 1000) {
      const end = Math.min(payload.length, offset + 1000);
      const chunk = payload.subarray(offset, end);
      session.serverSeq = incSeq16(session.serverSeq);
      sendPacket(session, UTP_TYPE_DATA, session.serverSeq, chunk);
    }
  }

  function processBtStream(session, incoming) {
    session.btBuffer = Buffer.concat([session.btBuffer, incoming]);

    if (!session.btHandshakeDone) {
      if (session.btBuffer.length < 1) return;
      const pstrlen = session.btBuffer.readUInt8(0);
      const hsLen = 49 + pstrlen;
      if (session.btBuffer.length < hsLen) return;

      const handshake = session.btBuffer.subarray(0, hsLen);
      session.btBuffer = session.btBuffer.subarray(hsLen);

      const protocol = handshake.subarray(1, 1 + pstrlen).toString('utf8');
      const gotInfoHash = handshake.subarray(1 + pstrlen + 8, 1 + pstrlen + 8 + 20);
      if (protocol !== 'BitTorrent protocol' || !gotInfoHash.equals(infoHash)) {
        sessions.delete(session.key);
        return;
      }

      sendData(session, buildHandshake(infoHash, remotePeerId));
      sendData(session, buildMessage(5, bitfield));
      session.btHandshakeDone = true;
    }

    while (session.btBuffer.length >= 4) {
      const msgLen = session.btBuffer.readUInt32BE(0);
      if (session.btBuffer.length < 4 + msgLen) return;

      const packet = session.btBuffer.subarray(4, 4 + msgLen);
      session.btBuffer = session.btBuffer.subarray(4 + msgLen);

      if (msgLen === 0) continue;
      const id = packet.readUInt8(0);
      const payload = packet.subarray(1);

      if (id === 2) {
        sendData(session, buildMessage(1));
        continue;
      }

      if (id === 6 && payload.length === 12) {
        const index = payload.readUInt32BE(0);
        const begin = payload.readUInt32BE(4);
        const length = payload.readUInt32BE(8);

        const globalStart = index * pieceLength + begin;
        const globalEnd = globalStart + length;
        if (globalStart >= content.length || globalEnd > content.length) {
          sessions.delete(session.key);
          return;
        }

        const block = content.subarray(globalStart, globalEnd);
        const piecePayload = Buffer.alloc(8 + block.length);
        piecePayload.writeUInt32BE(index, 0);
        piecePayload.writeUInt32BE(begin, 4);
        block.copy(piecePayload, 8);
        sendData(session, buildMessage(7, piecePayload));
      }
    }
  }

  socket.on('message', (msg, rinfo) => {
    let packet;
    try {
      packet = parsePacket(msg);
    } catch (_) {
      return;
    }

    const key = sessionKey(rinfo);

    if (packet.type === UTP_TYPE_SYN) {
      const session = {
        key,
        address: rinfo.address,
        port: rinfo.port,
        sendConnectionId: packet.connectionId,
        recvConnectionId: (packet.connectionId + 1) & 0xffff,
        lastClientSeq: packet.seqNr,
        serverSeq: crypto.randomBytes(2).readUInt16BE(0),
        btBuffer: Buffer.alloc(0),
        btHandshakeDone: false,
      };
      sessions.set(key, session);
      sendState(session);
      return;
    }

    const session = sessions.get(key);
    if (!session) return;

    if (packet.type === UTP_TYPE_STATE) {
      return;
    }

    if (packet.connectionId !== session.recvConnectionId) {
      return;
    }

    if (packet.type === UTP_TYPE_DATA) {
      const expected = incSeq16(session.lastClientSeq);
      if (packet.seqNr === expected) {
        session.lastClientSeq = packet.seqNr;
        if (packet.payload.length > 0) {
          processBtStream(session, packet.payload);
        }
      }
      sendState(session);
      return;
    }

    if (packet.type === UTP_TYPE_FIN) {
      const expected = incSeq16(session.lastClientSeq);
      if (packet.seqNr === expected) {
        session.lastClientSeq = packet.seqNr;
      }
      sendState(session);
      sessions.delete(key);
    }
  });

  return new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        socket,
        port: socket.address().port,
      });
    });
  });
}

function createMockHttpTracker(compactPeers, options = {}) {
  const compactPeers6 = Buffer.isBuffer(options.compactPeers6) ? options.compactPeers6 : null;
  let lastRequestURL = '';

  const server = http.createServer((req, res) => {
    lastRequestURL = req.url || '';
    if (!req.url || !req.url.startsWith('/announce')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const payload = {
      interval: 15,
      peers: compactPeers,
    };
    if (compactPeers6) {
      payload.peers6 = compactPeers6;
    }

    const body = encode(payload);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/announce`,
        getLastRequestURL: () => lastRequestURL,
      });
    });
  });
}

function createMockUdpTracker(compactPeers) {
  const socket = dgram.createSocket('udp4');
  const connectionId = crypto.randomBytes(8);

  socket.on('message', (msg, rinfo) => {
    if (msg.length < 16) return;

    const action = msg.readUInt32BE(8);
    const tx = msg.readUInt32BE(12);

    if (action === 0) {
      const response = Buffer.alloc(16);
      response.writeUInt32BE(0, 0);
      response.writeUInt32BE(tx, 4);
      connectionId.copy(response, 8);
      socket.send(response, rinfo.port, rinfo.address);
      return;
    }

    if (action === 1 && msg.length >= 98) {
      const response = Buffer.alloc(20 + compactPeers.length);
      response.writeUInt32BE(1, 0);
      response.writeUInt32BE(tx, 4);
      response.writeUInt32BE(15, 8);
      response.writeUInt32BE(0, 12);
      response.writeUInt32BE(1, 16);
      compactPeers.copy(response, 20);
      socket.send(response, rinfo.port, rinfo.address);
    }
  });

  return new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        socket,
        url: `udp://127.0.0.1:${socket.address().port}/announce`,
      });
    });
  });
}

function isListenPermissionError(err) {
  if (!err) return false;
  if (err.code === 'EPERM' || err.code === 'EACCES') return true;
  return /operation not permitted/i.test(String(err.message || ''));
}

function isIpv6UnavailableError(err) {
  if (!err) return false;
  if (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL' || err.code === 'ENETUNREACH') return true;
  return /address family not supported/i.test(String(err.message || ''));
}

async function runOptionalNetworkIntegration(meta, content, pieceLength, log) {
  const cleanup = [];

  try {
    const { server: peerServer, port: peerPort } = await createMockPeerServer({
      content,
      infoHash: meta.infoHash,
      pieceLength,
    });
    cleanup.push(() => closeNetServer(peerServer));

    const compactPeer = makeCompactPeer('127.0.0.1', peerPort);
    const compactPeer6 = makeCompactPeer6('2001:db8::1', peerPort);
    const {
      server: httpTracker,
      url: httpURL,
      getLastRequestURL,
    } = await createMockHttpTracker(compactPeer, {
      compactPeers6: compactPeer6,
    });
    cleanup.push(() => closeNetServer(httpTracker));

    const { socket: udpTracker, url: udpURL } = await createMockUdpTracker(compactPeer);
    cleanup.push(() => closeUdpServer(udpTracker));

    const selfPeerId = Buffer.from('-ST0001-SELFTEST-PEER', 'utf8').subarray(0, 20);

    const announce = await announceTrackers([httpURL, udpURL], {
      infoHash: meta.infoHash,
      peerId: selfPeerId,
      port: 6881,
      uploaded: 0,
      downloaded: 0,
      left: meta.totalLength,
      event: 'started',
      ipv6: '2001:db8::9',
    }, 3000, {
      preferIpv6: true,
      announceIpv6: '2001:db8::9',
    });

    assert(announce.peers.some((peer) => peer.ip === '127.0.0.1' && peer.port === peerPort), 'tracker did not return mock peer');
    assert(announce.peers.some((peer) => peer.family === 'ipv6'), 'tracker peers6 path did not yield ipv6 peer');
    assert(announce.peers[0] && announce.peers[0].family === 'ipv6', 'preferIpv6 did not prioritize ipv6 peers');

    const lastRequest = getLastRequestURL();
    assert(lastRequest.includes('ipv6='), 'http tracker request missing ipv6 param');
    assert(lastRequest.includes('ip='), 'http tracker request missing preferred ip param');

    const peerClient = new PeerClient({ ip: '127.0.0.1', port: peerPort }, {
      pieceCount: meta.pieceCount,
      infoHash: meta.infoHash,
      peerId: selfPeerId,
      timeoutMs: 5000,
    });

    await peerClient.connect();

    const rebuilt = [];
    for (let index = 0; index < meta.pieceCount; index += 1) {
      const size = pieceSize(meta.totalLength, meta.pieceLength, index);
      // eslint-disable-next-line no-await-in-loop
      const piece = await peerClient.downloadPiece(index, size, {
        blockSize: 8,
        timeoutMs: 5000,
      });
      assert(sha1(piece).equals(meta.pieceHashes[index]), `downloaded piece hash mismatch at index ${index}`);
      rebuilt.push(piece);
    }

    peerClient.close();
    assert(Buffer.concat(rebuilt).equals(content), 'network peer download content mismatch');

    log('[self-test] network integration checks passed');
  } finally {
    while (cleanup.length > 0) {
      const item = cleanup.pop();
      try {
        // eslint-disable-next-line no-await-in-loop
        await item();
      } catch (_) {
        // best effort
      }
    }
  }
}

async function runOptionalUtpIntegration(meta, content, pieceLength, log) {
  const cleanup = [];

  try {
    const { socket: utpServer, port } = await createMockUtpPeerServer({
      content,
      infoHash: meta.infoHash,
      pieceLength,
    });
    cleanup.push(() => closeUdpServer(utpServer));

    const selfPeerId = Buffer.from('-ST0001-SELFTEST-UTP1', 'utf8').subarray(0, 20);
    const peerClient = new PeerClient({ ip: '127.0.0.1', port }, {
      pieceCount: meta.pieceCount,
      infoHash: meta.infoHash,
      peerId: selfPeerId,
      timeoutMs: 5000,
      transport: 'utp',
      utpConnectTimeoutMs: 3000,
    });

    await peerClient.connect();
    assert(peerClient.connectedTransport === 'utp', 'uTP integration did not select uTP transport');

    const rebuilt = [];
    for (let index = 0; index < meta.pieceCount; index += 1) {
      const size = pieceSize(meta.totalLength, meta.pieceLength, index);
      // eslint-disable-next-line no-await-in-loop
      const piece = await peerClient.downloadPiece(index, size, {
        blockSize: 8,
        timeoutMs: 5000,
      });
      assert(sha1(piece).equals(meta.pieceHashes[index]), `uTP piece hash mismatch at index ${index}`);
      rebuilt.push(piece);
    }

    peerClient.close();
    assert(Buffer.concat(rebuilt).equals(content), 'uTP peer download content mismatch');

    log('[self-test] uTP data-channel integration checks passed');
  } finally {
    while (cleanup.length > 0) {
      const item = cleanup.pop();
      try {
        // eslint-disable-next-line no-await-in-loop
        await item();
      } catch (_) {
        // best effort
      }
    }
  }
}

async function runOptionalIpv6Loopback(log) {
  const server = net.createServer((socket) => {
    socket.end('ok');
  });

  try {
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '::1', () => {
        resolve(server.address().port);
      });
    });

    await new Promise((resolve, reject) => {
      const client = net.createConnection({ host: '::1', port, family: 6 }, () => {});
      let got = '';

      client.on('data', (chunk) => {
        got += chunk.toString('utf8');
      });
      client.on('end', () => {
        if (got !== 'ok') {
          reject(new Error(`Unexpected IPv6 loopback payload: ${got}`));
          return;
        }
        resolve();
      });
      client.on('error', reject);
    });

    log('[self-test] IPv6 loopback checks passed');
  } finally {
    await closeNetServer(server);
  }
}

async function runSelfTest(options = {}) {
  const verbose = options.verbose !== false;
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bt-mvp-selftest-'));

  function log(line) {
    if (verbose) console.log(line);
  }

  try {
    const offline = await runOfflineModuleTests(tempRoot, log);

    try {
      await runOptionalNetworkIntegration(offline.meta, offline.content, offline.pieceLength, log);
    } catch (err) {
      if (isListenPermissionError(err)) {
        log('[self-test] network integration skipped: sandbox does not allow local listen/bind');
      } else {
        throw err;
      }
    }

    try {
      await runOptionalUtpIntegration(offline.meta, offline.content, offline.pieceLength, log);
    } catch (err) {
      if (isListenPermissionError(err)) {
        log('[self-test] uTP integration skipped: sandbox does not allow local listen/bind');
      } else {
        throw err;
      }
    }

    try {
      await runOptionalIpv6Loopback(log);
    } catch (err) {
      if (isListenPermissionError(err) || isIpv6UnavailableError(err)) {
        log('[self-test] IPv6 loopback skipped: environment does not expose usable ::1 listener');
      } else {
        throw err;
      }
    }

    log('[self-test] all checks passed');
    return true;
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
}

module.exports = {
  runSelfTest,
};
