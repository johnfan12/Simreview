import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {} };
const { normalizeBase, sseParser, thinkingParams, requestBody, parseExtra } = await import('../public/js/llm.js');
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

test('thinking level maps to the format of each provider', () => {
  const p = (baseUrl, thinking, more) => thinkingParams({ baseUrl, thinking, ...more });
  assert.deepEqual(p('https://api.deepseek.com/v1', 'default'), {});
  assert.deepEqual(p('https://api.openai.com/v1', 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(p('https://gateway.example/v1', 'off'), { reasoning_effort: 'none' });
  assert.deepEqual(p('https://api.deepseek.com/v1', 'max'), { thinking: { type: 'enabled' }, reasoning_effort: 'max' });
  assert.deepEqual(p('https://open.bigmodel.cn/api/paas/v4', 'off'), { thinking: { type: 'disabled' } });
  assert.deepEqual(p('https://dashscope.aliyuncs.com/compatible-mode/v1', 'low'), { enable_thinking: true, thinking_budget: 4096 });
  assert.deepEqual(p('https://openrouter.ai/api/v1', 'medium'), { reasoning: { effort: 'medium' } });
  assert.deepEqual(p('https://api.anthropic.com/v1', 'low'), { thinking: { type: 'enabled', budget_tokens: 4096 } });
  assert.deepEqual(p('https://gateway.example/v1', 'low', { thinkingStyle: 'enable_thinking' }), { enable_thinking: true, thinking_budget: 4096 });
  assert.deepEqual(p('https://notdeepseek.com/v1', 'low'), { reasoning_effort: 'low' });
});

test('request body respects limits and extra fields', () => {
  const b = (c) => requestBody({ model: 'm', temperature: '', maxTokens: '', ...c }, []);
  assert.equal(b({ baseUrl: 'https://a.com/v1' }).max_tokens, undefined);
  assert.equal(b({ baseUrl: 'https://api.openai.com/v1', maxTokens: '500' }).max_completion_tokens, 500);
  const c = b({ baseUrl: 'https://api.anthropic.com/v1', thinking: 'high', maxTokens: '8000' });
  assert.ok(c.max_tokens > c.thinking.budget_tokens);
  assert.equal(b({ baseUrl: 'https://a.com/v1', thinking: 'low', extraBody: '{"reasoning_effort":"xhigh","stream":false}' }).reasoning_effort, 'xhigh');
  assert.equal(b({ baseUrl: 'https://a.com/v1', extraBody: '{"stream":false}' }).stream, true);
  for (const bad of ['[1]', '3', '{a}']) assert.throws(() => parseExtra(bad));
});

test('token estimate and budget report', () => {
  // Reference counts from the o200k tokenizer.
  const near = (s, real, tol) => { const e = P.estimateTokens(s); assert.ok(Math.abs(e / real - 1) < tol, `${e} vs ${real}`); };
  near('0.123,4.56,789\n'.repeat(500), 5000, 0.1);
  near('\\begin{equation}\\mathcal{L}(\\theta)=\\frac{1}{N}\\sum_{i=1}^{N}\\|f_\\theta(x_i)-y_i\\|^2\\end{equation}\n'.repeat(100), 4800, 0.25);
  const cfg = { contextTokens: 100, reviewers: 3, meta: true };
  const ok = P.tokenReport({ main: 60, appendix: 40 }, cfg);
  assert.deepEqual([ok.over, ok.calls, ok.parts.map((x) => x.kept)], [false, 4, [100, 100]]);
  const over = P.tokenReport({ main: 80, appendix: 40, supplement: 100 }, cfg);
  assert.equal(over.over, true);
  assert.deepEqual(over.parts.map((x) => x.kept), [100, 35, 6]);
  assert.ok(P.estimateTokens(P.cutToTokens('word '.repeat(1000), 100)) <= 101);
});

test('reviewer profiles are drawn without repeats and always cover method and experiments', () => {
  const seen = new Set();
  for (let i = 0; i < 300; i++) for (let n = 1; n <= 6; n++) {
    const r = P.assignReviewers(n, 'random');
    assert.equal(r.length, n);
    assert.equal(new Set(r.map((x) => x.persona)).size, n);
    assert.equal(new Set(r.map((x) => x.style)).size, n);
    assert.ok(r.every((x) => P.PERSONAS[x.persona] && P.STYLES[x.style]));
    if (n >= 3) assert.ok([0, 1].every((k) => r.some((x) => x.persona === k)));
    if (n === 3) r.forEach((x) => seen.add(`p${x.persona}`).add(`s${x.style}`));
  }
  assert.equal(seen.size, 12);
  assert.deepEqual(P.assignReviewers(2, 'fixed'), [{ persona: 0, style: null }, { persona: 1, style: null }]);
});

test('style goes into the prompt only when one is set', () => {
  const cfg = { venue: 'V', language: 'English' };
  assert.match(P.reviewPrompt(cfg, { persona: 1, style: 0 }, false), /experimentalist[\s\S]*Your style: You hold a high bar/);
  for (const style of [null, undefined]) assert.doesNotMatch(P.reviewPrompt(cfg, { persona: 1, style }, false), /Your style|undefined/);
});
