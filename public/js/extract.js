// Turns uploaded files into text, entirely inside the browser.
const VENDOR = new URL('../vendor/', import.meta.url).href;
const TEXT_EXT = /\.(tex|md|markdown|txt|rst|bib|py|ipynb|js|ts|jsx|tsx|java|c|cc|cpp|h|hpp|cu|rs|go|jl|r|m|lua|sh|yaml|yml|toml|cfg|ini|json|jsonl|csv|tsv|html|css|sql|scala|swift|kt|proto|lean|v|patch|diff)$/i;
const SKIP_PATH = /(^|\/)(__MACOSX|node_modules|\.git|\.idea|\.vscode|__pycache__|\.ipynb_checkpoints)(\/|$)|(^|\/)(\.DS_Store|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_PDF = 40 * 1024 * 1024;
const PER_FILE_CHARS = 24000;

let pdfjsP;
const pdfjs = () => (pdfjsP ||= import(`${VENDOR}pdfjs/pdf.min.mjs`).then((m) => {
  m.GlobalWorkerOptions.workerSrc = `${VENDOR}pdfjs/pdf.worker.min.mjs`;
  return m;
}));
async function openPdf(data) {
  const lib = await pdfjs();
  return lib.getDocument({
    data, cMapUrl: `${VENDOR}pdfjs/cmaps/`, cMapPacked: true, wasmUrl: `${VENDOR}pdfjs/wasm/`,
    isEvalSupported: false, enableXfa: false,
  }).promise;
}

export const decode = (bytes) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('gb18030').decode(bytes); }
};

/** Removes margin line numbers of review templates and joins hyphenated line breaks. */
export function cleanText(s) {
  return s.replace(/\u0000/g, '')
    .split('\n').filter((l) => !/^\s*(\d{3,4}\s*)+$/.test(l)).join('\n')
    .replace(/([a-z])-\n([a-z])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function guessAbstract(text) {
  const head = text.slice(0, 14000);
  const start = head.match(/(?:^|\n)[ \t]*(?:abstract|摘\s*要)[ \t]*[.:：—-]*\s*/i);
  if (!start) return '';
  const rest = head.slice(start.index + start[0].length);
  const end = rest.search(/\n\s*(?:\d|I)\.?\s*introduction|\n\s*(?:introduction|keywords?|index terms|ccs concepts)\b|\n\s*(?:\d\.?\s*)?(?:引\s*言|绪\s*论|关键词)/i);
  // Without a following heading, stop at the end of the page.
  const body = end >= 0 ? rest.slice(0, end) : rest.split(/\[Page \d+\]/)[0];
  return body.split(/\[Page \d+\]/)
    .map((p) => p.replace(/^\s*(published as|under review as|preprint).*\n/i, '').replace(/\n\s*[∗*†‡§][\s\S]*$/, '').replace(/\n\s*\d{1,3}\s*$/, ''))
    .join('\n').replace(/\s*\n\s*/g, ' ').trim().slice(0, 4000);
}

function guessTitle(items) {
  const horiz = items.filter((i) => i.str.trim() && Math.abs(i.transform[1]) < 0.01);
  const size = (i) => Math.hypot(i.transform[2], i.transform[3]);
  const sizes = [...new Set(horiz.map((i) => Math.round(size(i) * 10) / 10))].sort((a, b) => b - a);
  for (const s of sizes) {
    // Small-caps titles mix two sizes, so take everything between the first and
    // last large glyph, as long as the large glyphs stay close together.
    const big = horiz.flatMap((i, n) => (Math.abs(size(i) - s) < 0.3 ? [n] : []));
    let last = big[0];
    for (const n of big) if (Math.abs(horiz[n].transform[5] - horiz[last].transform[5]) < 2.5 * s) last = n; else break;
    let end = last;
    while (horiz[end + 1] && Math.abs(horiz[end + 1].transform[5] - horiz[last].transform[5]) < 1) end++;
    const from = items.indexOf(horiz[big[0]]), to = items.indexOf(horiz[end]);
    const text = items.slice(from, to + 1).map((i) => i.str + (i.hasEOL ? ' ' : '')).join('').replace(/\s+/g, ' ').trim();
    if (text.length >= 8 && text.length <= 300) return text;
  }
  return '';
}

export async function readPdf(data, onPage) {
  const doc = await openPdf(data);
  try {
    let text = '', title = '';
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      if (n === 1) title = guessTitle(items);
      let body = '';
      const stamp = (i) => Math.abs(i.transform[1]) > 0.01 && /^arXiv:/.test(i.str);
      for (const i of items) if (!stamp(i)) body += i.str + (i.hasEOL ? '\n' : '');
      text += `\n\n[Page ${n}]\n${cleanText(body)}`;
      page.cleanup();
      onPage?.(n, doc.numPages);
    }
    return { text: text.trim(), pages: doc.numPages, title, abstract: guessAbstract(text) };
  } finally { doc.loadingTask.destroy(); }
}

/** Renders the first pages as JPEG data URLs for vision models. */
export async function pdfImages(blob, maxPages) {
  const doc = await openPdf(await blob.arrayBuffer());
  const out = [];
  try {
    for (let n = 1; n <= Math.min(maxPages, doc.numPages); n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1100 / page.getViewport({ scale: 1 }).width });
      const canvas = Object.assign(document.createElement('canvas'), { width: viewport.width, height: Math.ceil(viewport.height) });
      await page.render({ canvas, viewport, background: '#fff' }).promise;
      out.push(canvas.toDataURL('image/jpeg', 0.72));
      canvas.width = canvas.height = 0;
      page.cleanup();
    }
  } finally { doc.loadingTask.destroy(); }
  return out;
}

const rank = (p) => (/(^|\/)readme[^/]*$/i.test(p) ? 0 : /\.(pdf|tex|md|markdown|txt|rst)$/i.test(p) ? 1
  : /\.(json|jsonl|csv|tsv|html|css|bib|yaml|yml|toml|cfg|ini)$/i.test(p) ? 3 : 2);

export async function readZip(data) {
  const { unzipSync } = await import(`${VENDOR}fflate.js`);
  const tree = [];
  let budget = 80 * 1024 * 1024; // guards against zip bombs
  const got = unzipSync(new Uint8Array(data), {
    filter(f) {
      if (f.name.endsWith('/') || SKIP_PATH.test(f.name)) return false;
      const pdf = /\.pdf$/i.test(f.name);
      const ok = (pdf ? f.originalSize <= MAX_PDF : TEXT_EXT.test(f.name) && f.originalSize <= MAX_TEXT) && f.originalSize <= budget;
      if (tree.length < 5000) tree.push({ path: f.name, size: f.originalSize, read: ok });
      if (ok) budget -= f.originalSize;
      return ok;
    },
  });
  const names = Object.keys(got).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  let text = '';
  for (const name of names) {
    let body;
    try {
      body = /\.pdf$/i.test(name) ? (await readPdf(got[name])).text
        : /\.ipynb$/i.test(name) ? notebook(decode(got[name])) : decode(got[name]);
    } catch (e) { body = `(could not be read: ${e.message})`; }
    const cut = /\.(csv|tsv|jsonl?)$/i.test(name) ? 3000 : /\.pdf$/i.test(name) ? 200000 : PER_FILE_CHARS;
    if (body.length > cut) body = `${body.slice(0, cut)}\n[... file truncated, ${body.length - cut} more characters]`;
    text += `\n\n===== FILE: ${name} =====\n${body}`;
  }
  const shown = tree.slice(0, 400);
  const list = shown.map((f) => `${f.path} (${f.size} bytes)${f.read ? '' : ' [content not included]'}`).join('\n')
    + (tree.length > shown.length ? `\n... and ${tree.length - shown.length} more files` : '');
  return { text: `FILE LIST\n${list}${text}`, files: tree.length, read: names.length };
}

function notebook(src) {
  try {
    return JSON.parse(src).cells.map((c) => `# [${c.cell_type}]\n${[].concat(c.source).join('')}`).join('\n\n');
  } catch { return src; }
}

/** Reads one upload slot. Returns { name, size, blob, text, info, ... }. */
export async function readUpload(file, onPage) {
  const base = { name: file.name, size: file.size, blob: file };
  if (/\.zip$/i.test(file.name)) {
    const z = await readZip(await file.arrayBuffer());
    return { ...base, kind: 'zip', text: z.text, files: z.files, read: z.read };
  }
  if (/\.pdf$/i.test(file.name)) return { ...base, kind: 'pdf', ...(await readPdf(await file.arrayBuffer(), onPage)) };
  if (TEXT_EXT.test(file.name)) {
    const text = decode(new Uint8Array(await file.arrayBuffer()));
    const title = text.match(/\\title\{([^}]*)\}/)?.[1] || text.match(/^#\s+(.+)$/m)?.[1] || '';
    const abstract = text.match(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/)?.[1].replace(/\s+/g, ' ').trim() || guessAbstract(text);
    return { ...base, kind: 'text', text, title: title.replace(/\\\\|\s+/g, ' ').trim(), abstract };
  }
  throw new Error('Unsupported file type');
}
