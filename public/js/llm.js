// Client for OpenAI-compatible APIs (base URL ending in /v1).
const RELAY = '/api/proxy';

export function normalizeBase(raw) {
  let s = (raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(s) ? 'http://' : 'https://') + s;
  s = s.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models)$/, '');
  let u;
  try { u = new URL(s); } catch { return ''; }
  return u.pathname === '/' ? `${u.origin}/v1` : s;
}

export class ApiError extends Error {
  constructor(message, { status = 0, proxy = '', retryAfter = 0 } = {}) { super(message); Object.assign(this, { status, proxy, retryAfter }); }
}

const routes = new Map(); // base URL -> 'direct' | 'proxy', decided once per page load
export const routeOf = (cfg) => (cfg.mode === 'auto' ? routes.get(normalizeBase(cfg.baseUrl)) : cfg.mode);

async function pickRoute(cfg, base, signal) {
  if (cfg.mode !== 'auto') return cfg.mode;
  if (routes.has(base)) return routes.get(base);
  let route = 'direct';
  try {
    // A readable answer of any status means the API allows browser calls.
    await fetch(`${base}/models`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal, credentials: 'omit' });
  } catch (e) {
    if (signal?.aborted) throw e;
    route = 'proxy';
  }
  routes.set(base, route);
  return route;
}

export async function call(cfg, path, { body, signal } = {}) {
  const base = normalizeBase(cfg.baseUrl);
  if (!base) throw new ApiError('API base URL is not set.');
  const route = await pickRoute(cfg, base, signal);
  const headers = { accept: body ? 'text/event-stream, application/json' : 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  if (body) headers['content-type'] = 'application/json';
  if (route === 'proxy') {
    headers['x-target-url'] = base + path;
    if (cfg.accessCode) headers['x-access-code'] = cfg.accessCode;
  }
  let r;
  try {
    r = await fetch(route === 'proxy' ? RELAY : base + path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal, credentials: route === 'proxy' ? 'same-origin' : 'omit',
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    routes.delete(base);
    throw new ApiError(`Network error (${route}): ${e.message}`);
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    let j;
    try { j = JSON.parse(text); } catch { /* plain-text error */ }
    const msg = j?.error?.message || (typeof j?.error === 'string' && j.error) || j?.message || text.slice(0, 300) || r.statusText;
    throw new ApiError(`${r.status}: ${msg}`, {
      status: r.status, proxy: r.headers.get('x-simreview-proxy') || '', retryAfter: Number(r.headers.get('retry-after')) || 0,
    });
  }
  return r;
}

export async function listModels(cfg, signal) {
  const j = await (await call(cfg, '/models', { signal })).json();
  return (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
}

/** Incremental server-sent-events parser; returns the JSON payloads of each chunk. */
export function sseParser() {
  let buf = '';
  return (chunk, end = false) => {
    buf += chunk;
    const lines = buf.split(/\r\n|\n|\r(?!$)/);
    buf = end ? '' : lines.pop();
    const out = [];
    for (const l of lines) {
      if (!l.startsWith('data:')) continue;
      const d = l.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try { out.push(JSON.parse(d)); } catch { /* ignore non-JSON events */ }
    }
    return out;
  };
}

/** Providers switch thinking on in different ways; the style is guessed from the host. */
export function thinkingStyle(cfg) {
  if (cfg.thinkingStyle && cfg.thinkingStyle !== 'auto') return cfg.thinkingStyle;
  let h = '';
  try { h = new URL(normalizeBase(cfg.baseUrl)).hostname; } catch { /* not set yet */ }
  const on = (...d) => d.some((x) => h === x || h.endsWith(`.${x}`));
  if (on('anthropic.com')) return 'claude';
  if (on('openrouter.ai')) return 'reasoning';
  if (on('deepseek.com', 'bigmodel.cn', 'z.ai')) return 'thinking';
  if (on('aliyuncs.com', 'siliconflow.cn', 'siliconflow.com')) return 'enable_thinking';
  return 'effort';
}
const BUDGET = { low: 4096, medium: 12288, high: 24576, max: 32768 };

/** Request fields for the chosen thinking level. "default" sends nothing. */
export function thinkingParams(cfg) {
  const level = cfg.thinking;
  if (!level || level === 'default') return {};
  const off = level === 'off';
  switch (thinkingStyle(cfg)) {
    case 'claude': return { thinking: off ? { type: 'disabled' } : { type: 'enabled', budget_tokens: BUDGET[level] } };
    case 'reasoning': return { reasoning: { effort: off ? 'none' : level } };
    case 'thinking': return off ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: level };
    case 'enable_thinking': return off ? { enable_thinking: false } : { enable_thinking: true, thinking_budget: BUDGET[level] };
    default: return { reasoning_effort: off ? 'none' : level };
  }
}

/** Parses the user's extra JSON fields; throws on anything but an object. */
export function parseExtra(src) {
  if (!src?.trim()) return {};
  const o = JSON.parse(src);
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not a JSON object');
  delete o.messages;
  delete o.stream;
  return o;
}

export function requestBody(cfg, messages) {
  const body = { model: cfg.model, messages, stream: true, stream_options: { include_usage: true }, ...thinkingParams(cfg) };
  if (cfg.temperature !== '' && cfg.temperature != null) body.temperature = Number(cfg.temperature);
  // OpenAI's reasoning models only accept the newer name.
  const key = /^https:\/\/api\.openai\.com\//.test(normalizeBase(cfg.baseUrl)) ? 'max_completion_tokens' : 'max_tokens';
  let max = Number(cfg.maxTokens) || 0;
  // Claude's thinking budget has to stay below the output limit.
  const budget = body.thinking?.budget_tokens;
  if (budget && max <= budget) max = budget + (max || 16000);
  if (max) body[key] = max;
  return { ...body, ...parseExtra(cfg.extraBody) };
}

const noUsage = new Set(); // APIs that reject stream_options

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join('') : '');

async function once(cfg, messages, { signal, onText }) {
  const base = normalizeBase(cfg.baseUrl);
  const body = requestBody(cfg, messages);
  if (noUsage.has(base)) delete body.stream_options;
  let r;
  try { r = await call(cfg, '/chat/completions', { body, signal }); } catch (e) {
    if (!body.stream_options || !/stream_options|include_usage/i.test(e.message)) throw e;
    noUsage.add(base);
    delete body.stream_options;
    r = await call(cfg, '/chat/completions', { body, signal });
  }
  let text = '', finish = '', thinking = false, thought = false, usage = null;
  const take = (j) => {
    if (j.error) throw new ApiError(j.error.message || JSON.stringify(j.error), { status: Number(j.error.status || j.error.code) || 0 });
    if (j.usage) {
      usage = { input: j.usage.prompt_tokens, output: j.usage.completion_tokens, thinking: j.usage.completion_tokens_details?.reasoning_tokens };
      if (usage.thinking) thought = true;
    }
    const c = j.choices?.[0];
    if (!c) return;
    const d = c.delta || c.message || {};
    const piece = textOf(d.content);
    const thinks = Boolean(d.reasoning_content || d.reasoning);
    if (thinks) thought = true;
    if (piece) { text += piece; thinking = false; } else if (thinks) thinking = true;
    if (c.finish_reason) finish = c.finish_reason;
    onText?.(text, thinking);
  };
  if ((r.headers.get('content-type') || '').includes('application/json')) take(await r.json());
  else {
    const parse = sseParser(), dec = new TextDecoder(), reader = r.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        for (const j of parse(done ? dec.decode() : dec.decode(value, { stream: true }), done)) take(j);
        if (done) break;
      }
    } finally { reader.cancel().catch(() => {}); }
  }
  if (!text.trim()) throw new ApiError(finish === 'length' ? 'The output limit was used up before any answer. Raise max tokens.' : 'The model returned an empty answer.');
  if (/<think(?:ing)?>/i.test(text)) thought = true;
  return { text, finish, usage, thought };
}

const pause = (ms, signal) => new Promise((ok, no) => {
  const stop = () => { clearTimeout(id); no(signal.reason); };
  const id = setTimeout(() => { signal?.removeEventListener('abort', stop); ok(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

/** Retries twice on rate limits and server errors, as long as allowed() agrees. */
export async function retrying(fn, signal, allowed = () => true) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const retry = e instanceof ApiError && !e.proxy && (e.status === 429 || e.status >= 500);
      if (!retry || i >= 2 || signal?.aborted || !allowed()) throw e;
      await pause(Math.min(e.retryAfter * 1000 || 3000 * 3 ** i, 60000), signal);
    }
  }
}

/** Streams a chat completion. */
export const chat = (cfg, messages, opts = {}) => retrying(() => once(cfg, messages, opts), opts.signal);
