// Zero-dependency local server: static files + the same relay as the cloud builds.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleProxy } from '../lib/proxy.js';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../public');
const PORT = Number(process.env.PORT) || 5178;
const HOST = process.env.HOST || '127.0.0.1';
const LOOPBACK = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
};

// Node ignores HTTPS_PROXY unless asked. Local models must never go through it.
if (['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((k) => process.env[k])) {
  const skip = [process.env.NO_PROXY || process.env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
  process.env.NO_PROXY = process.env.no_proxy = skip;
  if (http.setGlobalProxyFromEnv) http.setGlobalProxyFromEnv();
  else console.warn('此 Node 版本不会使用 HTTPS_PROXY，如需代理请升级 / This Node version ignores HTTPS_PROXY; upgrade to use it.');
}

async function serveStatic(url, res) {
  let file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return void res.writeHead(403).end();
  if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return void res.writeHead(404).end('Not found');
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'content-length': info.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
  });
  await pipeline(createReadStream(file), res);
}

async function serveProxy(url, req, res) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const post = req.method === 'POST';
  const request = new Request(url, {
    method: req.method, headers: req.headers, signal: abort.signal,
    ...(post && { body: Readable.toWeb(req), duplex: 'half' }),
  });
  const r = await handleProxy(request, process.env, { allowPrivate: true });
  res.writeHead(r.status, Object.fromEntries(r.headers));
  if (r.body) await pipeline(Readable.fromWeb(r.body), res);
  else res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '';
    // Bound to loopback, only loopback names are valid (blocks DNS rebinding).
    if (LOOPBACK && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return void res.writeHead(403).end('Bad host');
    const url = new URL(req.url, `http://${host}`);
    await (url.pathname === '/api/proxy' ? serveProxy(url, req, res) : serveStatic(url, res));
  } catch (e) {
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
    if (e.name !== 'AbortError' && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(e.message);
  }
});

server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`端口 ${PORT} 已被占用 / Port ${PORT} is in use.\n换端口 / use another: PORT=5200 npm start\n` +
    '注意：浏览器数据按端口隔离，换端口后看不到旧数据。/ Browser data is kept per port.');
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  const url = `http://${LOOPBACK ? 'localhost' : HOST}:${PORT}`;
  console.log(`\n  SimReview  ${url}\n  Ctrl+C 停止 / to stop\n`);
  if (!process.argv.includes('--open')) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
});
