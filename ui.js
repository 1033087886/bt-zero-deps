#!/usr/bin/env node
'use strict';

const { disableProxyEnv } = require('./bt/no_proxy');
const disabledProxyEnv = disableProxyEnv();

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const { TaskManager } = require('./bt/task_manager');

function printUsage() {
  console.log(`BT Web UI Server (zero deps)\n\nUsage:\n  node ui.js [--host <host>] [--port <num>] [--downloads <dir>] [--ui-dir <dir>]\n\nOptions:\n  --host <host>          Listen host (default: 127.0.0.1)\n  --port <num>           Listen port (default: 3030)\n  --downloads <dir>      Default output directory for tasks (default: /mnt/bt_share_192_168_1_140_1/BT)\n  --ui-dir <dir>         Static UI directory (default: ./ui)\n  --net-profile <name>   auto|default|cn (default: cn)\n  --prefer-ipv6          Prefer IPv6 peers by default for new tasks\n`);
}

function parseArgs(argv) {
  const args = {
    host: '127.0.0.1',
    port: 3030,
    downloadsDir: '/mnt/bt_share_192_168_1_140_1/BT',
    uiDir: path.resolve(process.cwd(), 'ui'),
    netProfile: 'cn',
    preferIpv6: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    const takeValue = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };

    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }

    if (arg === '--host') {
      args.host = takeValue();
      continue;
    }
    if (arg.startsWith('--host=')) {
      args.host = arg.slice('--host='.length);
      continue;
    }

    if (arg === '--port') {
      args.port = Number(takeValue());
      continue;
    }
    if (arg.startsWith('--port=')) {
      args.port = Number(arg.slice('--port='.length));
      continue;
    }

    if (arg === '--downloads') {
      args.downloadsDir = path.resolve(takeValue());
      continue;
    }
    if (arg.startsWith('--downloads=')) {
      args.downloadsDir = path.resolve(arg.slice('--downloads='.length));
      continue;
    }

    if (arg === '--ui-dir') {
      args.uiDir = path.resolve(takeValue());
      continue;
    }
    if (arg.startsWith('--ui-dir=')) {
      args.uiDir = path.resolve(arg.slice('--ui-dir='.length));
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

    if (arg === '--prefer-ipv6') {
      args.preferIpv6 = true;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!Number.isInteger(args.port) || args.port <= 0 || args.port > 65535) {
    throw new Error(`Invalid --port: ${args.port}`);
  }

  const validNetProfiles = new Set(['auto', 'default', 'cn']);
  if (!validNetProfiles.has(args.netProfile)) {
    throw new Error(`Invalid --net-profile: ${args.netProfile}`);
  }

  return args;
}

function json(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function parseJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`JSON body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        resolve(parsed);
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });

    req.on('error', reject);
  });
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html': return 'text/html; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.js': return 'application/javascript; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.ico': return 'image/x-icon';
    default: return 'application/octet-stream';
  }
}

function safeJoin(baseDir, requestPath) {
  const normalized = path.posix.normalize(requestPath);
  if (normalized.includes('..')) return null;

  const rel = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const candidate = path.resolve(baseDir, rel || 'index.html');
  const resolvedBase = path.resolve(baseDir);

  if (candidate === resolvedBase || candidate.startsWith(`${resolvedBase}${path.sep}`)) {
    return candidate;
  }
  return null;
}

async function serveStatic(uiDir, reqPath, res) {
  const directFile = safeJoin(uiDir, reqPath === '/' ? '/index.html' : reqPath);
  if (!directFile) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  let stat;
  try {
    stat = await fs.promises.stat(directFile);
  } catch (err) {
    if (err.code === 'ENOENT') {
      sendText(res, 404, 'Not found');
      return;
    }
    sendText(res, 500, err.message);
    return;
  }

  if (!stat.isFile()) {
    sendText(res, 404, 'Not found');
    return;
  }

  const stream = fs.createReadStream(directFile);
  res.writeHead(200, {
    'Content-Type': mimeType(directFile),
    'Content-Length': stat.size,
    'Cache-Control': 'no-store, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  stream.pipe(res);
}

function parseTaskId(pathname) {
  const m = /^\/api\/tasks\/([^/]+)(?:\/(start|stop|resume))?$/.exec(pathname);
  if (!m) return null;
  return {
    id: m[1],
    action: m[2] || '',
  };
}

async function handleApi(req, res, taskManager, pathname) {
  if (pathname === '/api/health') {
    json(res, 200, {
      ok: true,
      now: new Date().toISOString(),
    });
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    json(res, 200, {
      tasks: taskManager.listTasks(),
    });
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'POST') {
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      json(res, 400, { error: err.message });
      return;
    }

    try {
      const outDir = typeof body.outDir === 'string' ? body.outDir : '';
      const taskOptions = {
        preferIpv6: body && body.preferIpv6 === true,
      };
      let task;

      if (typeof body.magnet === 'string' && body.magnet.trim()) {
        task = taskManager.createFromMagnet(body.magnet.trim(), outDir, taskOptions);
      } else if (typeof body.torrentBase64 === 'string' && body.torrentBase64.trim()) {
        const torrentBuffer = Buffer.from(body.torrentBase64, 'base64');
        if (!Buffer.isBuffer(torrentBuffer) || torrentBuffer.length === 0) {
          throw new Error('torrentBase64 is empty or invalid');
        }

        const torrentName = typeof body.torrentName === 'string' ? body.torrentName : '';
        task = taskManager.createFromTorrentBuffer(torrentBuffer, torrentName, outDir, taskOptions);
      } else {
        throw new Error('Request must include magnet or torrentBase64');
      }

      const autoStart = body.autoStart !== false;
      if (autoStart) {
        await taskManager.startTask(task.id);
      }

      json(res, 201, {
        task: task.toDetail(),
      });
    } catch (err) {
      json(res, 400, { error: err.message });
    }
    return;
  }

  const taskRef = parseTaskId(pathname);
  if (taskRef && req.method === 'GET' && !taskRef.action) {
    const task = taskManager.getTask(taskRef.id);
    if (!task) {
      json(res, 404, { error: 'Task not found' });
      return;
    }

    json(res, 200, { task: task.toDetail() });
    return;
  }

  if (taskRef && req.method === 'DELETE' && !taskRef.action) {
    let body = {};
    try {
      body = await parseJsonBody(req);
    } catch (err) {
      json(res, 400, { error: err.message });
      return;
    }

    try {
      const result = await taskManager.deleteTask(taskRef.id, {
        deleteFiles: body && body.deleteFiles === true,
      });

      json(res, 200, {
        ok: true,
        deleted: result,
      });
      return;
    } catch (err) {
      if (err && typeof err.statusCode === 'number') {
        json(res, err.statusCode, {
          error: err.message,
          code: err.code || '',
        });
        return;
      }

      json(res, 500, { error: err.message });
      return;
    }
  }

  if (taskRef && req.method === 'POST' && taskRef.action) {
    const task = taskManager.getTask(taskRef.id);
    if (!task) {
      json(res, 404, { error: 'Task not found' });
      return;
    }

    try {
      let ok = false;
      if (taskRef.action === 'start') ok = await taskManager.startTask(taskRef.id);
      if (taskRef.action === 'stop') ok = taskManager.stopTask(taskRef.id);
      if (taskRef.action === 'resume') ok = await taskManager.resumeTask(taskRef.id);

      json(res, 200, {
        ok,
        task: task.toDetail(),
      });
      return;
    } catch (err) {
      json(res, 500, { error: err.message });
      return;
    }
  }

  json(res, 404, { error: 'API route not found' });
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

  if (args.help) {
    printUsage();
    process.exitCode = 0;
    return;
  }

  await fs.promises.mkdir(args.downloadsDir, { recursive: true });

  const taskManager = new TaskManager({
    baseOutDir: args.downloadsDir,
    netProfile: args.netProfile,
    preferIpv6: args.preferIpv6 === true,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = url.parse(req.url || '/');
      const pathname = parsed.pathname || '/';

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, taskManager, pathname);
        return;
      }

      await serveStatic(args.uiDir, pathname, res);
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  });

  server.on('error', (err) => {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      console.error(`Unable to listen on ${args.host}:${args.port}: ${err.code}. Environment may block local bind/listen.`);
    } else {
      console.error(`Server error: ${err.message}`);
    }
    process.exitCode = 1;
  });

  server.listen(args.port, args.host, () => {
    console.log(`BT Web UI available at http://${args.host}:${args.port}/`);
    console.log(`Default output dir: ${args.downloadsDir}`);
    console.log(`Network profile: ${args.netProfile}`);
    console.log(`Prefer IPv6: ${args.preferIpv6 ? 'on' : 'off'}`);
  });

  process.on('SIGINT', () => {
    console.log('\nShutting down...');
    server.close(() => process.exit(0));
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
};
