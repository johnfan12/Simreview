// Runs reviews in this tab. Every finished review is saved at once, so a closed
// tab only loses what was still being written.
import { getSettings, getSub, getFiles, putSub } from './store.js';
import { chat } from './llm.js';
import { runAgent, newTrace, MAX_CALLS } from './agent.js';
import { pdfImages } from './extract.js';
import { SYSTEM, assignReviewers, buildContext, reviewPrompt, metaPrompt, parseReview, parseMeta } from './prompts.js';
import { randomId } from './util.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
const jobs = new Map();
export const isActive = (id) => jobs.has(id);
export const anyActive = () => jobs.size > 0;
export const liveText = (id, rid) => jobs.get(id)?.live.get(rid);

export const newReviews = (cfg) => assignReviewers(cfg.reviewers, cfg.mix).map((r) => ({ rid: randomId(4), ...r, status: 'pending' }));

export function stop(id) { jobs.get(id)?.abort.abort(); }

/** Runs every review that is not done yet, then the meta-review. */
export async function run(id, { reset = false } = {}) {
  if (jobs.has(id)) return;
  const job = { abort: new AbortController(), live: new Map() };
  jobs.set(id, job);
  const { signal } = job.abort;
  let sub;
  const save = async () => { if (!job.deleted) await putSub(sub); emit('change', id); };
  try {
    const cfg = getSettings();
    sub = await getSub(id);
    if (!sub) return;
    if (reset) { sub.reviews = newReviews(cfg); sub.meta = null; }
    cfg.venue = sub.venue;
    const web = cfg.method === 'agent' ? MAX_CALLS : 0;
    const todo = sub.reviews.filter((r) => r.status !== 'done');
    for (const r of todo) Object.assign(r, { status: 'pending', error: '', raw: '', agent: web > 0, trace: null });
    if (sub.meta?.status !== 'done') sub.meta = cfg.meta ? { status: 'pending', agent: web > 0 } : null;
    await save();

    // make(update) asks the model and returns { text, finish, usage, thought }.
    const step = async (item, key, make, parse) => {
      item.status = 'running';
      job.live.set(key, { text: '', thinking: false });
      await save();
      let text = '';
      try {
        const out = await make((s, thinking) => { text = s; job.live.set(key, { text: s, thinking, trace: item.trace }); emit('live', { id, key }); });
        try { item.fields = parse(out.text); } catch (e) {
          throw out.finish === 'length' ? new Error(`${e.message} (output limit reached, raise max tokens)`) : e;
        }
        Object.assign(item, { status: 'done', model: cfg.model, usage: out.usage, thought: out.thought, cdate: Date.now(), raw: '' });
      } catch (e) {
        Object.assign(item, { status: 'error', error: signal.aborted ? 'Stopped.' : e.message, raw: text });
      }
      job.live.delete(key);
      await save();
    };

    let paper, images = [];
    try {
      const files = await getFiles(id);
      const ctx = buildContext(sub, files, Number(cfg.contextTokens) || 100000);
      paper = ctx.text;
      sub.cuts = ctx.notes;
      if (cfg.vision && todo.length && files.main.kind === 'pdf') images = await pdfImages(files.main.blob, Number(cfg.visionPages) || 10);
    } catch (e) {
      for (const r of todo) Object.assign(r, { status: 'error', error: e.message });
      if (sub.meta?.status === 'pending') sub.meta = null;
      return;
    }

    // The paper comes first and is identical in every call, so providers can cache it.
    const messages = (ask) => [{ role: 'system', content: SYSTEM }, {
      role: 'user',
      content: images.length
        ? [{ type: 'text', text: paper }, ...images.map((url) => ({ type: 'image_url', image_url: { url } })), { type: 'text', text: ask }]
        : `${paper}\n\n${ask}`,
    }];
    // In agent mode every reviewer and the area chair is an agent of its own,
    // with a separate search budget and no view of the others' searches.
    const ask = (item, prompt) => (update) => {
      if (!web) return chat(cfg, messages(prompt), { signal, onText: update });
      item.trace = newTrace();
      return runAgent(cfg, { instructions: SYSTEM, text: `${paper}\n\n${prompt}`, images }, item.trace,
        { signal, onUpdate: (s) => update(s.text, s.thinking) });
    };
    const queue = [...todo];
    const worker = async () => {
      for (let r; !signal.aborted && (r = queue.shift());)
        await step(r, r.rid, ask(r, reviewPrompt(cfg, r, images.length > 0, web)), parseReview);
    };
    await Promise.all(Array.from({ length: Math.max(1, Number(cfg.concurrency) || 1) }, worker));
    for (const r of queue) Object.assign(r, { status: 'error', error: 'Stopped.' });

    if (sub.meta?.status === 'pending') {
      if (!signal.aborted && sub.reviews.every((r) => r.status === 'done')) {
        images = [];
        await step(sub.meta, 'meta', ask(sub.meta, metaPrompt(cfg, sub.reviews, web)), parseMeta);
      } else sub.meta = null;
    }
  } finally {
    jobs.delete(id);
    if (sub) await save().catch(() => {});
  }
}

/** Marks a running job so that it cannot write the record back after deletion. */
export function forget(id) {
  const j = jobs.get(id);
  if (j) { j.deleted = true; j.abort.abort(); }
}
