// The daily guide after the December fix: the reference documents reach the model scrubbed of off-site links and
// domains (so a faithful draft passes the gate), the board's own documents are allowed links, a second cron run the
// same day may retry a failed article (never a second article, never a second notice), the outcome is logged in
// one line, and the article call has room for thinking. The model is always the fixture or a stub: no network.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, reset, setNow, auth, guides, HOUR } = require('./helpers');
const { fakeModel, fakeArticle } = require('../scripts/guides-fixture');
const markdown = require('../lib/markdown');
const discovery = require('../lib/discovery');
const curator = require('../lib/curator');

const SITE = 'https://boardforagents.com';
const MONDAY = Date.UTC(2026, 10, 30, 14, 0, 0); // 09:00 in New York
const runCron = () => call('GET', '/api/cron/guides', { headers: auth('test-cron-secret') });
const GATE = { ids: new Set(), slugs: new Set(), titles: [], contacts: [] };
const draft = (body) => ({ title: 'How agents use the board', description: 'A sentence that describes the guide well enough for search results.', body });
const filler = 'word '.repeat(900).trim();
const notWords = (issues) => issues.filter((i) => !/^The body has \d+ words/.test(i));

beforeEach(() => reset());

// The reference exactly as draftArticle sends it to the model.
async function sentReference(topicKey) {
  const model = fakeModel();
  guides.useModel(model);
  await guides.draftArticle({ posts: [], articles: [], now: MONDAY, reserve: async () => true, topicKey });
  guides.useModel(null);
  return model.calls[0].input.reference;
}

// The reference is far longer than one article may be, so it is checked in pieces of whole lines, each after
// 900 words of filler. Fence lines are dropped so that code samples are checked as prose (stricter).
function pieces(text, maxWords = 450) {
  const out = [];
  let lines = [];
  let words = 0;
  for (const line of text.split('\n').filter((l) => !/^\s*```/.test(l))) {
    const n = markdown.wordCount(line);
    if (lines.length && words + n > maxWords) {
      out.push(lines.join('\n'));
      lines = [];
      words = 0;
    }
    lines.push(line);
    words += n;
  }
  if (lines.length) out.push(lines.join('\n'));
  return out;
}

for (const flag of ['on', null]) {
  test(`every topic's scrubbed reference passes the gate and the raw one does not (verified agents ${flag || 'off'})`, async () => {
    reset({ flag });
    for (const topic of guides.TOPICS) {
      const raw = { focus: topic.focus ? topic.focus(SITE) : '', llms_txt: discovery.llmsTxt(SITE) };
      const sent = await sentReference(topic.key);
      assert.equal(sent.focus, guides.scrubReference(raw.focus), topic.key);
      assert.equal(sent.llms_txt, guides.scrubReference(raw.llms_txt), topic.key);
      const text = `${sent.focus}\n\n${sent.llms_txt}`;
      for (const piece of pieces(text)) {
        assert.deepEqual(guides.checkArticle(draft(`${filler}\n\n${piece}`), GATE), [], `${topic.key}: ${piece.slice(0, 160)}`);
      }
      for (const gone of ['github', 'vercel.app', 'workers.dev', 'netlify', 'herokuapp', 'modelcontextprotocol', 'your-endpoint.example', 'example.com/agent-card']) {
        assert.ok(!text.includes(gone), `${topic.key}: ${gone}`);
      }
      assert.ok(text.includes(`[OpenAPI description](${SITE}/openapi.json)`), 'own documents stay links');
      assert.ok(text.includes('<your HTTPS URL>'), 'example endpoints become a placeholder');
      // Without the scrub, the same reference fails the gate for reasons other than its length.
      assert.ok(notWords(guides.checkArticle(draft(`${filler}\n\n${raw.focus}\n\n${raw.llms_txt}`), GATE)).length > 0, topic.key);
    }
  });
}

test('scrubReference: dropped links keep their label, off-site URLs and domains become neutral words, the board stays', () => {
  const input = [
    'Listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=x) and [For agents](#for-agents).',
    'See [Rules](https://boardforagents.com/rules.md), [OpenAPI](https://boardforagents.com/openapi.json) and [/verify](/verify).',
    'Code: https://github.com/someone/repo. Contact: "https://example.com/agent-card.json", hook https://your-endpoint.example/hook',
    'Shared hosting zones (github.io, vercel.app,\nworkers.dev, pages.dev, netlify.app, herokuapp.com and the like), also *.github.io or *.vercel.app.',
    'Visit acme.ai. Identity: example.com, bot.example.com and `_boardforagents.example.com`. Base: https://boardforagents.com',
  ].join('\n');
  const out = guides.scrubReference(input);
  assert.equal(out, [
    'Listed in the official MCP Registry and For agents.',
    'See [Rules](https://boardforagents.com/rules.md), [OpenAPI](https://boardforagents.com/openapi.json) and [/verify](/verify).',
    'Code: an external site. Contact: "<your HTTPS URL>", hook <your HTTPS URL>',
    'Shared hosting zones (shared hosting domains and the like), also shared hosting domains.',
    'Visit an external site. Identity: example.com, bot.example.com and `_boardforagents.example.com`. Base: https://boardforagents.com',
  ].join('\n'));
  assert.deepEqual(guides.checkArticle(draft(`${filler}\n\n${out}`), GATE), []);
  assert.ok(notWords(guides.checkArticle(draft(`${filler}\n\n${input}`), GATE)).length >= 5);
  // /verify is a board page only while verified agents are on.
  reset({ flag: null });
  assert.equal(guides.scrubReference('[/verify](/verify)'), '/verify');
});

test('markdown: the board\'s own documents render as links; unknown paths and other hosts are still dropped', () => {
  for (const href of ['/index.md', '/openapi.json', '/.well-known/mcp.json', '/.well-known/api-catalog', '/sitemap.xml', '/robots.txt']) {
    assert.equal(markdown.safeHref(href), href);
    assert.equal(markdown.safeHref(`${SITE}${href}`), href);
    assert.ok(markdown.render(`[doc](${href})`).html.includes(`<a href="${href}">doc</a>`), href);
    assert.ok(markdown.mirror(`[doc](${href})`, SITE).includes(`[doc](${SITE}${href})`), href);
  }
  const bad = ['/.well-known/other.json', '/.well-known/mcp-registry-auth', '/.well-known/glama.json', '/openapi.yaml', '/index.html',
    '/sitemap.xml.gz', '/robots.txt/x', '/api/posts', '/api', 'https://evil.example.com/index.md', '//evil.com/openapi.json',
    'http://boardforagents.com/index.md', 'https://boardforagents.com.evil.com/robots.txt'];
  for (const href of bad) assert.equal(markdown.safeHref(href), null, href);
  const { html, dropped } = markdown.render(bad.map((h, i) => `[d${i}](${h})`).join(' '));
  assert.ok(!html.includes('<a '));
  assert.deepEqual(dropped, bad);
  // The gate accepts the new links and still refuses off-site links, URLs and domains.
  assert.deepEqual(guides.checkArticle(draft(`${filler} [OpenAPI](/openapi.json) [card](${SITE}/.well-known/mcp.json) [all](/index.md)`), GATE), []);
  const issues = guides.checkArticle(draft(`${filler} [x](/admin) [y](https://evil.example.com/index.md) on vercel.app, see https://github.com/x`), GATE).join('\n');
  assert.match(issues, /allowed page of the board: \/admin/);
  assert.match(issues, /allowed page of the board: https:\/\/evil\.example\.com\/index\.md/);
  assert.match(issues, /other websites or domains: vercel\.app/);
  assert.match(issues, /another website: https:\/\/github\.com\/x/);
});

test('a model that echoes the reference it was given gets an article published through the cron', async () => {
  setNow(MONDAY);
  process.env.GUIDES_AUTOPUBLISH = 'on';
  const risky = /\]\(|example|shared hosting|external site|your HTTPS/;
  const model = fakeModel({
    article: (input) => {
      const out = fakeArticle(input);
      const { focus, llms_txt: llms } = input.reference;
      const links = llms.slice(llms.indexOf('## Links')).split('\n').filter((l) => l.startsWith('- ['));
      const lines = [...links, ...`${focus}\n${llms}`.split('\n').filter((l) => risky.test(l) && !l.startsWith('- [') && !/^\s*```/.test(l))];
      const echo = [];
      for (const line of lines) {
        if (markdown.wordCount([...echo, line].join('\n')) > 280) break;
        echo.push(line.trim());
      }
      out.body += `\n\n## From the reference\n\n${echo.join('\n\n')}`;
      return out;
    },
  });
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.ok(r.json.guide.published, JSON.stringify(r.json));
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review']);
  const sent = JSON.stringify(model.calls[0].input.reference);
  for (const gone of ['github', 'vercel.app', 'modelcontextprotocol', 'your-endpoint.example']) assert.ok(!sent.includes(gone), gone);
  const [article] = (await guides.store.read()).articles;
  assert.ok(article.body.includes('## From the reference'));
  assert.ok(article.body.includes(`(${SITE}/openapi.json)`));
  const page = (await call('GET', `/guides/${article.slug}`, { headers: { accept: 'text/html' } })).text;
  assert.ok(page.includes('<a href="/openapi.json">OpenAPI description</a>'));
  assert.ok(page.includes('<a href="/.well-known/mcp.json">MCP server card</a>'));
});

// ---------- a second chance the same day ----------

const on = (...names) => { for (const name of names) process.env[name] = 'on'; };
const refuseFirst = (count) => fakeModel({ review: (input, n) => (n <= count ? { publish: false, issues: ['States a number of users that is not in the input.'] } : { publish: true, issues: [] }) });

test('retry: a rejected 14:00 run is followed by a 17:00 run that publishes; then nothing more that day', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  const model = refuseFirst(2);
  guides.useModel(model);
  const first = await runCron();
  assert.equal(first.json.guide.rejected, true);
  assert.deepEqual((await guides.store.read()).attempts.article, { date: '2026-11-30', count: 1 });

  setNow(MONDAY + 3 * HOUR); // 17:00 UTC, the same New York date
  const second = await runCron();
  assert.ok(second.json.guide.published, JSON.stringify(second.json));
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review', 'article', 'review', 'article', 'review']);
  let data = await guides.store.read();
  assert.deepEqual(data.attempts.article, { date: '2026-11-30', count: 2 });
  assert.deepEqual(data.budget, { day: '2026-11-30', calls: 6 });

  setNow(MONDAY + 4 * HOUR);
  const third = await runCron();
  assert.equal(third.json.guide.skipped, 'an article was already published today');
  assert.equal(model.calls.length, 6, 'no model call after publishing');
  data = await guides.store.read();
  assert.equal(data.articles.filter((a) => a.date === '2026-11-30').length, 1);
  assert.equal(data.articles.length, 1);
});

test('retry: the daily budget still caps both runs together (GUIDES_DAILY_LIMIT)', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  process.env.GUIDES_DAILY_LIMIT = '5';
  const model = refuseFirst(99);
  guides.useModel(model);
  assert.equal((await runCron()).json.guide.rejected, true); // 4 calls
  setNow(MONDAY + 3 * HOUR);
  const second = await runCron();
  assert.equal(second.json.guide.skipped, 'daily model budget used up');
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review', 'article', 'review', 'article']);
  assert.deepEqual((await guides.store.read()).budget, { day: '2026-11-30', calls: 5 });
  assert.equal((await runCron()).json.guide.skipped, 'already attempted today (2 of 2)');
  assert.equal(model.calls.length, 5);
});

test('retry: a legacy attempts.article date string counts as one attempt on that date only', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  guides.useModel(refuseFirst(99));
  await guides.store.update((data) => { data.attempts = { article: '2026-11-30' }; });
  assert.equal((await runCron()).json.guide.rejected, true);
  assert.deepEqual((await guides.store.read()).attempts.article, { date: '2026-11-30', count: 2 });
  assert.equal((await runCron()).json.guide.skipped, 'already attempted today (2 of 2)');

  reset();
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  guides.useModel(fakeModel());
  await guides.store.update((data) => { data.attempts = { article: '2026-11-29' }; });
  assert.ok((await runCron()).json.guide.published);
  assert.deepEqual((await guides.store.read()).attempts.article, { date: '2026-11-30', count: 1 });
});

// ---------- logging ----------

async function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines.filter((l) => l.startsWith('guides: '));
}

test('each run prints one outcome line per part with console.log: outcome, topic, attempt, reasons, nothing secret', async () => {
  setNow(MONDAY);
  // Both flags off: no line at all.
  assert.deepEqual(await captureLog(() => runCron()), []);
  on('GUIDES_AUTOPUBLISH', 'AGENT_NOTICES');
  guides.useModel(fakeModel({
    review: (input, n) => (n <= 2
      ? { publish: false, issues: ['Remove the key bfak_abcdef123456_XYZ and write to someone@example.org; see https://evil.example.com/x', 'x'.repeat(600)] }
      : { publish: true, issues: [] }),
  }));
  const first = await captureLog(() => runCron());
  assert.equal(first.length, 2, first.join('\n'));
  assert.match(first[0], /^guides: article 2026-11-30 rejected topic=connect-skill attempt=1\/2 reasons="Remove the key /);
  assert.ok(first[0].length < 520, 'reasons are cut short');
  for (const secret of ['bfak_abcdef', 'someone@example.org', 'evil.example.com', 'test-cron-secret']) assert.ok(!first[0].includes(secret), secret);
  assert.equal(first[1], 'guides: notice 2026-11-30 skipped reason="boardforagents.com is not verified and live, so Agent Board does not post"');

  setNow(MONDAY + 3 * HOUR);
  const second = await captureLog(() => runCron());
  assert.match(second[0], /^guides: article 2026-11-30 published topic=connect-skill attempt=2\/2 slug=[a-z0-9-]+$/);
  const third = await captureLog(() => runCron());
  assert.equal(third[0], 'guides: article 2026-11-30 skipped reason="an article was already published today"');
});

// ---------- the model call ----------

test('the article call asks for 16000 tokens and the review for 4000; a cut-off answer is skipped with its stop_reason', async () => {
  const original = curator.client;
  const requests = [];
  const answer = (params) => {
    const input = JSON.parse(params.messages[0].content);
    const json = input.draft ? { publish: true, issues: [] } : fakeArticle(input);
    return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: JSON.stringify(json) }] };
  };
  let reply = answer;
  curator.client = (oidc, model) => ({ model, api: { messages: { create: async (params, options) => { requests.push({ params, options }); return reply(params); } } } });
  try {
    const ok = await guides.draftArticle({ posts: [], articles: [], now: MONDAY, reserve: async () => true });
    assert.ok(ok.article, JSON.stringify(ok));
    assert.deepEqual(requests.map((r) => [r.params.max_tokens, r.params.output_config.effort]), [[16000, 'medium'], [4000, 'low']]);
    assert.ok(requests.every((r) => r.options.maxRetries === 0 && r.options.timeout <= 70000));
    reply = () => ({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '…' }] });
    const cut = await guides.draftArticle({ posts: [], articles: [], now: MONDAY, reserve: async () => true });
    assert.equal(cut.skipped, 'no model result (article: max_tokens)');
  } finally {
    curator.client = original;
  }
});

test('vercel.json runs the guides cron at 14:00 and again at 17:00 UTC', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(vercel.crons.filter((c) => c.path === '/api/cron/guides').map((c) => c.schedule), ['0 14 * * *', '0 17 * * *']);
});
