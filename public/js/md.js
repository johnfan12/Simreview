// Small Markdown renderer. Input is escaped first, so model output can never
// inject HTML. Math is rendered to native MathML by KaTeX (loaded on demand).
import { esc, raw } from './util.js';

const MATH = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?![\s$])((?:\\.|[^$\n\\])+?)(?<!\s)\$(?![\d$])/g;

let katexP;
export function ensureMath(...texts) {
  MATH.lastIndex = 0;
  if (!texts.some((s) => typeof s === 'string' && s.search(MATH) >= 0)) return Promise.resolve();
  return (katexP ||= new Promise((ok) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/katex.min.js', import.meta.url).href;
    s.onload = s.onerror = ok;
    document.head.append(s);
  }));
}

function math(tex, block) {
  try {
    if (globalThis.katex) return globalThis.katex.renderToString(tex, { displayMode: block, output: 'mathml', trust: false, throwOnError: true });
  } catch { /* fall through to source */ }
  return `<code>${esc(tex)}</code>`;
}

function inline(s) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '<em>$1</em>')
    .replace(/(?<!\w)_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '<em>$1</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

export function md(src) {
  const held = [];
  const hold = (h) => `\uE000${held.push(h) - 1}\uE001`;
  let s = String(src ?? '').replace(/[\uE000\uE001]/g, '').replace(/\r\n?/g, '\n');
  s = s.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)(?:\n[ \t]*```[ \t]*$|$(?![\s\S]))/gm, (_, c) => hold(`<pre><code>${esc(c)}</code></pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`));
  s = s.replace(MATH, (_, a, b, c, d) => hold(math(a ?? b ?? c ?? d, a != null || b != null)));
  s = esc(s.replace(/\\\$/g, '$'));

  const out = [];
  const lists = []; // open lists: { indent, tag }
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join('\n')).replace(/ {2}\n/g, '<br>')}</p>`); para = []; } };
  const close = (indent = -1) => { while (lists.length && lists.at(-1).indent > indent) out.push(`</li></${lists.pop().tag}>`); };
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const item = line.match(/^([ \t]*)([-*+•]|\d{1,3}[.)])[ \t]+(.*)$/);
    const head = line.match(/^(#{1,6})\s+(.*)$/);
    if (!line.trim()) {
      flush();
      // A blank line ends a list only if the next text is neither an item nor indented.
      const next = lines.slice(i + 1).find((l) => l.trim()) || '';
      if (lists.length && !/^\s*([-*+•]|\d{1,3}[.)])[ \t]+/.test(next) && !/^\s{2,}/.test(next)) close();
    } else if (item) {
      flush();
      const indent = item[1].replace(/\t/g, '    ').length;
      const tag = /\d/.test(item[2]) ? 'ol' : 'ul';
      close(indent);
      const top = lists.at(-1);
      if (top && top.indent === indent && top.tag === tag) out.push('</li><li>');
      else {
        if (top && top.indent === indent) close(indent - 1);
        const n = parseInt(item[2], 10);
        out.push(`<${tag}${tag === 'ol' && n !== 1 ? ` start="${n}"` : ''}><li>`);
        lists.push({ indent, tag });
      }
      out.push(inline(item[3]));
    } else if (head) {
      flush(); close();
      out.push(`<h4>${inline(head[2])}</h4>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush(); close(); out.push('<hr>');
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      flush();
      const cells = (l) => l.trim().slice(1, -1).split('|').map((c) => inline(c.trim()));
      let h = `<table><tr>${cells(line).map((c) => `<th>${c}</th>`).join('')}</tr>`;
      for (i += 2; /^\s*\|.*\|\s*$/.test(lines[i] || ''); i++) h += `<tr>${cells(lines[i]).map((c) => `<td>${c}</td>`).join('')}</tr>`;
      i--;
      out.push(`${h}</table>`);
    } else if (/^\s*&gt;/.test(line)) {
      flush();
      const q = [];
      for (; /^\s*&gt;/.test(lines[i] || ''); i++) q.push(lines[i].replace(/^\s*&gt;\s?/, ''));
      i--;
      out.push(`<blockquote>${inline(q.join('\n'))}</blockquote>`);
    } else if (lists.length && !para.length && lines[i - 1]?.trim()) out.push(`\n${inline(line.trim())}`);
    else para.push(line.trim());
  }
  flush(); close();
  let h = out.join('');
  h = h.replace(/\uE000(\d+)\uE001/g, (_, n) => held[n]);
  return raw(h);
}
