#!/usr/bin/env node
'use strict';

const path = require('path');
const { disableProxyEnv } = require('./bt/no_proxy');
const disabledProxyEnv = disableProxyEnv();

const { runSelfTest } = require('./bt/selftest');
const { downloadTorrent, formatBytes, generatePeerId } = require('./bt/engine');
const { parsePeerEndpoint } = require('./bt/peer_utils');

function printUsage() {
  console.log(`BitTorrent MVP Downloader (Node.js zero-deps)\n\nUsage:\n  node bt.js --torrent <file.torrent> [--out <dir>]\n  node bt.js --magnet <magnet:?xt=...> [--out <dir>]\n\nOptions:\n  --torrent <path>              Path to .torrent file\n  --magnet <uri>                Magnet URI (supports btih + tr)\n  --out <dir>                   Output directory (default: /mnt/bt_share_192_168_1_140_1/BT)\n  --port <num>                  Local peer port for tracker announce (default: 6881)\n  --peer <ip:port>              Add direct peer (repeatable)\n  --transport <mode>            utp-preferred|auto|tcp|utp (default: utp-preferred)\n  --net-profile <name>          auto|default|cn (default: cn)\n  --prefer-ipv6                 Prefer IPv6 peers when available\n  --no-transport-fallback       Disable per-peer transport fallback\n  --utp-connect-timeout-ms      uTP connect timeout (default: 2500)\n  --utp-retransmit-ms           uTP retransmit timeout (default: 900)\n  --max-peer-concurrency <num>  Max peers dialed in parallel per round (default: 6)\n  --progress-file <path>        Override progress file path\n  --timeout-ms <num>            Peer/tracker timeout ms (default: 10000)\n  --block-size <num>            Request block size bytes (default: 16384)\n  --max-rounds <num>            Tracker/peer retry rounds (default: 3)\n  --max-dht-queries <num>       DHT query cap (default: 40)\n  --max-dht-peers <num>         DHT peer cap (default: 200)\n  --max-utp-probes <num>        uTP connectivity probe cap (default: 20)\n  --no-dht                      Disable DHT peer discovery\n  --no-pex                      Disable PEX peer discovery\n  --no-utp-probe                Disable uTP connectivity probing\n  --no-resume                   Ignore existing progress file\n  --self-test                   Run local synthetic self-test and exit\n  --help                        Show this help\n`);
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
  const parsed = parsePeerEndpoint(input, {
    source: 'manual',
    transports: ['tcp', 'utp'],
  });
  if (!parsed) {
    throw new Error(`Invalid peer format: ${input} (expected ip:port or [ipv6]:port)`);
  }
  return parsed;
}

function parseArgs(argv) {
  const args = {
    outDir: '/mnt/bt_share_192_168_1_140_1/BT',
    port: 6881,
    timeoutMs: 10000,
    blockSize: 16 * 1024,
    maxRounds: 3,
    maxDhtQueries: 40,
    maxDhtPeers: 200,
    maxUtpProbes: 20,
    maxPeerConcurrency: 6,
    transportMode: 'utp-preferred',
    netProfile: 'cn',
    preferIpv6: false,
    allowTransportFallback: true,
    utpConnectTimeoutMs: 2500,
    utpRetransmitTimeoutMs: 900,
    enableDht: true,
    enablePex: true,
    enableUtpProbe: true,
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
    if (arg === '--no-dht') {
      args.enableDht = false;
      continue;
    }
    if (arg === '--no-pex') {
      args.enablePex = false;
      continue;
    }
    if (arg === '--no-utp-probe') {
      args.enableUtpProbe = false;
      continue;
    }
    if (arg === '--no-transport-fallback') {
      args.allowTransportFallback = false;
      continue;
    }
    if (arg === '--prefer-ipv6') {
      args.preferIpv6 = true;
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

    if (arg === '--magnet') {
      args.magnetURI = takeValue();
      continue;
    }
    if (arg.startsWith('--magnet=')) {
      args.magnetURI = arg.slice('--magnet='.length);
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

    if (arg === '--max-dht-queries') {
      args.maxDhtQueries = parsePositiveInt(takeValue(), 'max-dht-queries');
      continue;
    }
    if (arg.startsWith('--max-dht-queries=')) {
      args.maxDhtQueries = parsePositiveInt(arg.slice('--max-dht-queries='.length), 'max-dht-queries');
      continue;
    }

    if (arg === '--max-dht-peers') {
      args.maxDhtPeers = parsePositiveInt(takeValue(), 'max-dht-peers');
      continue;
    }
    if (arg.startsWith('--max-dht-peers=')) {
      args.maxDhtPeers = parsePositiveInt(arg.slice('--max-dht-peers='.length), 'max-dht-peers');
      continue;
    }

    if (arg === '--max-utp-probes') {
      args.maxUtpProbes = parsePositiveInt(takeValue(), 'max-utp-probes');
      continue;
    }
    if (arg.startsWith('--max-utp-probes=')) {
      args.maxUtpProbes = parsePositiveInt(arg.slice('--max-utp-probes='.length), 'max-utp-probes');
      continue;
    }

    if (arg === '--max-peer-concurrency') {
      args.maxPeerConcurrency = parsePositiveInt(takeValue(), 'max-peer-concurrency');
      continue;
    }
    if (arg.startsWith('--max-peer-concurrency=')) {
      args.maxPeerConcurrency = parsePositiveInt(arg.slice('--max-peer-concurrency='.length), 'max-peer-concurrency');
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

    if (arg === '--transport') {
      args.transportMode = String(takeValue() || '').trim().toLowerCase();
      continue;
    }
    if (arg.startsWith('--transport=')) {
      args.transportMode = String(arg.slice('--transport='.length) || '').trim().toLowerCase();
      continue;
    }

    if (arg === '--net-profile') {
      args.netProfile = String(takeValue() || '').trim().toLowerCase();
      continue;
    }
    if (arg.startsWith('--net-profile=')) {
      args.netProfile = String(arg.slice('--net-profile='.length) || '').trim().toLowerCase();
      continue;
    }

    if (arg === '--utp-connect-timeout-ms') {
      args.utpConnectTimeoutMs = parsePositiveInt(takeValue(), 'utp-connect-timeout-ms');
      continue;
    }
    if (arg.startsWith('--utp-connect-timeout-ms=')) {
      args.utpConnectTimeoutMs = parsePositiveInt(arg.slice('--utp-connect-timeout-ms='.length), 'utp-connect-timeout-ms');
      continue;
    }

    if (arg === '--utp-retransmit-ms') {
      args.utpRetransmitTimeoutMs = parsePositiveInt(takeValue(), 'utp-retransmit-ms');
      continue;
    }
    if (arg.startsWith('--utp-retransmit-ms=')) {
      args.utpRetransmitTimeoutMs = parsePositiveInt(arg.slice('--utp-retransmit-ms='.length), 'utp-retransmit-ms');
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (args.port > 65535) {
    throw new Error(`Invalid port: ${args.port}`);
  }

  const validTransportModes = new Set(['utp-preferred', 'auto', 'tcp', 'utp']);
  if (!validTransportModes.has(args.transportMode)) {
    throw new Error(`Invalid --transport mode: ${args.transportMode}`);
  }

  const validNetProfiles = new Set(['auto', 'default', 'cn']);
  if (!validNetProfiles.has(args.netProfile)) {
    throw new Error(`Invalid --net-profile: ${args.netProfile}`);
  }

  return args;
}

function createStatusPrinter() {
  const statusRef = {
    current: null,
    lastLength: 0,
  };

  const timer = setInterval(() => {
    const status = statusRef.current;
    if (!status) return;

    let line = '';
    if (status.phase === 'metadata') {
      line = `Metadata: stage ${status.metadataStage || '-'} peers ${status.peersKnown} tried ${status.metadataPeersTried || 0}`;
    } else if (status.phase === 'downloading' || status.phase === 'verifying') {
      const transport = status.currentTransport || '-';
      line = `Progress ${status.percent.toFixed(2)}% ${formatBytes(status.visibleDone)}/${formatBytes(status.totalLength)} Speed ${formatBytes(status.speedBytes)}/s pieces ${status.completedPieces}/${status.pieceCount} peers ${status.activeDownloadPeers || 0}/${status.effectivePeers || 0}/${status.peersTried} inflightReq ${status.inflightRequests || 0} transport ${transport}`;
    } else if (status.phase === 'completed') {
      line = 'Completed';
    } else if (status.phase === 'stopped') {
      line = 'Stopped';
    } else if (status.phase === 'incomplete') {
      line = 'Incomplete';
    } else if (status.phase === 'error') {
      line = `Error: ${status.error}`;
    }

    if (!line) return;

    process.stdout.write(`\r${line.padEnd(statusRef.lastLength)}`);
    statusRef.lastLength = line.length;
  }, 1000);

  const clearLine = () => {
    if (statusRef.lastLength > 0) {
      process.stdout.write(`\r${' '.repeat(statusRef.lastLength)}\r`);
      statusRef.lastLength = 0;
    }
  };

  return {
    setStatus: (status) => {
      statusRef.current = status;
    },
    log: (line) => {
      clearLine();
      console.log(line);
    },
    stop: () => {
      clearInterval(timer);
      clearLine();
    },
  };
}

async function runCliDownload(args) {
  const printer = createStatusPrinter();

  try {
    const result = await downloadTorrent({
      torrentPath: args.torrentPath,
      magnetURI: args.magnetURI,
      outDir: args.outDir,
      port: args.port,
      timeoutMs: args.timeoutMs,
      blockSize: args.blockSize,
      maxRounds: args.maxRounds,
      maxDhtQueries: args.maxDhtQueries,
      maxDhtPeers: args.maxDhtPeers,
      maxUtpProbes: args.maxUtpProbes,
      maxPeerConcurrency: args.maxPeerConcurrency,
      preferIpv6: args.preferIpv6,
      transportMode: args.transportMode,
      netProfile: args.netProfile,
      allowTransportFallback: args.allowTransportFallback,
      utpConnectTimeoutMs: args.utpConnectTimeoutMs,
      utpRetransmitTimeoutMs: args.utpRetransmitTimeoutMs,
      enableDht: args.enableDht,
      enablePex: args.enablePex,
      enableUtpProbe: args.enableUtpProbe,
      noResume: args.noResume,
      peers: args.peers,
      progressFile: args.progressFile,
      onLog: (line) => printer.log(line),
      onEvent: (evt) => {
        if (evt.type === 'status') {
          printer.setStatus(evt.status);
        }
      },
    });

    return result.code;
  } finally {
    printer.stop();
  }
}

async function main() {
  if (disabledProxyEnv.length > 0) {
    console.log(`[runtime] proxy env disabled: ${disabledProxyEnv.join(', ')}`);
  }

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

  if (!args.torrentPath && !args.magnetURI) {
    console.error('Error: --torrent or --magnet is required');
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (args.torrentPath && args.magnetURI) {
    console.error('Error: --torrent and --magnet cannot be used together');
    process.exitCode = 1;
    return;
  }

  try {
    const code = await runCliDownload(args);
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
  runCliDownload,
  downloadTorrent,
  generatePeerId,
};
