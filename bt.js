#!/usr/bin/env node
'use strict';

const path = require('path');
const crypto = require('crypto');

const { parseTorrentFile } = require('./bt/torrent');
const { TorrentStorage } = require('./bt/storage');
const { ProgressStore, defaultProgressPath } = require('./bt/progress');
const { announceTrackers, dedupePeers } = require('./bt/tracker');
const { PeerClient } = require('./bt/peer');
const { runSelfTest } = require('./bt/selftest');

function printUsage() {
  console.log(`BitTorrent MVP Downloader (Node.js zero-deps)\n\nUsage:\n  node bt.js --torrent <file.torrent> [--out <dir>] [--port <num>] [--peer <ip:port>]\n\nOptions:\n  --torrent <path>          Path to .torrent file\n  --out <dir>               Output directory (default: ./downloads)\n  --port <num>              Local peer port for tracker announce (default: 6881)\n  --peer <ip:port>          Add direct peer (repeatable)\n  --progress-file <path>    Override progress file path\n  --timeout-ms <num>        Peer/tracker timeout ms (default: 10000)\n  --block-size <num>        Request block size bytes (default: 16384)\n  --max-rounds <num>        Tracker/peer retry rounds (default: 3)\n  --no-resume               Ignore existing progress file\n  --self-test               Run local synthetic self-test and exit\n  --help                    Show this help\n`);
}

function parseIntStrict(value, fieldName) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${fieldName}: ${value}`);
  }
  return n;
}

function parsePositiveInt(value, fieldName) {
  const n = parseIntStrict(value, fieldName);
  if (n <= 0) {
    throw new Error(`Invalid ${fieldName}: must be > 0`);
  }
  return n;
}

function parsePeerSpec(input) {
  const index = input.lastIndexOf(':');
  if (index <= 0 || index === input.length - 1) {
    throw new Error(`Invalid peer format: ${input} (expected ip:port)`);
  }

  const ip = input.slice(0, index);
  const port = parsePositiveInt(input.slice(index + 1), 'peer port');
  if (port > 65535) {
    throw new Error(`Invalid peer port: ${port}`);
  }
  return { ip, port };
}

function parseArgs(argv) {
  const args = {
    outDir: path.resolve(process.cwd(), 'downloads'),
    port: 6881,
    timeoutMs: 10000,
    blockSize: 16 * 1024,
    maxRounds: 3,
    noResume: false,
    peers: [],
    selfTest: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--self-test') {
      args.selfTest = true;
      continue;
    }
    if (arg === '--no-resume') {
      args.noResume = true;
      continue;
    }

    const takeValue = () => {
      i += 1;
      if (i >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[i];
    };

    if (arg === '--torrent') {
      args.torrentPath = takeValue();
      continue;
    }
    if (arg.startsWith('--torrent=')) {
      args.torrentPath = arg.slice('--torrent='.length);
      continue;
    }

    if (arg === '--out') {
      args.outDir = path.resolve(takeValue());
      continue;
    }
    if (arg.startsWith('--out=')) {
      args.outDir = path.resolve(arg.slice('--out='.length));
      continue;
    }

    if (arg === '--port') {
      args.port = parsePositiveInt(takeValue(), 'port');
      continue;
    }
    if (arg.startsWith('--port=')) {
      args.port = parsePositiveInt(arg.slice('--port='.length), 'port');
      continue;
    }

    if (arg === '--timeout-ms') {
      args.timeoutMs = parsePositiveInt(takeValue(), 'timeout-ms');
      continue;
    }
    if (arg.startsWith('--timeout-ms=')) {
      args.timeoutMs = parsePositiveInt(arg.slice('--timeout-ms='.length), 'timeout-ms');
      continue;
    }

    if (arg === '--block-size') {
      args.blockSize = parsePositiveInt(takeValue(), 'block-size');
      continue;
    }
    if (arg.startsWith('--block-size=')) {
      args.blockSize = parsePositiveInt(arg.slice('--block-size='.length), 'block-size');
      continue;
    }

    if (arg === '--max-rounds') {
      args.maxRounds = parsePositiveInt(takeValue(), 'max-rounds');
      continue;
    }
    if (arg.startsWith('--max-rounds=')) {
      args.maxRounds = parsePositiveInt(arg.slice('--max-rounds='.length), 'max-rounds');
      continue;
    }

    if (arg === '--progress-file') {
      args.progressFile = path.resolve(takeValue());
      continue;
    }
    if (arg.startsWith('--progress-file=')) {
      args.progressFile = path.resolve(arg.slice('--progress-file='.length));
      continue;
    }

    if (arg === '--peer') {
      args.peers.push(parsePeerSpec(takeValue()));
      continue;
    }
    if (arg.startsWith('--peer=')) {
      args.peers.push(parsePeerSpec(arg.slice('--peer='.length)));
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (args.port > 65535) {
    throw new Error(`Invalid port: ${args.port}`);
  }

  return args;
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  const text = value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value).toString();
  return `${text}${units[unit]}`;
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest();
}

function countCompleted(completed) {
  let count = 0;
  for (const done of completed) {
    if (done) count += 1;
  }
  return count;
}

function generatePeerId() {
  const prefix = '-ND0001-';
  const tail = crypto.randomBytes(12).toString('hex').slice(0, 12);
  const peerId = Buffer.from(`${prefix}${tail}`, 'ascii');
  if (peerId.length !== 20) {
    throw new Error('Generated peer_id is not 20 bytes');
  }
  return peerId;
}

function pickNextPiece(completed, peer, pieceCount) {
  for (let i = 0; i < pieceCount; i += 1) {
    if (completed[i]) continue;
    if (!peer.hasPiece(i)) continue;
    return i;
  }
  return -1;
}

async function verifyResumedPieces(meta, storage, completed) {
  let verifiedBytes = 0;

  for (let i = 0; i < completed.length; i += 1) {
    if (!completed[i]) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const piece = await storage.readPiece(i);
      const ok = sha1(piece).equals(meta.pieceHashes[i]);
      if (!ok) {
        completed[i] = false;
        continue;
      }
      verifiedBytes += piece.length;
    } catch (_) {
      completed[i] = false;
    }
  }

  return verifiedBytes;
}

function startProgressPrinter(meta, state, completed) {
  let lastLength = 0;
  const timer = setInterval(() => {
    const elapsedSec = Math.max(1, (Date.now() - state.startTimeMs) / 1000);
    const speed = state.receivedBytes / elapsedSec;
    const visibleDone = Math.min(meta.totalLength, state.verifiedBytes + state.inflightBytes);
    const percent = meta.totalLength === 0 ? 100 : (visibleDone / meta.totalLength) * 100;
    const donePieces = countCompleted(completed);

    const line = `Progress ${percent.toFixed(2)}% ${formatBytes(visibleDone)}/${formatBytes(meta.totalLength)} Speed ${formatBytes(speed)}/s pieces ${donePieces}/${meta.pieceCount} peers ${state.peersSucceeded}/${state.peersTried}`;

    process.stdout.write(`\r${line.padEnd(lastLength)}`);
    lastLength = line.length;
  }, 1000);

  return () => {
    clearInterval(timer);
    if (lastLength > 0) {
      process.stdout.write(`\r${' '.repeat(lastLength)}\r`);
    }
  };
}

function printTrackerResults(results) {
  for (const item of results) {
    if (item.ok) {
      console.log(`[tracker] ok ${item.tracker} peers=${item.peerCount}`);
    } else {
      console.log(`[tracker] fail ${item.tracker} ${item.error}`);
    }
  }
}

async function downloadFromPeer(peerInfo, context) {
  const peer = new PeerClient(peerInfo, {
    pieceCount: context.meta.pieceCount,
    infoHash: context.meta.infoHash,
    peerId: context.peerId,
    timeoutMs: context.options.timeoutMs,
  });

  try {
    await peer.connect();

    while (true) {
      if (countCompleted(context.completed) === context.meta.pieceCount) {
        break;
      }

      const pieceIndex = pickNextPiece(context.completed, peer, context.meta.pieceCount);
      if (pieceIndex === -1) {
        break;
      }

      const size = context.storage.pieceSize(pieceIndex);
      context.state.currentPiece = pieceIndex;
      context.state.inflightBytes = 0;

      const piece = await peer.downloadPiece(pieceIndex, size, {
        blockSize: context.options.blockSize,
        timeoutMs: context.options.timeoutMs,
        onBlock: (bytes) => {
          context.state.receivedBytes += bytes;
          context.state.inflightBytes += bytes;
        },
      });

      const digest = sha1(piece);
      if (!digest.equals(context.meta.pieceHashes[pieceIndex])) {
        throw new Error(`piece ${pieceIndex} SHA1 mismatch`);
      }

      await context.storage.writePiece(pieceIndex, piece);
      context.completed[pieceIndex] = true;
      context.state.verifiedBytes += piece.length;
      context.state.inflightBytes = 0;
      context.state.currentPiece = -1;

      // eslint-disable-next-line no-await-in-loop
      await context.progressStore.save(context.completed, {
        verifiedBytes: context.state.verifiedBytes,
      });
    }
  } finally {
    peer.close();
  }
}

async function downloadTorrent(options) {
  const meta = parseTorrentFile(options.torrentPath);
  const storage = new TorrentStorage(meta, options.outDir);
  await storage.prepare();

  const progressPath = options.progressFile || defaultProgressPath(options.outDir, meta.name, meta.infoHashHex);
  const progressStore = new ProgressStore(progressPath, meta.infoHashHex, meta.pieceCount);

  let completed = Array(meta.pieceCount).fill(false);
  if (!options.noResume) {
    try {
      completed = await progressStore.load();
    } catch (err) {
      console.log(`[resume] ignore progress file: ${err.message}`);
      completed = Array(meta.pieceCount).fill(false);
    }
  }

  let verifiedBytes = await verifyResumedPieces(meta, storage, completed);
  await progressStore.save(completed, { verifiedBytes });

  const peerId = generatePeerId();
  const state = {
    startTimeMs: Date.now(),
    verifiedBytes,
    inflightBytes: 0,
    receivedBytes: 0,
    peersTried: 0,
    peersSucceeded: 0,
    currentPiece: -1,
  };

  console.log(`Torrent: ${meta.name}`);
  console.log(`Info hash: ${meta.infoHashHex}`);
  console.log(`Total size: ${formatBytes(meta.totalLength)} (${meta.totalLength} bytes)`);
  console.log(`Pieces: ${meta.pieceCount} x ${meta.pieceLength}`);
  console.log(`Output dir: ${options.outDir}`);
  console.log(`Progress file: ${progressPath}`);

  const stopProgress = startProgressPrinter(meta, state, completed);

  let startedAnnounced = false;

  try {
    for (let round = 1; round <= options.maxRounds; round += 1) {
      if (countCompleted(completed) === meta.pieceCount) break;

      console.log(`\n[round ${round}] collecting peers`);
      const trackerParams = {
        infoHash: meta.infoHash,
        peerId,
        port: options.port,
        uploaded: 0,
        downloaded: state.verifiedBytes,
        left: Math.max(0, meta.totalLength - state.verifiedBytes),
        event: startedAnnounced ? undefined : 'started',
      };

      let trackerPeers = [];
      if (meta.trackers.length > 0) {
        const announced = await announceTrackers(meta.trackers, trackerParams, options.timeoutMs);
        trackerPeers = announced.peers;
        printTrackerResults(announced.results);
      }

      startedAnnounced = true;
      const peers = dedupePeers([...options.peers, ...trackerPeers]);
      if (peers.length === 0) {
        console.log('[peer] no peers available in this round');
        continue;
      }

      for (const peer of peers) {
        if (countCompleted(completed) === meta.pieceCount) break;

        state.peersTried += 1;
        try {
          // eslint-disable-next-line no-await-in-loop
          await downloadFromPeer(peer, {
            meta,
            storage,
            completed,
            progressStore,
            peerId,
            options,
            state,
          });
          state.peersSucceeded += 1;
        } catch (err) {
          console.log(`\n[peer ${peer.ip}:${peer.port}] ${err.message}`);
        }
      }
    }
  } finally {
    stopProgress();
  }

  const done = countCompleted(completed) === meta.pieceCount;
  if (done) {
    if (meta.trackers.length > 0) {
      try {
        await announceTrackers(meta.trackers, {
          infoHash: meta.infoHash,
          peerId,
          port: options.port,
          uploaded: 0,
          downloaded: meta.totalLength,
          left: 0,
          event: 'completed',
        }, options.timeoutMs);
      } catch (_) {
        // best effort only
      }
    }

    await progressStore.save(completed, {
      verifiedBytes: meta.totalLength,
      completedAt: new Date().toISOString(),
    });

    console.log('Download completed and SHA1 piece verification passed.');
    return 0;
  }

  console.log('Download incomplete: ran out of available peers before all pieces were verified.');
  return 2;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (args.help || process.argv.length <= 2) {
    printUsage();
    process.exitCode = 0;
    return;
  }

  if (args.selfTest) {
    try {
      await runSelfTest({ verbose: true });
      process.exitCode = 0;
    } catch (err) {
      console.error(`Self-test failed: ${err.stack || err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (!args.torrentPath) {
    console.error('Error: --torrent is required');
    printUsage();
    process.exitCode = 1;
    return;
  }

  try {
    const code = await downloadTorrent(args);
    process.exitCode = code;
  } catch (err) {
    console.error(`Fatal: ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  downloadTorrent,
  generatePeerId,
};
