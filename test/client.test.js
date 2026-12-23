import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {} };
const { normalizeBase, sseParser } = await import('../public/js/llm.js');
const P = await import('../public/js/prompts.js');
const { md } = await import('../public/js/md.js');
const { cleanText, guessAbstract } = await import('../public/js/extract.js');

test('base URL is normalised', () => {
  for (const [a, b] of [['https://a.com/v1/', 'https://a.com/v1'], ['a.com', 'https://a.com/v1'], ['https://a.com/v1/chat/completions', 'https://a.com/v1'],
    ['localhost:11434/v1', 'http://localhost:11434/v1'], ['https://a.com/api/v4', 'https://a.com/api/v4'], ['', ''], ['https://', '']])
    assert.equal(normalizeBase(a), b, a);
});

test('SSE parser copes with any chunking', () => {
  const src = ': hi\r\n\r\ndata: {"a":1}\r\n\r\ndata:{"a":2}\n\ndata: [DONE]\n\n';
  for (let n = 1; n < 9; n++) {
    const p = sseParser(), out = [];
    for (let i = 0; i < src.length; i += n) out.push(...p(src.slice(i, i + n)));
    out.push(...p('', true));
    assert.deepEqual(out, [{ a: 1 }, { a: 2 }], `chunk ${n}`);
  }
});

const REVIEW = `<think><rating>1</rating></think><summary>S $a<b$</summary><strengths>- x</strengths><weaknesses>1. y</weaknesses>
<questions>1. q</questions><ethics></ethics><soundness>3 good</soundness><presentation>2</presentation><contribution>4</contribution>
<rating>7/10</rating><confidence>4</confidence>`;
test('review answers are parsed and scores snapped to the scale', () => {
  const f = P.parseReview(REVIEW);
  assert.equal(f.summary, 'S $a<b$');
  assert.deepEqual([f.soundness, f.presentation, f.contribution, f.confidence], [3, 2, 4, 4]);
  assert.ok([6, 8].includes(f.rating));
  assert.match(f.ethics, /No ethics/);
  assert.throws(() => P.parseReview(REVIEW.replace('7/10', 'n/a')), /missing: rating/);
  assert.throws(() => P.parseReview('Sorry'), /Incomplete/);
});
test('an unclosed tag does not swallow the next one', () => {
  const f = P.parseReview(REVIEW.replace('</strengths><weaknesses>', '\n<weaknesses>'));
  assert.equal(f.strengths, '- x');
  assert.equal(f.weaknesses, '1. y');
});
test('meta decision is mapped to the fixed list', () => {
  const m = (d) => P.parseMeta(`<metareview>m</metareview><decision>${d}</decision>`).decision;
  assert.equal(m('Accept (Oral)'), 'Accept (oral)');
  assert.equal(m('**Reject**'), 'Reject');
  assert.equal(m('accept'), 'Accept (poster)');
  assert.throws(() => m('unsure'));
});

test('context budget favours main text and reports cuts', () => {
  const sub = { title: 'T', abstract: 'A' }, f = (n) => ({ text: 'word '.repeat(n) });
  const all = P.buildContext(sub, { main: f(100), appendix: f(100), supplement: f(100) }, 100000);
  assert.deepEqual(all.notes, []);
  const cut = P.buildContext(sub, { main: f(1000), appendix: f(100), supplement: f(100000) }, 3000);
  assert.deepEqual(cut.notes.map((n) => n.key), ['supplement']);
  assert.ok(P.estimateTokens(cut.text) < 3300);
});

test('markdown output is safe and structured', () => {
  const evil = String(md('<img src=x onerror=alert(1)> [a](javascript:alert(1)) `<b>` **<i>** [l](https://x.y/"onclick=1)'));
  assert.doesNotMatch(evil, /<(img|b|i)\b|href="javascript|"onclick/);
  assert.equal(String(md('- a\n- b\n  - c\n\n1. d')).replace(/\s/g, ''), '<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol><li>d</li></ol>');
  assert.equal(String(md('1. a\n\n2. b')), '<ol><li>a</li><li>b</li></ol>');
  assert.match(String(md('$x_1*y*z$ costs $5 and $6')), /<code>x_1\*y\*z<\/code> costs \$5 and \$6/);
  assert.match(String(md('**W1** a_b_c *e*')), /<strong>W1<\/strong> a_b_c <em>e<\/em>/);
  assert.match(String(md('|a|b|\n|-|-|\n|1|2|')), /<table>.*<td>2<\/td>/);
});

test('paper text cleanup', () => {
  assert.equal(cleanText('000\n001\nmeth-\nods work\n002 003'), 'methods work');
  assert.equal(guessAbstract('[Page 1]\nTitle\nABSTRACT\nWe do\nthings.\n1 INTRODUCTION\nHi'), 'We do things.');
  assert.equal(guessAbstract('Abstract\nWe do.\n∗Equal contribution.\n1\n\n[Page 2]\nMore.\n1 Introduction'), 'We do. More.');
  assert.equal(guessAbstract('Abstract\nWe do.\n1 INTRODUCTIONPretrained\nx'), 'We do.');
  assert.equal(guessAbstract('标题\n摘要：我们提出方法。\n关键词：a'), '我们提出方法。');
});
