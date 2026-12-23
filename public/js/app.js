import { $, html, raw, t, getLang, setLang, fmtDate, fmtSize, toast, download, randomId } from './util.js';
import { getSettings, saveSettings, DEFAULTS, listSubs, getSub, getFiles, createSub, deleteSub, clearAll } from './store.js';
import { normalizeBase, listModels, chat, routeOf, thinkingParams, parseExtra } from './llm.js';
import { runAgent, reasoningParams, newTrace, uncitedLinks, MAX_CALLS } from './agent.js';
import { readUpload } from './extract.js';
import { REVIEW_FIELDS, META_FIELDS, PERSONAS, STYLES, estimateTokens, tokenReport, stripThinking } from './prompts.js';
import { bus, run, stop, forget, isActive, anyActive, liveText, newReviews } from './jobs.js';
import { md, ensureMath } from './md.js';

const view = $('#view');
let cleanup = null; // runs when the current view is left
let seq = 0;

const ready = (s = getSettings()) => Boolean(normalizeBase(s.baseUrl) && s.model);
const hostOf = (s) => { try { return new URL(normalizeBase(s.baseUrl)).host; } catch { return ''; } };
const avg = (a) => (a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : '');

const fmtTok = (n) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 99950 ? 1 : 0)}k`);
const PART = () => ({ main: t('正文', 'Main paper'), appendix: t('附录', 'Appendix'), supplement: t('补充材料', 'Supplement') });

/** Focus and style a reviewer was given, e.g. "实验 · 严格挑剔". */
const roleOf = (r) => [PERSONAS[r.persona], STYLES[r.style]].filter(Boolean).map((x) => t(x[0], x[1])).concat(r.agent ? t('联网', 'Web') : []).join(' · ');

/** What the agent did on the web. Queries are listed so that leaks are visible. */
function traceSteps(trace) {
  const link = (u) => (/^https?:\/\//i.test(u) ? html`<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>` : u);
  const label = { search: t('搜索', 'Search'), open: t('打开网页', 'Open page'), find: t('页内查找', 'Find in page') };
  return html`<ol class="steps">${trace.steps.map((s) => html`<li><b>${label[s.kind]}</b> ${s.detail.length ? s.detail.map((d, i) => html`${i > 0 && ' · '}${link(d)}`) : '…'}</li>`)}</ol>`;
}
function traceBlock(r) {
  if (!r.trace) return '';
  const { steps, sources, limited } = r.trace;
  const odd = uncitedLinks(Object.values(r.fields || {}), sources);
  return html`<details class="trace"><summary>${t('联网调用', 'Web calls')} ${steps.length}/${MAX_CALLS} · ${t(`${sources.length} 个来源`, `${sources.length} sources`)}</summary>
    ${steps.length ? traceSteps(r.trace) : html`<p class="muted">${t('模型没有联网搜索。', 'The model did not search the web.')}</p>`}
    ${sources.length > 0 && html`<ul class="sources">${sources.map((u) => html`<li><a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a></li>`)}</ul>`}</details>
    ${limited && html`<p class="alert">${t('接口没有执行次数上限，程序在第 6 次调用时中断了搜索。最终意见没有用到搜索结果。', 'The API did not enforce the limit, so the search was stopped at the 6th call. The final answer does not use the search results.')}</p>`}
    ${odd.length > 0 && html`<p class="alert">${t('以下链接没有出现在搜索来源中，请核实：', 'These links are not among the retrieved sources, please verify: ')}${odd.map((u, i) => html`${i > 0 && ', '}<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)}</p>`}`;
}

/** Estimated size of the parsed paper against the token budget in settings. */
function tokenPanel(counts, cfg) {
  const r = tokenReport(counts, cfg);
  if (!r.total) return '';
  return html`<div class="tokens${r.over && ' over'}">
    <div><b>${t('预估 token', 'Estimated tokens')}:</b> ${fmtTok(r.total)} / ${fmtTok(r.budget)} (${Math.round((r.total / r.budget) * 100)}%)
      <b class="verdict">${r.over ? t('超出上限，会被截断', 'Over budget, will be cut') : t('未超出上限', 'Within budget')}</b></div>
    <div class="gauge" aria-hidden="true">${r.parts.map((p) => html`<i class="${p.key}" style="width:${((p.tokens / Math.max(r.total, r.budget)) * 100).toFixed(2)}%"></i>`)}</div>
    <div class="legend">${r.parts.map((p) => html`<span><i class="${p.key}"></i>${PART()[p.key]} ${fmtTok(p.tokens)}${p.kept < 100 && html` <b>${t('保留', 'keeps')} ${p.kept}%</b>`}</span>`)}</div>
    <p class="help">${t(`审稿共需约 ${r.calls} 次调用，输入合计约 ${fmtTok(r.input)}，不含输出和思考。`, `The review takes about ${r.calls} calls with ${fmtTok(r.input)} input tokens in total, excluding output and thinking.`)}${cfg.vision && t(' 页面图像未计入。', ' Page images are not counted.')}${cfg.method === 'agent' && t(' Agent 读取的网页内容另计。', ' Web content read by the agent is extra.')}
      ${t('上限在', 'The budget is set in ')}<a href="#/settings">${t('设置', 'settings')}</a>${t('中修改，应小于模型的上下文长度。', ' and should stay below the context length of your model.')}</p></div>`;
}

/* ---------- shell ---------- */
function shell() {
  document.documentElement.lang = getLang();
  $('#top').innerHTML = html`<div class="wrap bar">
    <a class="brand" href="#/"><b>SimReview</b></a>
    <input id="q" type="search" placeholder="${t('搜索投稿…', 'Search submissions…')}" aria-label="${t('搜索', 'Search')}">
    <nav><a href="#/submit">${t('投稿', 'Submit')}</a><a href="#/settings">${t('设置', 'Settings')}</a>
    <button id="lang" type="button">${t('English', '中文')}</button></nav></div>`;
  $('#foot').innerHTML = html`<div class="wrap">${t(
    'SimReview 的审稿均由 AI 生成，仅用于投稿前自查，不代表任何会议的意见。本项目与 OpenReview 无关联。论文、审稿和 API Key 只保存在此浏览器。',
    'All reviews on SimReview are AI-generated, for self-checking before submission, and do not represent any conference. Not affiliated with OpenReview. Papers, reviews and API keys are stored in this browser only.')}</div>`;
  $('#lang').onclick = () => { setLang(getLang() === 'zh' ? 'en' : 'zh'); shell(); route(); };
  $('#q').oninput = () => { if (location.hash && location.hash !== '#/') location.hash = '#/'; else drawList(); };
}

async function route() {
  const my = ++seq;
  cleanup?.();
  cleanup = null;
  const [, page = '', id] = location.hash.split('/');
  const views = { '': listView, submit: submitView, settings: settingsView, forum: () => forumView(id) };
  try { await (views[page] || listView)(() => my === seq); } catch (e) {
    console.error(e);
    if (my === seq) view.innerHTML = html`<div class="wrap"><p class="alert bad">${t('出错了：', 'Something went wrong: ')}${e.message}</p></div>`;
  }
}

/* ---------- submission list ---------- */
let subs = [], tab = 'all';
const statusOf = (s) => {
  if (isActive(s.id)) return 'active';
  if (s.meta?.status === 'done') return s.meta.fields.decision === 'Reject' ? 'reject' : 'accept';
  return s.reviews.length && s.reviews.every((r) => r.status === 'done') && s.meta?.status !== 'error' ? 'reviewed' : 'open';
};
async function listView() {
  const cur = seq;
  const load = async () => { subs = (await listSubs()).sort((a, b) => b.cdate - a.cdate); };
  await load();
  if (cur !== seq) return;
  document.title = 'SimReview';
  view.innerHTML = html`<div class="wrap">
    <div class="venue"><h1>${getSettings().venue}</h1>
      <p class="muted">${t('本地模拟投稿与审稿', 'Local submission and review simulation')}</p>
      <a class="btn primary" href="#/submit">${t('新建投稿', 'New submission')}</a></div>
    ${!ready() && html`<p class="alert">${t('还没有配置模型 API。', 'No model API is configured yet. ')}<a href="#/settings">${t('前往设置', 'Open settings')}</a></p>`}
    <div class="tabs" role="tablist"></div><ul class="subs"></ul></div>`;
  $('.tabs').onclick = (e) => { const b = e.target.closest('button'); if (b) { tab = b.dataset.tab; drawList(); } };
  drawList();
  const onChange = async () => { await load(); if (cur === seq) drawList(); };
  bus.addEventListener('change', onChange);
  cleanup = () => bus.removeEventListener('change', onChange);
}
function drawList() {
  const ul = $('.subs');
  if (!ul) return;
  const tabs = [
    ['all', t('全部投稿', 'All Submissions'), () => true],
    ['accept', 'Accept', (s) => statusOf(s) === 'accept'],
    ['reject', 'Reject', (s) => statusOf(s) === 'reject'],
    ['open', t('审稿中 / 未完成', 'Under Review'), (s) => ['active', 'open', 'reviewed'].includes(statusOf(s))],
  ];
  const q = $('#q').value.trim().toLowerCase();
  const hit = (s) => !q || [s.title, s.authors, s.keywords, s.abstract].join(' ').toLowerCase().includes(q);
  $('.tabs').innerHTML = html`${tabs.map(([k, label, f]) => html`<button type="button" role="tab" data-tab="${k}" aria-selected="${String(k === tab)}">${label} <span class="muted">${subs.filter(f).length}</span></button>`)}`;
  const shown = subs.filter(tabs.find(([k]) => k === tab)[2]).filter(hit);
  ul.innerHTML = html`${shown.map((s) => {
    const done = s.reviews.filter((r) => r.status === 'done');
    const st = statusOf(s);
    const ratings = done.map((r) => r.fields.rating);
    return html`<li><h4><a href="#/forum/${s.id}">${s.title}</a></h4>
      <div class="authors">${s.authors}</div>
      <div class="meta"><span>${fmtDate(s.cdate)}</span><span>Submission${s.number}</span><span>${s.venue}</span>
        <span class="tag ${st}">${{ active: t('审稿中…', 'Reviewing…'), accept: s.meta?.fields?.decision, reject: 'Reject', reviewed: t('审稿完成', 'Reviewed'), open: t('未完成', 'Incomplete') }[st]}</span></div>
      <div class="meta">${ratings.length ? html`<span>${ratings.length}/${s.reviews.length} Official Reviews</span><span>Ratings: ${ratings.join(', ')} (avg ${avg(ratings)})</span><span>Confidence: ${done.map((r) => r.fields.confidence).join(', ')}</span>` : html`<span>0/${s.reviews.length} Official Reviews</span>`}</div></li>`;
  })}` + (shown.length ? '' : html`<li class="empty">${subs.length ? t('没有匹配的投稿。', 'No matching submissions.') : t('还没有投稿。上传论文后，审稿会出现在这里。', 'No submissions yet. Upload a paper and its reviews will appear here.')}</li>`);
}

/* ---------- submit ---------- */
function submitView() {
  document.title = `${t('投稿', 'Submit')} | SimReview`;
  const s = getSettings();
  const agent = s.method === 'agent';
  const files = {};
  const slot = (key, label, accept, help, required) => html`<div class="field"><label for="f-${key}">${required && html`<span class="req">*</span>`}${label}</label>
    <p class="help">${help}</p><div class="drop"><input type="file" id="f-${key}" data-key="${key}" accept="${accept}"><div class="info" id="i-${key}"></div></div></div>`;
  view.innerHTML = html`<div class="wrap narrow"><h1>${s.venue} ${t('投稿', 'Submission')}</h1>
    <p class="muted">${t('文件只在浏览器内解析和保存。', 'Files are parsed and stored inside this browser. ')}${ready(s)
      ? html`${t('审稿时，提取出的文本会发送给你配置的模型 API：', 'For the review, the extracted text is sent to the model API you configured: ')}<b>${hostOf(s)}</b> (${s.model}).`
      : html`<a href="#/settings">${t('请先配置模型 API', 'Configure a model API first')}</a>`}</p>
    ${agent && html`<p class="alert">${t('联网 Agent 会根据论文内容自拟搜索词，经模型服务商发送给搜索引擎。提示词要求它不写入标题、方法名和原文，但无法完全保证。高度保密的稿件请改用标准审稿。', 'The web agent writes search queries based on your paper, which reach a search engine through the model provider. It is told to leave out the title, method name and quotes, but this cannot be guaranteed. Use the standard panel for highly confidential papers.')} <a href="#/settings">${t('修改', 'Change')}</a></p>`}
    <form id="sf" novalidate>
    ${slot('main', t('正文', 'Main paper'), '.pdf,.tex,.md,.txt', t('PDF（推荐）、LaTeX、Markdown 或纯文本。', 'PDF (recommended), LaTeX, Markdown or plain text.'), true)}
    ${slot('appendix', t('附录', 'Appendix'), '.pdf,.tex,.md,.txt', t('可选。正文 PDF 已包含附录时不用上传。', 'Optional. Skip it if the main PDF already contains the appendix.'))}
    ${slot('supplement', t('补充材料', 'Supplementary material'), '.zip,.pdf', t('可选，ZIP 或 PDF。ZIP 中的代码、文档和 PDF 会被读取，图片、数据和二进制文件只列出文件名。', 'Optional, ZIP or PDF. Code, documents and PDFs inside a ZIP are read; images, data and binaries are only listed.'))}
    <div id="tok" aria-live="polite"></div>
    <div class="field"><label for="title"><span class="req">*</span>Title</label><input id="title" name="title" required></div>
    <div class="field"><label for="authors">Authors</label><input id="authors" name="authors" value="Anonymous"><p class="help">${t('只在页面显示，不会发给模型。正文里的作者信息不会自动移除。', 'Shown on the page only, never sent to the model. Author names inside the paper itself are not removed.')}</p></div>
    <div class="field"><label for="keywords">Keywords</label><input id="keywords" name="keywords" placeholder="${t('用逗号分隔', 'Comma separated')}"></div>
    <div class="field"><label for="abstract"><span class="req">*</span>Abstract</label><textarea id="abstract" name="abstract" rows="9" required></textarea><p class="help">${t('标题和摘要会从正文自动识别，请核对。', 'Title and abstract are detected from the paper. Please check them.')}</p></div>
    <p class="muted">${s.reviewers} ${t('位审稿人', 'reviewers')}${agent && t(`（联网 Agent，每个最多 ${MAX_CALLS} 次联网）`, ` (web agents, up to ${MAX_CALLS} web calls each)`)} · ${s.language}${s.meta && html` · Area Chair`} · <a href="#/settings">${t('修改', 'Change')}</a></p>
    <button class="btn primary" id="go">${t('提交并开始审稿', 'Submit and start review')}</button> <span id="err" class="error" role="alert"></span></form></div>`;

  const form = $('#sf'), err = $('#err');
  const versions = {};
  let busy = 0;
  const drawTokens = () => { $('#tok').innerHTML = tokenPanel(Object.fromEntries(Object.entries(files).map(([k, f]) => [k, f.tokens])), s); };
  form.onchange = async (e) => {
    const { key } = e.target.dataset;
    if (!key) return;
    const v = (versions[key] = (versions[key] || 0) + 1);
    const info = $(`#i-${key}`);
    const file = e.target.files[0];
    delete files[key];
    info.className = 'info';
    drawTokens();
    if (!file) { info.textContent = ''; return; }
    busy++;
    info.textContent = t('解析中…', 'Parsing…');
    try {
      const f = await readUpload(file, (n, all) => { if (v === versions[key]) info.textContent = `${t('解析中', 'Parsing')} ${n}/${all}`; });
      if (v !== versions[key]) return;
      f.tokens = estimateTokens(f.text);
      files[key] = f;
      drawTokens();
      const parts = [fmtSize(f.size), f.pages && `${f.pages} ${t('页', 'pages')}`, f.kind === 'zip' && t(`读取 ${f.read}/${f.files} 个文件`, `${f.read}/${f.files} files read`),
        `≈ ${fmtTok(f.tokens)} tokens`].filter(Boolean);
      info.textContent = parts.join(' · ');
      if (f.kind === 'pdf' && f.text.length < f.pages * 150) {
        info.className = 'info error';
        info.textContent += t('。几乎没有提取到文字，可能是扫描件。请先做 OCR，或在设置中开启页面图像。', '. Almost no text was found, so this may be a scan. Run OCR first or turn on page images in settings.');
      }
      if (key === 'main') for (const k of ['title', 'abstract']) if (!form[k].value.trim() || form[k].dataset.auto) { form[k].value = f[k] || ''; form[k].dataset.auto = '1'; }
    } catch (ex) {
      if (v !== versions[key]) return;
      info.className = 'info error';
      info.textContent = `${t('无法读取：', 'Cannot read this file: ')}${ex.message}`;
      e.target.value = '';
    } finally { busy--; }
  };
  form.oninput = (e) => { delete e.target.dataset.auto; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const title = form.title.value.trim(), abstract = form.abstract.value.trim();
    err.textContent = busy ? t('文件还在解析，请稍候。', 'Files are still being parsed.')
      : !files.main ? t('请上传正文。', 'Upload the main paper.')
        : !title || !abstract ? t('请填写标题和摘要。', 'Fill in title and abstract.') : '';
    if (err.textContent) return;
    $('#go').disabled = true;
    try {
      const all = await listSubs();
      const sub = {
        id: randomId(10), number: Math.max(0, ...all.map((x) => x.number)) + 1, cdate: Date.now(), venue: s.venue,
        title, abstract, authors: form.authors.value.trim() || 'Anonymous', keywords: form.keywords.value.trim(),
        files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { name: f.name, size: f.size, kind: f.kind }])),
        reviews: newReviews(s), meta: null,
      };
      await createSub(sub, files);
      navigator.storage?.persist?.().catch(() => {});
      if (ready()) run(sub.id).catch((ex) => toast(ex.message, true));
      location.hash = `#/forum/${sub.id}`;
    } catch (ex) { err.textContent = ex.message; $('#go').disabled = false; }
  };
}

/* ---------- forum ---------- */
const FILE_LABEL = { main: 'PDF', appendix: 'Appendix', supplement: 'Supplementary Material' };
let sort = 'old', kind = 'all';
const collapsed = new Set();

async function forumView(id) {
  const cur = seq;
  let sub = await getSub(id);
  const files = sub && await getFiles(id);
  if (cur !== seq) return;
  if (!sub) { view.innerHTML = html`<div class="wrap"><p class="alert bad">${t('找不到这篇投稿。', 'Submission not found.')}</p></div>`; return; }
  document.title = `${sub.title} | SimReview`;
  const urls = {};
  for (const [k, f] of Object.entries(files || {})) {
    // Only PDFs open in a tab. Everything else is downloaded, never rendered as a page.
    if (f?.blob) urls[k] = URL.createObjectURL(new Blob([f.blob], { type: f.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream' }));
  }
  const link = (k, label) => (sub.files[k]?.kind === 'pdf'
    ? html`<a href="${urls[k]}" target="_blank" rel="noopener">${label}</a>` : html`<a href="${urls[k]}" download="${sub.files[k].name}">${label}</a>`);
  const counts = Object.fromEntries(Object.keys(sub.files).filter((k) => files?.[k]).map((k) => [k, files[k].tokens ?? estimateTokens(files[k].text)]));
  await ensureMath(sub.abstract);
  if (cur !== seq) return;

  view.innerHTML = html`<div class="wrap forum"><p class="back"><a href="#/">← ${t('返回', 'Back to')} <b>${sub.venue}</b></a></p>
    <article class="paper"><h1>${sub.title} <span class="pdf">${link('main', sub.files.main.kind === 'pdf' ? 'PDF' : t('下载', 'Download'))}</span></h1>
      <div class="authors">${sub.authors}</div>
      <div class="meta"><span>${fmtDate(sub.cdate)}</span><span>${sub.venue} Submission${sub.number}</span><span>Everyone (${t('仅本机', 'this browser only')})</span></div>
      ${sub.keywords && html`<div class="nf"><b>Keywords:</b> ${sub.keywords}</div>`}
      <div class="nf"><b>Abstract:</b> ${md(sub.abstract)}</div>
      ${['appendix', 'supplement'].filter((k) => sub.files[k]).map((k) => html`<div class="nf"><b>${FILE_LABEL[k]}:</b> ${link(k, sub.files[k].name)} (${fmtSize(sub.files[k].size)})</div>`)}
      <div class="nf"><b>Submission Number:</b> ${sub.number}</div></article>
    <div id="bar"></div><div id="replies"></div></div>`;

  const allReplies = () => {
    const list = sub.reviews.map((r) => ({ ...r, key: r.rid, type: 'review', title: `Official Review of Submission${sub.number} by Reviewer ${r.rid}`, sign: `Reviewer ${r.rid}` }));
    if (sub.meta) {
      const m = { ...sub.meta, cdate: sub.meta.cdate };
      list.push({ ...m, key: 'meta', type: 'meta', title: `Meta Review of Submission${sub.number} by Area Chair`, sign: 'Area Chair' });
      if (m.status === 'done') list.push({ ...m, key: 'decision', type: 'decision', title: 'Paper Decision', sign: 'Program Chairs' });
    }
    return list;
  };
  const statusRow = (r) => {
    if (r.status === 'error') return html`<p class="alert bad">${t('生成失败：', 'Generation failed: ')}${r.error}</p>${r.raw && html`<details><summary>${t('查看原始输出', 'Raw output')}</summary><pre class="live">${r.raw}</pre></details>`}`;
    if (!isActive(id)) return html`<p class="muted">${r.status === 'running' ? t('已中断（页面被关闭或刷新）。', 'Interrupted (the page was closed or reloaded).') : t('尚未开始。', 'Not started.')}</p>`;
    if (r.status === 'pending') return html`<p class="muted">${r.type === 'meta' ? t('等待所有审稿完成…', 'Waiting for all reviews…') : t('排队中…', 'Queued…')}</p>`;
    return html`<p class="muted"><span class="spin"></span> <span data-think="${r.key}"></span></p><div data-steps="${r.key}"></div><pre class="live" data-live="${r.key}"></pre>`;
  };
  const field = (f) => ([k, label, scale]) => (f[k] == null || f[k] === '' ? '' : scale
    ? html`<div class="nf"><b>${label}:</b> ${f[k]}${scale[f[k]].length > 10 ? ': ' : ' '}${scale[f[k]]}</div>`
    : html`<div class="nf"><b>${label}:</b> ${md(f[k])}</div>`);
  const body = (r) => {
    if (r.status !== 'done') return html`${statusRow(r)}${r.status === 'error' && traceBlock(r)}`;
    const rows = r.type === 'review' ? REVIEW_FIELDS : META_FIELDS.filter(([k]) => k.startsWith('decision') === (r.type === 'decision'));
    return html`${rows.map(field(r.fields))}${r.type !== 'decision' && traceBlock(r)}`;
  };

  function drawLive() {
    for (const el of view.querySelectorAll('[data-live]')) {
      const l = liveText(id, el.dataset.live);
      if (!l) continue;
      const text = stripThinking(l.text).replace(/<\/\w+>/g, '').replace(/<(\w+)>/g, (_, k) => `\n[${k}]\n`).trim();
      el.textContent = text;
      el.hidden = !text;
      el.scrollTop = el.scrollHeight;
      const steps = l.trace?.steps || [];
      $(`[data-steps="${el.dataset.live}"]`, view).innerHTML = steps.length ? traceSteps(l.trace) : '';
      const s = $(`[data-think="${el.dataset.live}"]`, view);
      s.textContent = text ? t('正在撰写…', 'Writing…') : l.thinking || l.text ? t('正在思考…', 'Thinking…') : t('正在阅读论文…', 'Reading the paper…');
    }
  }
  async function draw() {
    const list = allReplies();
    await ensureMath(...list.flatMap((r) => Object.values(r.fields || {})));
    if (cur !== seq) return;
    const active = isActive(id);
    const done = sub.reviews.filter((r) => r.status === 'done');
    const unfinished = done.length < sub.reviews.length || (getSettings().meta && sub.meta?.status !== 'done');
    const col = (k) => done.map((r) => r.fields[k]);
    const { usage: u } = done.at(-1) || {};
    $('#bar').innerHTML = html`
      ${done.length > 0 && html`<table class="scores"><tr><th>Reviewer</th><th>Rating</th><th>Confidence</th><th>Soundness</th><th>Presentation</th><th>Contribution</th></tr>
        ${done.map((r) => html`<tr><td><a href="#" data-jump="${r.rid}">${r.rid}</a></td>${['rating', 'confidence', 'soundness', 'presentation', 'contribution'].map((k) => html`<td>${r.fields[k]}</td>`)}</tr>`)}
        <tr class="avg"><td>Average</td>${['rating', 'confidence', 'soundness', 'presentation', 'contribution'].map((k) => html`<td>${avg(col(k))}</td>`)}</tr></table>`}
      ${sub.cuts?.length > 0 && html`<p class="alert">${t('超出上下文预算，已截断：', 'Cut to fit the context budget: ')}${sub.cuts.map((c) => `${FILE_LABEL[c.key].replace('PDF', 'Main paper')} (${t('保留', 'kept')} ${c.kept}%)`).join(', ')}. ${t('可在设置中提高上限。', 'Raise the limit in settings.')}</p>`}
      ${done.length < sub.reviews.length ? tokenPanel(counts, getSettings()) : u?.input && html`<p class="muted">${t('每份审稿实际输入', 'Actual input per review')}: ${u.input.toLocaleString('en')} tokens (${t('由 API 返回', 'reported by the API')})</p>`}
      <div class="actions">
        ${active ? html`<button class="btn" data-act="stop">${t('停止', 'Stop')}</button><span class="muted">${t('审稿期间请保持此标签页打开。', 'Keep this tab open while reviews are written.')}</span>`
    : html`${unfinished && html`<button class="btn primary" data-act="run">${done.length || sub.reviews.some((r) => r.status === 'error') ? t('继续未完成的审稿', 'Continue unfinished reviews') : t('开始审稿', 'Start review')}</button>`}
          ${done.length > 0 && html`<button class="btn" data-act="redo">${t('重新审稿', 'Review again')}</button><button class="btn" data-act="export">${t('导出 Markdown', 'Export Markdown')}</button>`}`}
        <button class="btn danger" data-act="del">${t('删除', 'Delete')}</button></div>
      <div class="filters"><label>${t('回复类型', 'Reply type')} <select data-f="kind">${[['all', t('全部', 'All')], ['review', 'Official Review'], ['meta', 'Meta Review'], ['decision', 'Decision']].map(([v, l]) => html`<option value="${v}" ${raw(v === kind ? 'selected' : '')}>${l}</option>`)}</select></label>
        <label>${t('排序', 'Sort')} <select data-f="sort">${[['old', t('最早在前', 'Oldest first')], ['new', t('最新在前', 'Newest first')]].map(([v, l]) => html`<option value="${v}" ${raw(v === sort ? 'selected' : '')}>${l}</option>`)}</select></label>
        <span class="muted">${list.filter((r) => r.status === 'done').length} replies</span></div>`;
    const shown = list.filter((r) => kind === 'all' || r.type === kind);
    if (sort === 'new') shown.reverse();
    $('#replies').innerHTML = html`${shown.map((r) => html`<section class="note note-${r.type}" id="n-${r.key}">
      <h4><button type="button" class="fold" data-fold="${r.key}" aria-expanded="${String(!collapsed.has(id + r.key))}" aria-label="${t('折叠或展开', 'Collapse or expand')}">${collapsed.has(id + r.key) ? '+' : '−'}</button>${r.title}</h4>
      <div class="meta"><span class="sig">${r.type === 'review' ? 'Official Review' : r.type === 'meta' ? 'Meta Review' : 'Decision'}</span><span>${r.sign}</span>${r.type !== 'decision' && roleOf(r) && html`<span class="role" title="${t('审稿重点 · 风格', 'Focus · style')}">${roleOf(r)}</span>`}${r.cdate && html`<span>${fmtDate(r.cdate)}</span>`}<span class="ai">AI-generated${r.model && `: ${r.model}`}</span>${r.type !== 'decision' && r.usage?.output && html`<span>${t('输出', 'Output')} ${fmtTok(r.usage.output)} tokens${r.usage.thinking > 0 && ` (${t('含思考', 'thinking')} ${fmtTok(r.usage.thinking)})`}</span>`}</div>
      ${!collapsed.has(id + r.key) && html`<div class="content">${body(r)}</div>`}</section>`)}`;
    drawLive();
  }

  view.querySelector('.forum').onclick = async (e) => {
    const { act, fold, jump } = e.target.dataset;
    if (fold) { const k = id + fold; if (!collapsed.delete(k)) collapsed.add(k); draw(); }
    if (jump) { e.preventDefault(); $(`#n-${jump}`)?.scrollIntoView({ behavior: 'smooth' }); }
    const start = (opt) => {
      if (!ready()) { toast(t('请先在设置中配置 API 和模型。', 'Set the API and model in settings first.'), true); return; }
      run(id, opt).catch((ex) => toast(ex.message, true));
    };
    if (act === 'run') start();
    if (act === 'redo' && confirm(t('重新审稿会替换现有的全部审稿，继续吗？', 'This replaces all current reviews. Continue?'))) start({ reset: true });
    if (act === 'stop') stop(id);
    if (act === 'export') download(`SimReview-Submission${sub.number}.md`, toMarkdown(sub));
    if (act === 'del' && confirm(t('从此浏览器删除这篇投稿、文件和审稿？无法恢复。', 'Delete this submission, its files and reviews from this browser? This cannot be undone.'))) {
      forget(id);
      await deleteSub(id);
      location.hash = '#/';
    }
  };
  view.querySelector('.forum').onchange = (e) => {
    if (e.target.dataset.f === 'kind') kind = e.target.value;
    if (e.target.dataset.f === 'sort') sort = e.target.value;
    draw();
  };
  const onChange = async (e) => {
    if (e.detail !== id) return;
    const next = await getSub(id);
    if (next && cur === seq) { sub = next; draw(); }
  };
  let queued = false;
  const onLive = (e) => {
    if (e.detail.id !== id || queued) return;
    queued = true;
    setTimeout(() => { queued = false; drawLive(); }, 150);
  };
  bus.addEventListener('change', onChange);
  bus.addEventListener('live', onLive);
  cleanup = () => {
    bus.removeEventListener('change', onChange);
    bus.removeEventListener('live', onLive);
    Object.values(urls).forEach((u) => URL.revokeObjectURL(u));
  };
  await onChange({ detail: id }); // reload: the job may have moved on while files were loading
}

function toMarkdown(s) {
  const f = (rows, x) => rows.filter(([k]) => x[k] != null && x[k] !== '').map(([k, l, sc]) => `**${l}:** ${sc ? `${x[k]} (${sc[x[k]]})` : `\n\n${x[k]}`}`).join('\n\n');
  return [`# ${s.title}`, `${s.venue} Submission${s.number} · ${fmtDate(s.cdate)}`, '> AI-generated reviews from SimReview, for self-checking only.', `## Abstract\n\n${s.abstract}`,
    ...s.reviews.filter((r) => r.status === 'done').map((r) => `## Official Review by Reviewer ${r.rid}\n\n*${roleOf(r)}*\n\n${f(REVIEW_FIELDS, r.fields)}`),
    s.meta?.status === 'done' && `## Meta Review by Area Chair\n\n${f(META_FIELDS, s.meta.fields)}`].filter(Boolean).join('\n\n');
}

/* ---------- settings ---------- */
const PRESETS = ['https://api.openai.com/v1', 'https://api.anthropic.com/v1', 'https://openrouter.ai/api/v1', 'https://api.deepseek.com/v1',
  'https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://api.moonshot.cn/v1', 'https://api.siliconflow.cn/v1', 'http://localhost:11434/v1'];

function settingsView() {
  document.title = `${t('设置', 'Settings')} | SimReview`;
  const s = getSettings();
  const text = (k, label, help, attrs = '') => html`<div class="field"><label for="${k}">${label}</label><input id="${k}" name="${k}" value="${s[k]}" ${raw(attrs)}>${help && html`<p class="help">${help}</p>`}</div>`;
  const select = (k, label, opts, help) => html`<div class="field"><label for="${k}">${label}</label><select id="${k}" name="${k}">${opts.map(([v, l]) => html`<option value="${v}" ${raw(String(v) === String(s[k]) ? 'selected' : '')}>${l}</option>`)}</select>${help && html`<p class="help">${help}</p>`}</div>`;
  const check = (k, label, help) => html`<div class="field"><label class="check"><input type="checkbox" name="${k}" ${raw(s[k] ? 'checked' : '')}> ${label}</label>${help && html`<p class="help">${help}</p>`}</div>`;
  view.innerHTML = html`<div class="wrap narrow"><h1>${t('设置', 'Settings')}</h1><form id="cf" novalidate autocomplete="off">
    <h2>${t('模型 API', 'Model API')}</h2>
    ${text('baseUrl', 'Base URL', t('OpenAI 兼容接口，通常以 /v1 结尾。', 'OpenAI-compatible endpoint, usually ending in /v1.'), 'list="presets" placeholder="https://api.example.com/v1" inputmode="url" spellcheck="false"')}
    <datalist id="presets">${PRESETS.map((p) => html`<option value="${p}">`)}</datalist>
    ${text('apiKey', 'API Key', t('以明文保存在此浏览器的 localStorage 中，请勿在公用电脑上保存。', 'Stored in plain text in this browser’s localStorage. Do not save it on a shared computer.'), 'type="password" autocomplete="off" spellcheck="false"')}
    <div class="field"><label for="model">Model</label><div class="row"><input id="model" name="model" value="${s.model}" list="models" spellcheck="false"><button class="btn" type="button" id="fetch">${t('获取模型列表', 'Load models')}</button></div><datalist id="models"></datalist></div>
    ${select('thinking', t('思考强度（Thinking）', 'Thinking'), [['default', t('模型默认（不发送参数）', 'Model default (send nothing)')], ['off', t('关闭', 'Off')], ['low', t('低', 'Low')], ['medium', t('中', 'Medium')], ['high', t('高', 'High')], ['max', t('最高', 'Max')]],
    t('强度越高，审稿越仔细，也更慢、更贵。并非每个模型都支持所有档位，选好后请测试连接。', 'Higher levels review more carefully but are slower and cost more. Not every model accepts every level, so test the connection after changing it.'))}
    <p class="help" id="sent"></p>
    ${select('mode', t('连接方式', 'Connection'), [['auto', t('自动（推荐）：优先直连，不支持跨域时走自己部署的转发', 'Auto (recommended): direct, or your own relay if CORS blocks it')], ['direct', t('仅直连：浏览器直接访问 API', 'Direct only: browser to API')], ['proxy', t('仅转发：经过你部署的 Worker / 本地服务', 'Relay only: through your Worker or local server')]],
    t('转发不保存也不记录内容，但论文文本会经过它。', 'The relay stores and logs nothing, but the paper text passes through it.'))}
    ${text('accessCode', t('访问码', 'Access code'), t('仅当部署时设置了 ACCESS_CODE 才需要。', 'Only needed if ACCESS_CODE is set on the deployment.'), 'type="password" autocomplete="off"')}
    <p><button class="btn" type="button" id="test">${t('测试连接', 'Test connection')}</button> <span id="tr" role="status"></span></p>
    <h2>${t('审稿', 'Review')}</h2>
    ${text('venue', t('会议名称', 'Venue name'), '')}
    ${select('method', t('审稿方式', 'Review method'), [['panel', t('标准：只读论文，不联网', 'Standard: reads the paper only, no web access')], ['agent', t(`联网 Agent：每位审稿人和 Area Chair 各自搜索（每个最多 ${MAX_CALLS} 次）`, `Web agents: each reviewer and the area chair searches on its own (up to ${MAX_CALLS} calls each)`)]],
    t('每个 Agent 独立工作，各输出一份意见，费用和耗时都更高。使用 OpenAI Responses API（/v1/responses）和 web_search 工具，需要接口和模型都支持。搜索词由模型根据论文拟定，会发送给搜索引擎。', 'Agents work independently and each writes one answer; this costs more and takes longer. Uses the OpenAI Responses API (/v1/responses) with the web_search tool; both the API and the model must support it. The model writes the queries from your paper and they reach a search engine.'))}
    <div class="grid">${select('reviewers', t('审稿人数', 'Reviewers'), [1, 2, 3, 4, 5, 6].map((n) => [n, n]))}
    ${select('language', t('审稿语言', 'Review language'), [['English', 'English'], ['Simplified Chinese', '简体中文']])}
    ${select('concurrency', t('同时进行', 'In parallel'), [1, 2, 3, 6].map((n) => [n, n]))}</div>
    ${select('mix', t('审稿人设定', 'Reviewer profiles'), [['random', t('随机：每位审稿人随机抽取重点和风格', 'Random: each reviewer draws a focus and a style')], ['fixed', t('固定：每次用相同的重点，不带风格', 'Fixed: same focus every time, no style')]],
    t('随机更接近真实审稿，但每次分数会有波动。对比论文修改前后的效果时，建议用固定。只影响新的投稿和“重新审稿”。', 'Random is closer to real reviewing, but scores vary between runs. Use fixed to compare versions of a paper. Applies to new submissions and "Review again".'))}
    ${check('meta', t('生成 Area Chair 的 Meta Review 和最终决定', 'Write an Area Chair meta-review and a decision'))}
    ${check('vision', t('同时发送正文页面图像（需要视觉模型）', 'Also send page images of the paper (needs a vision model)'), t('让模型看到图表，费用更高。Vercel 默认限制请求体 4.5 MB，页数较多时请直连、用 Cloudflare 或本地运行。', 'Lets the model see figures, at a higher cost. Vercel limits request bodies to 4.5 MB by default; with many pages connect directly, or use Cloudflare or the local version.'))}
    ${text('visionPages', t('最多发送的页面图像数', 'Maximum page images'), '', 'type="number" min="1" max="50"')}
    ${text('contextTokens', t('论文 token 上限', 'Paper token budget'), t('超出时依次优先保留正文、附录、补充材料。应小于模型的上下文长度，并给思考和输出留出空间。', 'If the paper is larger, the main text is kept first, then the appendix, then the supplement. Keep it below the context length of the model, with room for thinking and output.'), 'type="number" min="2000" step="1000"')}
    <div class="field"><label for="extra">${t('额外要求', 'Extra instructions')}</label><textarea id="extra" name="extra" rows="3" placeholder="${t('例如：按 NLP 会议的标准审稿，重点检查实验公平性。', 'For example: review as for an NLP venue and focus on fair baselines.')}">${s.extra}</textarea></div>
    <details><summary>${t('高级', 'Advanced')}</summary>
    ${select('thinkingStyle', t('思考参数格式', 'Thinking parameter format'), [['auto', t('自动（按 API 域名判断）', 'Auto (by API host)')], ['effort', 'reasoning_effort (OpenAI, Gemini, Kimi, vLLM, Ollama)'], ['thinking', 'thinking + reasoning_effort (DeepSeek, GLM)'], ['enable_thinking', 'enable_thinking + thinking_budget (Qwen, SiliconFlow)'], ['reasoning', 'reasoning (OpenRouter)'], ['claude', 'thinking + budget_tokens (Claude)']],
    t('使用第三方中转站时，如果自动选择不生效，请按模型的原厂格式选择。', 'If you use a third-party gateway and auto has no effect, pick the format of the original model vendor.'))}
    <div class="field"><label for="extraBody">${t('附加请求参数（JSON）', 'Extra request fields (JSON)')}</label><textarea id="extraBody" name="extraBody" rows="2" spellcheck="false" placeholder='{"chat_template_kwargs": {"enable_thinking": true}}'>${s.extraBody}</textarea><p class="help">${t('合并到每次请求中，会覆盖上面的同名参数。', 'Merged into every request; overrides fields of the same name.')}</p></div>
    <div class="grid">${text('maxTokens', 'max_tokens', t('留空则使用模型默认值。思考也占用这个额度。', 'Empty = model default. Thinking counts towards it.'), 'type="number" min="1"')}
    ${text('temperature', 'temperature', t('留空则不发送。开启思考时建议留空。', 'Empty = not sent. Best left empty with thinking.'), 'type="number" min="0" max="2" step="0.1"')}</div></details>
    <p class="actions"><button class="btn primary">${t('保存', 'Save')}</button><button class="btn danger" type="button" id="wipe">${t('清除全部本地数据', 'Erase all local data')}</button></p></form></div>`;

  const form = $('#cf');
  const read = () => {
    const o = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      const el = form.elements[k];
      o[k] = el.type === 'checkbox' ? el.checked : typeof DEFAULTS[k] === 'number' ? Number(el.value) || DEFAULTS[k] : el.value.trim();
    }
    o.baseUrl = normalizeBase(o.baseUrl);
    return o;
  };
  const drawSent = () => {
    const now = read(), agent = now.method === 'agent';
    const p = agent ? reasoningParams(now) : thinkingParams(now);
    $('#sent').innerHTML = Object.keys(p).length ? html`${t('将发送：', 'Will send: ')}<code>${JSON.stringify(p)}</code>` : '';
  };
  const checkExtra = (o) => { try { parseExtra(o.extraBody); } catch (e) { throw new Error(`${t('附加请求参数不是有效的 JSON 对象：', 'Extra request fields are not a valid JSON object: ')}${e.message}`); } };
  form.oninput = drawSent;
  drawSent();
  const explain = (e) => (e.proxy === 'access_code' ? t('此部署需要访问码。', 'This deployment needs an access code.')
    : e.status === 404 && routeOf(read()) === 'proxy' ? t('404：接口不存在。检查 Base URL；若部署在纯静态托管上，则没有转发功能。', '404: not found. Check the base URL; plain static hosting has no relay.') : e.message);
  const loadModels = async (cfg) => { const m = await listModels(cfg); $('#models').innerHTML = html`${m.map((x) => html`<option value="${x}">`)}`; return m; };
  const say = (msg, bad) => { const el = $('#tr'); if (el) { el.textContent = msg; el.className = bad ? 'error' : 'ok'; } };
  const guarded = (btn, fn) => async () => {
    btn.disabled = true;
    say(t('连接中…', 'Connecting…'));
    try { await fn(); } catch (e) { say(explain(e), true); } finally { btn.disabled = false; }
  };
  $('#fetch').onclick = guarded($('#fetch'), async () => {
    const m = await loadModels(read());
    say(t(`找到 ${m.length} 个模型，可在输入框中选择。`, `${m.length} models found. Pick one in the field.`));
    if (!form.elements.model.value && m.length === 1) form.elements.model.value = m[0];
  });
  $('#test').onclick = guarded($('#test'), async () => {
    const cfg = read();
    if (!cfg.model) throw new Error(t('请填写模型名称。', 'Enter a model name.'));
    checkExtra(cfg);
    const t0 = performance.now();
    if (cfg.method === 'agent') {
      const trace = newTrace();
      await runAgent(cfg, { instructions: 'Answer in one short sentence.', text: 'Use web search once to find the title of the paper with arXiv id 1706.03762.' }, trace);
      const via = `${((performance.now() - t0) / 1000).toFixed(1)} s, ${routeOf(cfg) === 'proxy' ? t('经转发', 'through relay') : t('直连', 'direct')}`;
      if (!trace.steps.length) throw new Error(t(`Responses API 可用（${via}），但模型没有调用 web_search，可能不支持联网。`, `The Responses API works (${via}), but the model did not call web_search and may not support it.`));
      say(t(`Agent 可用：Responses API 和 web_search 均正常（${via}）。`, `Agent ready: the Responses API and web_search both work (${via}).`));
      return;
    }
    const out = await chat(cfg, [{ role: 'user', content: 'Which number is larger, 9.11 or 9.9? Think it through, then answer with the number only.' }]);
    const wants = !['default', 'off'].includes(cfg.thinking);
    const note = out.thought ? t(' 模型进行了思考。', ' The model used thinking.')
      : wants ? t(' 参数已被接受，但没有看到思考内容：有些服务商不返回，也可能是模型不支持或参数格式不对。', ' The setting was accepted, but no thinking was seen: some providers hide it, or the model or parameter format does not support it.') : '';
    say(t(`连接成功（${routeOf(cfg) === 'proxy' ? '经转发' : '直连'}，${((performance.now() - t0) / 1000).toFixed(1)} 秒）。`, `Connected (${routeOf(cfg) === 'proxy' ? 'through relay' : 'direct'}, ${((performance.now() - t0) / 1000).toFixed(1)} s).`) + note);
  });
  form.onsubmit = (e) => {
    e.preventDefault();
    const o = read();
    try { checkExtra(o); } catch (ex) { toast(ex.message, true); return; }
    form.elements.baseUrl.value = o.baseUrl;
    saveSettings(o);
    toast(t('已保存在此浏览器。', 'Saved in this browser.'));
  };
  $('#wipe').onclick = async () => {
    if (!confirm(t('删除此浏览器中的全部投稿、审稿和 API 配置？无法恢复。', 'Delete all submissions, reviews and API settings in this browser? This cannot be undone.'))) return;
    for (const x of await listSubs()) forget(x.id);
    await clearAll();
    toast(t('已清除。', 'Erased.'));
    route();
  };
}

window.addEventListener('hashchange', () => { route(); scrollTo(0, 0); });
window.addEventListener('beforeunload', (e) => { if (anyActive()) e.preventDefault(); });
shell();
route();
