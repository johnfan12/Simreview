// Review agent on the OpenAI Responses API with the hosted web_search tool. The
// model decides what to look up; this file enforces the call limit per agent,
// records every step and returns one final text.
import { ApiError, call, sseParser, parseExtra, retrying } from './llm.js';

export const MAX_CALLS = 5; // searches, opened pages and in-page lookups together

export const newTrace = () => ({ steps: [], sources: [], limited: false });

/** Reasoning field of the Responses API; "default" sends nothing. */
export const reasoningParams = (cfg) => (!cfg.thinking || cfg.thinking === 'default' ? {}
  : { reasoning: { effort: cfg.thinking === 'off' ? 'none' : cfg.thinking } });

export function agentBody(cfg, { instructions, text, images = [] }, { search = true, limit = MAX_CALLS, drop = [] } = {}) {
  const body = {
    ...parseExtra(cfg.extraBody),
    model: cfg.model,
    instructions,
    input: [{ role: 'user', content: [{ type: 'input_text', text }, ...images.map((url) => ({ type: 'input_image', image_url: url }))] }],
    ...reasoningParams(cfg),
    stream: true,
    store: false, // the API keeps responses for 30 days unless told otherwise
  };
  for (const k of ['tools', 'tool_choice', 'max_tool_calls', 'include', 'background', 'previous_response_id', 'conversation']) delete body[k];
  if (cfg.temperature !== '' && cfg.temperature != null) body.temperature = Number(cfg.temperature);
  if (Number(cfg.maxTokens)) body.max_output_tokens = Number(cfg.maxTokens);
  if (search) Object.assign(body, { tools: [{ type: 'web_search' }], max_tool_calls: limit, include: ['web_search_call.action.sources'] });
  for (const k of drop) delete body[k];
  return body;
}

const isUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);

/** Folds stream events into trace and text. Exported for tests. */
export function reducer(trace, { limit = MAX_CALLS, onOverrun, onUpdate } = {}) {
  const messages = new Map(); // item id -> text, in order of appearance
  const state = { text: '', finish: '', usage: null, thought: false, thinking: false, capped: false };
  const addSource = (url) => { if (isUrl(url) && trace.sources.length < 100 && !trace.sources.includes(url)) trace.sources.push(url); };
  const stepFor = (id) => {
    let s = trace.steps.find((x) => x.id === id);
    if (!s) {
      // A server that confirmed max_tool_calls enforces the limit itself.
      if (trace.steps.length >= limit) { if (!state.capped) onOverrun?.(); return null; }
      trace.steps.push(s = { id, kind: 'search', detail: [] });
    }
    return s;
  };
  const item = (it, key) => {
    if (!it) return;
    if (it.type === 'web_search_call') {
      const s = stepFor(it.id || key);
      const a = it.action;
      if (!s || !a) return;
      s.kind = a.type === 'open_page' ? 'open' : a.type === 'find_in_page' || a.type === 'find' ? 'find' : 'search';
      const d = s.kind === 'open' ? [a.url] : s.kind === 'find' ? [a.pattern, a.url] : a.queries?.length ? a.queries : [a.query];
      s.detail = d.filter((x) => typeof x === 'string' && x);
      if (s.kind !== 'search') addSource(a.url);
      for (const x of a.sources || []) addSource(x.url);
    } else if (it.type === 'message') {
      const text = (it.content || []).map((c) => c.text || '').join('');
      const k = it.id || key;
      if (text || !messages.has(k)) messages.set(k, text);
      for (const c of it.content || []) for (const n of c.annotations || []) if (n.type === 'url_citation') addSource(n.url);
    } else if (it.type === 'reasoning') state.thought = state.thinking = true;
  };
  // Only the last message counts: earlier ones are progress notes between searches.
  const last = () => [...messages.values()].filter((x) => x.trim()).at(-1) || '';
  const finish = (r) => {
    (r.output || []).forEach((it, i) => item(it, `o${i}`));
    if (r.usage) {
      const u = r.usage;
      state.usage = { input: u.input_tokens, output: u.output_tokens, thinking: u.output_tokens_details?.reasoning_tokens };
      if (state.usage.thinking) state.thought = true;
    }
    if (r.incomplete_details?.reason === 'max_output_tokens') state.finish = 'length';
  };
  const failed = (e) => new ApiError(e?.message || e?.code || 'The response failed.', { status: Number(e?.status) || 0 });

  state.take = (ev) => {
    const key = `o${ev.output_index}`;
    switch (ev.type) {
      case 'response.created': case 'response.in_progress':
        if (ev.response?.max_tool_calls != null && ev.response.max_tool_calls <= limit) state.capped = true;
        break;
      case 'response.output_item.added': case 'response.output_item.done':
        state.thinking = false;
        item(ev.item, key);
        break;
      case 'response.web_search_call.in_progress': case 'response.web_search_call.searching':
        state.thinking = false;
        stepFor(ev.item_id || key);
        break;
      case 'response.output_text.delta': {
        const k = ev.item_id || key;
        messages.set(k, (messages.get(k) || '') + ev.delta);
        state.thinking = false;
        break;
      }
      case 'response.completed': case 'response.incomplete': finish(ev.response || {}); break;
      case 'response.failed': throw failed(ev.response?.error);
      case 'error': throw failed(ev.error || ev);
      default:
        if (ev.error) throw failed(ev.error);
        if (ev.object === 'response') { if (ev.status === 'failed') throw failed(ev.error); finish(ev); } // not streamed
    }
    state.text = last();
    onUpdate?.(state);
  };
  return state;
}

const unsupported = new Map(); // base URL -> optional fields the API rejected

async function request(cfg, prompt, trace, { signal, onUpdate, search }) {
  const drop = unsupported.get(cfg.baseUrl) || [];
  const stop = new AbortController();
  let overrun = false;
  const state = reducer(trace, { onUpdate, onOverrun: () => { overrun = true; stop.abort(); } });
  const both = AbortSignal.any([signal, stop.signal].filter(Boolean));
  let r;
  for (;;) {
    try { r = await call(cfg, '/responses', { body: agentBody(cfg, prompt, { search, drop }), signal: both }); break; } catch (e) {
      const bad = ['include', 'max_tool_calls'].find((k) => !drop.includes(k) && e.status >= 400 && e.status < 500 && new RegExp(`\\b${k}\\b`).test(e.message));
      if (bad) { drop.push(bad); unsupported.set(cfg.baseUrl, drop); continue; }
      if (e.status === 404 || e.status === 405) throw new ApiError(`${e.message} (this API has no Responses endpoint: use an API that supports /v1/responses, or switch off web agents in settings)`, e);
      throw e;
    }
  }
  try {
    if ((r.headers.get('content-type') || '').includes('application/json')) state.take({ object: 'response', ...(await r.json()) });
    else {
      const parse = sseParser(), dec = new TextDecoder(), reader = r.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          for (const ev of parse(done ? dec.decode() : dec.decode(value, { stream: true }), done)) { state.take(ev); if (overrun) break; }
          if (done || overrun) break;
        }
      } finally { reader.cancel().catch(() => {}); }
    }
  } catch (e) { if (!overrun) throw e; }
  return { ...state, overrun };
}

/** Runs the agent. trace is filled while it works, so it survives errors. */
export async function runAgent(cfg, prompt, trace, { signal, onUpdate } = {}) {
  // A retry would start a new search budget, so only retry while nothing was searched.
  let out = await retrying(() => request(cfg, prompt, trace, { signal, onUpdate, search: true }), signal, () => trace.steps.length === 0);
  if (out.overrun) {
    trace.limited = true;
    const queries = trace.steps.filter((s) => s.kind === 'search').flatMap((s) => s.detail);
    const note = `\n\nThe limit of ${MAX_CALLS} web calls is used up and search is now off. Queries already made: ${queries.join('; ') || 'unknown'}. Their results are no longer visible to you, so do not describe or cite them. Write the final answer now from the material above, and name the points about outside work that still need checking by hand.`;
    out = await retrying(() => request(cfg, { ...prompt, text: prompt.text + note }, trace, { signal, onUpdate, search: false }), signal);
  }
  if (!out.text.trim()) throw new ApiError(out.finish === 'length' ? 'The output limit was used up before any answer. Raise max tokens.' : 'The agent returned no answer.');
  return out;
}

const canonical = (u) => {
  try {
    const x = new URL(u);
    const path = x.pathname.replace(/\/+$/, '');
    if (/(^|\.)arxiv\.org$/.test(x.hostname)) return `arxiv.org/${path.replace(/^\/(abs|pdf|html)\//, '').replace(/(\.pdf|v\d+)+$/, '')}`;
    for (const k of [...x.searchParams.keys()]) if (k.startsWith('utm_')) x.searchParams.delete(k);
    return `${x.hostname.replace(/^www\./, '')}${path}${x.search}`;
  } catch { return u; }
};
/** Links in the review that never showed up in the search results. */
export function uncitedLinks(texts, sources) {
  if (!sources.length) return [];
  const known = new Set(sources.map(canonical));
  const links = texts.flatMap((s) => (typeof s === 'string' ? [...s.matchAll(/https?:\/\/[^\s)\]>"']+/g)].map((m) => m[0].replace(/[.,;:]+$/, '')) : []));
  return [...new Set(links)].filter((u) => !known.has(canonical(u)));
}
