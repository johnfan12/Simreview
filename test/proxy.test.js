import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleProxy } from '../lib/proxy.js';

const SITE = 'https://sim.example.com/api/proxy';
const req = (target, { method = 'POST', headers = {}, body = '{}' } = {}) =>
  new Request(SITE, { method, headers: { host: 'sim.example.com', 'x-target-url': target, ...headers }, body: method === 'POST' ? body : undefined });
const status = async (r, env, opt) => (await handleProxy(r, env, opt)).status;

async function upstream(handler, fn) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.address().port}/v1`); } finally { s.closeAllConnections(); s.close(); }
}

test('cloud relay refuses unsafe targets', async () => {
  for (const u of ['', 'nope', 'http://api.example.com/v1/models', 'https://127.0.0.1/v1/models', 'https://[::1]/v1/models', 'https://0x7f000001/v1/models',
    'https://localhost/v1/models', 'https://db.internal/v1/models', 'https://api.example.com/v1/files', 'https://a:b@api.example.com/v1/models',
    'https://api.example.com/v1/models?x=1', 'https://sim.example.com/v1/models'])
    assert.equal(await status(req(u)), 400, u);
});

test('cross-origin callers, wrong code and unlisted hosts are refused', async () => {
  const u = 'https://api.example.com/v1/models';
  assert.equal(await status(req(u, { headers: { origin: 'https://evil.example' } })), 403);
  assert.equal(await status(req(u, { headers: { 'sec-fetch-site': 'cross-site' } })), 403);
  assert.equal(await status(req(u), { ACCESS_CODE: 'x' }), 401);
  assert.equal(await status(req(u, { headers: { 'x-access-code': 'x' } }), { ACCESS_CODE: 'x', ALLOWED_HOSTS: 'api.other.com' }), 400);
});

test('forwards only the needed headers and passes status and body through', async () => {
  await upstream((q, s) => {
    let b = '';
    q.on('data', (d) => { b += d; }).on('end', () => {
      s.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'set-cookie': 'a=b' });
      s.end(JSON.stringify({ b, h: q.headers }));
    });
  }, async (base) => {
    const r = await handleProxy(req(`${base}/chat/completions`, { headers: { authorization: 'Bearer k', cookie: 'c=1', 'x-access-code': 'z' }, body: '{"a":1}' }), {}, { allowPrivate: true });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '7');
    assert.equal(r.headers.get('set-cookie'), null);
    const j = await r.json();
    assert.equal(j.b, '{"a":1}');
    assert.equal(j.h.authorization, 'Bearer k');
    assert.equal(j.h.cookie, undefined);
    assert.equal(j.h['x-access-code'], undefined);
    assert.equal(j.h['x-target-url'], undefined);
  });
});

test('relays the Responses endpoint but not stored responses', async () => {
  await upstream((q, s) => { q.resume(); s.end('{}'); }, async (base) => {
    assert.equal(await status(req(`${base}/responses`), {}, { allowPrivate: true }), 200);
    assert.equal(await status(req(`${base}/responses/resp_1`), {}, { allowPrivate: true }), 400);
  });
});

test('does not follow redirects', async () => {
  await upstream((q, s) => { s.writeHead(302, { location: 'https://evil.example/' }); s.end(); }, async (base) => {
    assert.equal(await status(req(`${base}/models`, { method: 'GET' }), {}, { allowPrivate: true }), 502);
  });
});

const slow = (code, type, body) => (q, s) => { q.resume(); setTimeout(() => { s.writeHead(code, { 'content-type': type }); s.end(body); }, 120); };
const viaHeartbeat = async (base) => {
  const r = await handleProxy(req(`${base}/chat/completions`, { headers: { accept: 'text/event-stream' } }), {}, { allowPrivate: true, heartbeatMs: 30 });
  assert.equal(r.status, 200);
  return r.text();
};
test('slow answers get heartbeats, then the stream', async () => {
  await upstream(slow(200, 'text/event-stream', 'data: {"x":1}\n\ndata: [DONE]\n\n'), async (base) => {
    const t = await viaHeartbeat(base);
    assert.match(t, /^: waiting\n\n/);
    assert.ok(t.endsWith('data: {"x":1}\n\ndata: [DONE]\n\n'));
  });
});
test('late errors and late JSON answers arrive as events', async () => {
  await upstream(slow(401, 'application/json', '{"error":{"message":"bad key"}}'), async (base) =>
    assert.match(await viaHeartbeat(base), /data: \{"error":\{"status":401,"message":"bad key"\}\}/));
  await upstream(slow(200, 'application/json', '{"choices":[\n]}'), async (base) =>
    assert.match(await viaHeartbeat(base), /data: \{"choices":\[\]\}\n\n$/));
});
