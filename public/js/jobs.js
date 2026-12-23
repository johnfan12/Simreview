// Runs reviews in this tab. Every finished review is saved at once, so a closed
// tab only loses what was still being written.
import { getSettings, getSub, getFiles, putSub } from './store.js';
import { chat } from './llm.js';
import { pdfImages } from './extract.js';
import { SYSTEM, PERSONAS, buildContext, reviewPrompt, metaPrompt, parseReview, parseMeta } from './prompts.js';
import { randomId } from './util.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
const jobs = new Map();
export const isActive = (id) => jobs.has(id);
export const anyActive = () => jobs.size > 0;
export const liveText = (id, rid) => jobs.get(id)?.live.get(rid);

export const newReviews = (n) => {
  const start = crypto.getRandomValues(new Uint8Array(1))[0] % PERSONAS.length;
  const order = n >= 3 ? PERSONAS.keys() : PERSONAS.map((_, i) => (i + start) % PERSONAS.length);
  return [...order].slice(0, n).map((p) => ({ rid: randomId(4), persona: p, status: 'pending' }));
};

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
    if (reset) { sub.reviews = newReviews(cfg.reviewers); sub.meta = null; }
    cfg.venue = sub.venue;
    const todo = sub.reviews.filter((r) => r.status !== 'done');
    for (const r of todo) Object.assign(r, { status: 'pending', error: '', raw: '' });
    if (sub.meta?.status !== 'done') sub.meta = cfg.meta ? { status: 'pending' } : null;
    await save();

    const step = async (item, key, messages, parse) => {
      item.status = 'running';
      job.live.set(key, { text: '', thinking: false });
      await save();
      let text = '';
      try {
        const out = await chat(cfg, messages, {
          signal, onText: (s, thinking) => { text = s; job.live.set(key, { text: s, thinking }); emit('live', { id, key }); },
        });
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
    const queue = [...todo];
    const worker = async () => {
      for (let r; !signal.aborted && (r = queue.shift());)
        await step(r, r.rid, messages(reviewPrompt(cfg, PERSONAS[r.persona], images.length > 0)), parseReview);
    };
    await Promise.all(Array.from({ length: Math.max(1, Number(cfg.concurrency) || 1) }, worker));
    for (const r of queue) Object.assign(r, { status: 'error', error: 'Stopped.' });

    if (sub.meta?.status === 'pending') {
      if (!signal.aborted && sub.reviews.every((r) => r.status === 'done')) {
        images = [];
        await step(sub.meta, 'meta', messages(metaPrompt(cfg, sub.reviews)), parseMeta);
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
