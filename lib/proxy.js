// Stateless CORS relay shared by Cloudflare Workers, Vercel Functions and the
// local Node server. It stores nothing and logs nothing: the request body is
// passed to the target the browser named, and the answer is streamed back.
const PATH_OK = /\/(chat\/completions|responses|models)$/;
const MAX_BODY = 25 * 1024 * 1024;

const fail = (status, code, message) =>
  new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-simreview-proxy': code },
  });

function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  // Cloud deployments only accept DNS names: no IP literals, no internal names.
  return h.startsWith('[') || /^[\d.]+$/.test(h) || !h.includes('.') ||
    /\.(local|localhost|internal|lan|home|arpa)$/.test(h);
}

function checkTarget(raw, request, env, allowPrivate) {
  let url;
  try { url = new URL(raw); } catch { return 'Invalid target URL.'; }
  if (url.username || url.password || url.search || url.hash) return 'Target URL must not carry credentials or a query.';
  if (!PATH_OK.test(url.pathname)) return 'Only /chat/completions, /responses and /models can be relayed.';
  if (!allowPrivate) {
    if (url.protocol !== 'https:') return 'Only https targets can be relayed. Use the local version for http APIs.';
    if (isPrivateHost(url.hostname)) return 'Private or local addresses cannot be relayed from the cloud. Use the local version.';
    if (url.host === new URL(request.url).host) return 'The relay cannot call itself.';
  } else if (!/^https?:$/.test(url.protocol)) return 'Only http(s) targets can be relayed.';
  const allow = (env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.includes(url.hostname.toLowerCase())) return 'This host is not in ALLOWED_HOSTS.';
  return url;
}

export async function handleProxy(request, env = {}, { allowPrivate = false, heartbeatMs = 10000 } = {}) {
  if (request.method !== 'GET' && request.method !== 'POST') return fail(405, 'method', 'Method not allowed.');

  // Other sites cannot send x-target-url without a CORS preflight, which is
  // never granted here. These checks reject them explicitly as well.
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  const host = request.headers.get('host') || new URL(request.url).host;
  if ((site && site !== 'same-origin') || (origin && origin.replace(/^https?:\/\//, '') !== host))
    return fail(403, 'origin', 'Cross-origin use of this relay is not allowed.');

  if (env.ACCESS_CODE && request.headers.get('x-access-code') !== env.ACCESS_CODE)
    return fail(401, 'access_code', 'This deployment requires an access code.');

  const target = checkTarget(request.headers.get('x-target-url') || '', request, env, allowPrivate);
  if (typeof target === 'string') return fail(400, 'target', target);

  const headers = { accept: request.headers.get('accept') || '*/*' };
  const auth = request.headers.get('authorization');
  if (auth) headers.authorization = auth;
  let body;
  if (request.method === 'POST') {
    headers['content-type'] = 'application/json';
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY) return fail(413, 'too_large', 'Request is too large.');
  }

  // redirect: manual, so an API key is never forwarded to another host.
  const upstream = fetch(target, { method: request.method, headers, body, redirect: 'manual', signal: request.signal })
    .then((r) => (r.status >= 300 && r.status < 400 ? fail(502, 'redirect', 'The API answered with a redirect. Check the base URL.') : r))
    .catch((e) => fail(502, 'unreachable', `Cannot reach ${target.host}: ${e.cause?.code || e.message}`));

  const wantsStream = request.method === 'POST' && headers.accept.includes('text/event-stream');
  let timer;
  const first = wantsStream
    ? await Promise.race([upstream, new Promise((r) => { timer = setTimeout(r, heartbeatMs, null); })])
    : await upstream;
  clearTimeout(timer);
  if (first) return relay(first);

  // Slow first token (reasoning models): open the stream now and send SSE
  // comments, so the platform does not time the request out.
  const { readable, writable } = new TransformStream();
  keepAlive(upstream, writable, heartbeatMs).catch(() => {});
  return new Response(readable, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } });
}

function relay(r) {
  const headers = { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' };
  for (const h of ['retry-after', 'x-simreview-proxy']) if (r.headers.get(h)) headers[h] = r.headers.get(h);
  return new Response(r.body, { status: r.status, headers });
}

async function keepAlive(upstream, writable, ms) {
  const enc = new TextEncoder();
  const w = writable.getWriter();
  let done = false;
  upstream.then(() => { done = true; });
  while (!done) {
    await w.write(enc.encode(': waiting\n\n'));
    let t;
    await Promise.race([upstream, new Promise((r) => { t = setTimeout(r, ms); })]);
    clearTimeout(t);
  }
  const r = await upstream;
  if (r.ok && (r.headers.get('content-type') || '').includes('text/event-stream') && r.body) {
    w.releaseLock();
    return r.body.pipeTo(writable);
  }
  // The 200 status is already sent, so errors travel as an SSE event.
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  const payload = r.ok && json ? json
    : { error: { status: r.status, message: json?.error?.message || json?.message || text.slice(0, 500) } };
  await w.write(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
  await w.close();
}
