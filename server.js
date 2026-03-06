#!/usr/bin/env node
/**
 * Simple Static Server with Directory Listing (no dependencies)
 *
 * Usage:
 *   node server.js --dir <path> --port <number> --host <host>
 * Defaults: dir=CWD, host=127.0.0.1, port=0 (auto)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

function printUsage() {
  console.log(`Simple Static Server\n\nUsage:\n  node server.js [--dir <path>] [--port <number>] [--host <host>]\n\nOptions:\n  --dir   Directory to serve (default: current working directory)\n  --port  Port to listen on (default: 0 → auto-assign)\n  --host  Host to bind (default: 127.0.0.1)\n`);
}

// Parse CLI args
const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dir') opts.dir = args[++i];
  else if (a.startsWith('--dir=')) opts.dir = a.split('=')[1];
  else if (a === '--port') opts.port = parseInt(args[++i], 10);
  else if (a.startsWith('--port=')) opts.port = parseInt(a.split('=')[1], 10);
  else if (a === '--host') opts.host = args[++i];
  else if (a.startsWith('--host=')) opts.host = a.split('=')[1];
  else if (a === '-h' || a === '--help') {
    printUsage();
    process.exit(0);
  }
}

const baseDir = path.resolve(opts.dir || process.cwd());
const host = opts.host || '127.0.0.1';
const port = Number.isInteger(opts.port) ? opts.port : 0;

function mimeType(file) {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case '.html': case '.htm': return 'text/html; charset=utf-8';
    case '.js': return 'application/javascript; charset=utf-8';
    case '.mjs': return 'application/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.txt': case '.md': return 'text/plain; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.ico': return 'image/x-icon';
    case '.pdf': return 'application/pdf';
    case '.wasm': return 'application/wasm';
    default: return 'application/octet-stream';
  }
}

function escHtml(s) {
  return s.replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function fmtBytes(bytes) {
  const units = ['B','KB','MB','GB','TB'];
  let i = 0; let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  const fixed = n < 10 && i > 0 ? n.toFixed(1) : Math.round(n).toString();
  return `${fixed} ${units[i]}`;
}

function send404(res, msg = 'Not found') { res.writeHead(404, {'Content-Type':'text/plain; charset=utf-8'}); res.end(msg); }
function send400(res, msg = 'Bad request') { res.writeHead(400, {'Content-Type':'text/plain; charset=utf-8'}); res.end(msg); }
function send403(res, msg = 'Forbidden') { res.writeHead(403, {'Content-Type':'text/plain; charset=utf-8'}); res.end(msg); }

function listDirHtml(relPath, absPath, entries) {
  const isRoot = relPath === '/';
  const parent = path.posix.dirname(relPath);
  const rows = entries.map(e => {
    const name = e.name + (e.isDirectory() ? '/' : '');
    const link = path.posix.join(relPath, name).replace(/\\/g, '/');
    const stats = e.stats;
    const size = e.isDirectory() ? '-' : fmtBytes(stats.size);
    const mtime = new Date(stats.mtimeMs).toISOString().replace('T',' ').replace(/\..+/, '');
    return `<tr><td class="name"><a href="${encodeURI(link)}">${escHtml(name)}</a></td><td class="size">${size}</td><td class="mtime">${mtime}</td></tr>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Index of ${escHtml(relPath)}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; margin: 24px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  table { border-collapse: collapse; width: 100%; max-width: 1000px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eee; }
  th { background: #fafafa; position: sticky; top: 0; }
  .name a { text-decoration: none; color: #0366d6; }
  .name a:hover { text-decoration: underline; }
  .foot { color: #888; font-size: 12px; margin-top: 8px; }
</style>
<h1>Index of ${escHtml(relPath)}</h1>
${!isRoot ? `<div><a href="${encodeURI(parent)}${parent === '/' ? '' : '/'}">⬅️ Parent directory</a></div>` : ''}
<table>
  <thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead>
  <tbody>
    ${rows}
  </tbody>
</table>
<div class="foot">Serving <code>${escHtml(absPath)}</code></div>
`;
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = url.parse(req.url, true);
    let decodedPath;
    try { decodedPath = decodeURIComponent(parsed.pathname || '/'); }
    catch { return send400(res, 'Invalid URL encoding'); }

    // Normalize to POSIX-like for URLs; prevent path traversal
    const norm = path.posix.normalize(decodedPath);
    if (norm.includes('..')) return send403(res);

    const relPath = norm.startsWith('/') ? norm : '/' + norm;
    const fsPath = path.join(baseDir, relPath);

    // Ensure request stays within baseDir
    const resolved = path.resolve(fsPath);
    if (!resolved.startsWith(baseDir)) return send403(res);

    fs.stat(resolved, async (err, st) => {
      if (err) {
        if (err.code === 'ENOENT') return send404(res);
        res.writeHead(500, {'Content-Type':'text/plain; charset=utf-8'});
        return res.end('Error: ' + err.message);
      }

      if (st.isDirectory()) {
        fs.readdir(resolved, { withFileTypes: true }, async (err, dirents) => {
          if (err) { res.writeHead(500, {'Content-Type':'text/plain; charset=utf-8'}); return res.end('Error: ' + err.message); }
          // add stats for each entry
          const entries = await Promise.all(dirents.map(async d => {
            const p = path.join(resolved, d.name);
            let s;
            try { s = await fs.promises.stat(p); } catch (e) { s = { size: 0, mtimeMs: 0 }; }
            return Object.assign(d, { stats: s });
          }));
          // sort: dirs first, then files; alphabetically
          entries.sort((a,b) => {
            const ad = a.isDirectory(), bd = b.isDirectory();
            if (ad !== bd) return ad ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          const html = listDirHtml(relPath, resolved, entries);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        });
      } else if (st.isFile()) {
        // Serve file with basic range support
        const total = st.size;
        const range = req.headers.range;
        const type = mimeType(resolved);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Last-Modified', st.mtime.toUTCString());
        if (!range) {
          res.writeHead(200, { 'Content-Type': type, 'Content-Length': total });
          fs.createReadStream(resolved).pipe(res);
        } else {
          // Parse range: bytes=start-end
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (!m) return send416(res, total);
          let start = m[1] ? parseInt(m[1], 10) : 0;
          let end = m[2] ? parseInt(m[2], 10) : total - 1;
          if (isNaN(start) || isNaN(end) || start > end || start >= total) return send416(res, total);
          end = Math.min(end, total - 1);
          res.writeHead(206, {
            'Content-Type': type,
            'Content-Length': (end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${total}`,
          });
          fs.createReadStream(resolved, { start, end }).pipe(res);
        }
      } else {
        send404(res);
      }
    });
  } catch (e) {
    res.writeHead(500, {'Content-Type':'text/plain; charset=utf-8'});
    res.end('Internal error: ' + e.message);
  }
});

function send416(res, total) {
  res.writeHead(416, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Range': `bytes */${total}` });
  res.end('Requested Range Not Satisfiable');
}

server.listen(port, host, () => {
  const addr = server.address();
  console.log(`Serving ${baseDir} at http://${host}:${addr.port}/`);
});

process.on('SIGINT', () => {
  console.log('\nShutting down...');
  server.close(() => process.exit(0));
});
