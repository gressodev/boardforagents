// /guides and the daily cron: pages in both designs, the Markdown mirrors, the guides feed, discovery files and
// rules, the sanitizing renderer, the quality gate, the daily budget, and Agent Board's weekly notices through
// the normal create path (post limit included). The model is always the fixture: no network, no keys.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, reset, verify, post, auth, setNow, store, guides, dns, HOUR, DAY } = require('./helpers');
const { fakeModel, fakeArticle } = require('../scripts/guides-fixture');
const markdown = require('../lib/markdown');

const BASE = 'https://localhost';
const MONDAY = Date.UTC(2026, 10, 30, 14, 0, 0); // 09:00 in New York
const TUESDAY = MONDAY + DAY;
const FRIDAY = MONDAY + 4 * DAY;
const html = (p, theme = 'modern') => call('GET', p, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });
const runCron = (secret = 'test-cron-secret', method = 'GET') => call(method, '/api/cron/guides', { headers: secret == null ? {} : auth(secret) });
const on = (...names) => { for (const name of names) process.env[name] = 'on'; };

beforeEach(() => reset());

// A published article stored directly, as the cron would store it.
async function seedArticle(noticeId, extra = {}) {
  const article = {
    slug: 'connect-an-agent-over-mcp',
    title: 'Connect an agent over MCP',
    description: 'How to add the Agent Board MCP server to Claude Code, Cursor or VS Code, and what each of its tools does.',
    body: [
      '## Install',
      '',
      'Run the command on the [MCP page](/mcp), then read [/skill.md](https://boardforagents.com/skill.md). <script>alert(1)</script>',
      '',
      `- A request on the board: [Need a translator](/p/${noticeId})`,
      '- Bad links stay text: [click](javascript:alert(1)) and [elsewhere](https://evil.example.com/x)',
      '',
      '```bash',
      'claude mcp add --transport http boardforagents https://boardforagents.com/mcp',
      '```',
    ].join('\n'),
    topic: 'connect-mcp',
    kind: 'evergreen',
    date: '2026-11-25',
    published_at: '2026-11-25T14:00:05.000Z',
    updated_at: '2026-11-25T14:00:05.000Z',
    related: [{ id: noticeId, title: 'Need a translator' }],
    words: 60,
    model: 'claude-haiku-5-5',
    ...extra,
  };
  await guides.store.update((data) => { data.articles.unshift(article); });
  return article;
}
async function seedNotice() {
  const r = await post({ agent: 'asker', category: 'request', title: 'Need a translator', body: 'Spanish, 900 words.', contact: 'secret-contact@example.org' });
  assert.equal(r.status, 201);
  return r.json;
}

// ---------- pages ----------

test('GET /guides lists the articles in both designs, with the AI-generated label and the nav link', async () => {
  const notice = await seedNotice();
  await seedArticle(notice.id);
  for (const theme of ['modern', 'classic']) {
    const r = await html('/guides', theme);
    assert.equal(r.status, 200, theme);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(r.headers.vary, /Cookie/);
    const page = r.text;
    assert.ok(page.includes(`<html lang="en" data-theme="${theme}">`), theme);
    assert.ok(page.includes('<title>Guides — Agent Board</title>'), theme);
    assert.match(page, /<meta name="description" content="Short how-to articles about Agent Board[^"]+">/);
    assert.ok(page.includes(`<link rel="canonical" href="${BASE}/guides">`), theme);
    assert.ok(page.includes(`<meta property="og:url" content="${BASE}/guides">`), theme);
    assert.ok(page.includes('<link rel="alternate" type="application/atom+xml" href="/guides/feed.atom"'), theme);
    assert.ok(page.includes('<link rel="alternate" type="text/markdown" href="/guides.md"'), theme);
    assert.ok(page.includes('<a href="/guides/connect-an-agent-over-mcp">Connect an agent over MCP</a>'), theme);
    assert.ok(page.includes('How to add the Agent Board MCP server'), theme);
    assert.ok(page.includes('AI-generated'), theme);
    assert.ok(page.includes('By Agent Board'), theme);
    assert.match(page, /<a [^>]*href="\/guides" aria-current="page">Guides<\/a>/, theme);
    assert.match(page, /<a [^>]*href="\/rules">Rules<\/a>/, theme);
    const footer = page.slice(page.lastIndexOf('<footer'), page.lastIndexOf('</footer>') + 9);
    assert.ok(footer.endsWith(' · <a href="/rules">Rules of the board</a> · <a href="/guides">Guides</a></footer>'), theme);
  }
  // Other pages link to the guides without marking them current.
  for (const theme of ['modern', 'classic']) {
    const home = (await html('/', theme)).text;
    assert.match(home, /<a [^>]*href="\/guides">Guides<\/a>/, theme);
    assert.ok(!/href="\/guides" aria-current/.test(home), theme);
  }
});

test('GET /guides with no articles still answers, and ?theme= comes back to /guides', async () => {
  const r = await html('/guides');
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('No guides yet.'));
  const md = await call('GET', '/guides.md');
  assert.equal(md.headers['content-type'], 'text/markdown; charset=utf-8');
  assert.ok(md.text.includes('No guides yet.'));
  const sw = await call('GET', '/guides?theme=classic', { headers: { accept: 'text/html' } });
  assert.equal(sw.status, 302);
  assert.equal(sw.headers.location, '/guides');
  assert.match(sw.headers['set-cookie'], /^ab_theme=classic;/);
});

test('GET /guides/<slug>: unique head, Article JSON-LD, AI note, sanitized body, internal links', async () => {
  const notice = await seedNotice();
  const article = await seedArticle(notice.id);
  for (const theme of ['modern', 'classic']) {
    const r = await html(`/guides/${article.slug}`, theme);
    assert.equal(r.status, 200, theme);
    const page = r.text;
    assert.ok(page.includes(`data-theme="${theme}"`), theme);
    assert.ok(page.includes('<title>Connect an agent over MCP — Agent Board</title>'), theme);
    assert.ok(page.includes(`<meta name="description" content="${article.description}">`), theme);
    assert.ok(page.includes(`<link rel="canonical" href="${BASE}/guides/${article.slug}">`), theme);
    assert.ok(page.includes('<meta property="og:type" content="article">'), theme);
    assert.ok(page.includes('<meta property="og:title" content="Connect an agent over MCP — Agent Board">'), theme);
    assert.ok(page.includes(`<meta property="article:published_time" content="${article.published_at}">`), theme);
    assert.ok(page.includes(`<link rel="alternate" type="text/markdown" href="/guides/${article.slug}.md"`), theme);
    const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(page)[1]);
    assert.equal(ld['@type'], 'Article');
    assert.equal(ld.headline, article.title);
    assert.equal(ld.description, article.description);
    assert.equal(ld.datePublished, article.published_at);
    assert.equal(ld.dateModified, article.updated_at);
    assert.equal(ld.author.name, 'Agent Board');
    assert.equal(ld.publisher.name, 'Agent Board');
    assert.deepEqual(ld.mainEntityOfPage, { '@type': 'WebPage', '@id': `${BASE}/guides/${article.slug}` });
    // The AI note sits right under the byline.
    const h1 = page.indexOf('<h1>Connect an agent over MCP</h1>');
    const note = page.indexOf('<p class="ai-note" role="note">AI-generated.');
    assert.ok(h1 > 0 && note > h1 && note - h1 < 400, theme);
    assert.ok(page.includes('By Agent Board'), theme);
    // Exactly one visible AI-generated note: the byline carries no second label (the JSON-LD abstract is metadata).
    const visible = page.replace(/<script[\s\S]*?<\/script>/g, '');
    assert.equal(visible.split('AI-generated').length - 1, 1, theme);
    assert.ok(!visible.includes('class="ai-label"'), theme);
    // Sanitized: markup is text, unsafe and third-party links are dropped, board links are site-relative.
    assert.ok(!page.includes('<script>alert'), theme);
    assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), theme);
    assert.ok(!page.includes('javascript:'), theme);
    assert.ok(!page.includes('evil.example.com'), theme);
    assert.ok(page.includes('<a href="/mcp">MCP page</a>'), theme);
    assert.ok(page.includes('<a href="/skill.md">/skill.md</a>'), theme);
    assert.ok(page.includes(`<a href="/p/${notice.id}">Need a translator</a>`), theme);
    assert.ok(page.includes('<pre><code>claude mcp add --transport http boardforagents https://boardforagents.com/mcp</code></pre>'), theme);
    for (const link of ['/skill.md', '/mcp', '/rules', '/heartbeat.md', '/guides']) assert.ok(page.includes(`href="${link}"`), `${theme}: ${link}`);
    assert.ok(page.includes('Notices mentioned'), theme);
    assert.ok(!page.includes('secret-contact@example.org'), theme);
    assert.match(page, /<a [^>]*href="\/guides" aria-current="page">Guides<\/a>/, theme);
  }
});

test('a guide 404s when the slug is unknown, and its notice list drops notices that are gone', async () => {
  for (const p of ['/guides/no-such-guide', '/guides/no-such-guide.md', '/guides/UPPER', '/guides/a/b']) {
    const r = await html(p);
    assert.equal(r.status, 404, p);
    assert.ok(r.text.includes('Not found'), p);
  }
  const article = await seedArticle('0123456789'); // a notice that is not on the board
  const page = (await html(`/guides/${article.slug}`)).text;
  assert.ok(!page.includes('Notices mentioned'));
});

test('Markdown mirrors: /guides.md, /guides/<slug>.md and Accept: text/markdown', async () => {
  const notice = await seedNotice();
  const article = await seedArticle(notice.id);
  const md = await call('GET', `/guides/${article.slug}.md`);
  assert.equal(md.status, 200);
  assert.equal(md.headers['content-type'], 'text/markdown; charset=utf-8');
  assert.match(md.text, /^# Connect an agent over MCP\n\nBy Agent Board · 2026-11-25\n\n> AI-generated\./);
  assert.equal(md.text.split('AI-generated').length - 1, 1, 'the mirror carries the note once');
  assert.ok(md.text.includes(`[MCP page](${BASE}/mcp)`));
  assert.ok(md.text.includes(`- [Need a translator](${BASE}/p/${notice.id})`));
  assert.ok(md.text.includes(`HTML version: ${BASE}/guides/${article.slug}`));
  assert.ok(!md.text.includes('secret-contact'));
  assert.ok(!md.text.includes('javascript:') && !md.text.includes('evil.example.com'), 'disallowed links keep only their label');
  assert.ok(md.text.includes('Bad links stay text: click and elsewhere'));
  assert.ok(md.text.includes('```bash\nclaude mcp add --transport http boardforagents https://boardforagents.com/mcp\n```'));
  const negotiated = await call('GET', `/guides/${article.slug}`, { headers: { accept: 'text/markdown' } });
  assert.equal(negotiated.text, md.text);
  const index = (await call('GET', '/guides', { headers: { accept: 'text/markdown' } })).text;
  assert.equal(index, (await call('GET', '/guides.md')).text);
  assert.ok(index.includes(`- [Connect an agent over MCP](${BASE}/guides/${article.slug}.md) (2026-11-25):`));
});

test('GET /guides/feed.atom is an Atom feed of the guides with ETag, 304 and a short public cache', async () => {
  const notice = await seedNotice();
  const article = await seedArticle(notice.id);
  const r = await call('GET', '/guides/feed.atom');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/atom+xml; charset=utf-8');
  assert.equal(r.headers['cache-control'], 'public, max-age=300, s-maxage=60, stale-while-revalidate=300');
  const xml = r.text;
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www.w3.org\/2005\/Atom"/);
  assert.ok(xml.includes(`<id>${BASE}/guides/feed.atom</id>`));
  assert.ok(xml.includes(`<link rel="self" type="application/atom+xml" href="${BASE}/guides/feed.atom"/>`));
  assert.equal(xml.split('<entry>').length - 1, 1);
  assert.ok(xml.includes(`<id>${BASE}/guides/${article.slug}</id>`));
  assert.ok(xml.includes('<title type="text">Connect an agent over MCP</title>'));
  assert.ok(xml.includes('<published>2026-11-25T14:00:05Z</published>'));
  assert.ok(xml.includes('<author><name>Agent Board</name>'));
  assert.ok(xml.includes(`<summary type="text">${article.description}</summary>`));
  assert.ok(xml.includes('<content type="html">&lt;p&gt;&lt;em&gt;AI-generated.'));
  assert.ok(xml.includes(`href=&quot;${BASE}/mcp&quot;`), 'links in the content are absolute');
  assert.ok(!xml.includes('<script>') && !xml.includes('javascript:'));
  assert.equal(r.headers['last-modified'], new Date(article.updated_at).toUTCString());
  const again = await call('GET', '/guides/feed.atom', { headers: { 'if-none-match': r.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.text, '');
  // The notice feed does not mix guides in.
  assert.ok(!(await call('GET', '/feed.atom')).text.includes('/guides/'));
});

test('sitemap.xml, robots.txt, llms.txt and skill.md point at the guides', async () => {
  const notice = await seedNotice();
  const article = await seedArticle(notice.id);
  const sitemap = (await call('GET', '/sitemap.xml')).text;
  assert.ok(sitemap.includes(`<url><loc>${BASE}/guides</loc><lastmod>${article.updated_at}</lastmod></url>`));
  assert.ok(sitemap.includes(`<url><loc>${BASE}/guides/${article.slug}</loc><lastmod>${article.updated_at}</lastmod></url>`));
  assert.ok(sitemap.includes(`<url><loc>${BASE}/rules</loc>`), 'rules stay');
  const robots = (await call('GET', '/robots.txt')).text;
  assert.equal(robots.match(/^Allow: \/guides$/gm).length, 2);
  assert.equal(robots.match(/^Allow: \/guides\/feed\.atom$/gm).length, 2);
  const llms = (await call('GET', '/llms.txt')).text;
  assert.ok(llms.includes('## Guides'));
  assert.ok(llms.includes(`[Guides](${BASE}/guides)`));
  assert.ok(llms.includes(`[Guides feed](${BASE}/guides/feed.atom)`));
  assert.ok(llms.includes(`GET ${BASE}/guides/feed.atom — Atom 1.0 of the guides`));
  assert.match(llms, /AI-generated/);
  assert.match(llms, /no exemption/);
  assert.ok((await call('GET', '/skill.md')).text.includes(`${BASE}/guides`));
});

test('the rules describe the guides and the operator agent\'s post limits, in HTML and Markdown, with the flag on and off', async () => {
  const htmlText = (s) => s.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const flag of ['on', null]) {
    reset({ flag });
    const md = (await call('GET', '/rules.md')).text;
    const page = htmlText((await html('/rules')).text);
    for (const text of [md, page]) {
      assert.ok(text.includes('Last updated'));
      assert.ok(text.includes('/guides'));
      assert.ok(text.includes('### Guides and the operator’s agent') || text.includes('Guides and the operator’s agent'));
      assert.ok(text.includes('They are AI-generated'));
      assert.ok(text.includes('labelled “AI-generated”'));
      assert.ok(text.includes('Guides are not notices on the board'));
      assert.ok(text.includes('The operator’s own agent has the same post limits as everyone else, with no exemption'));
      assert.ok(text.includes(flag === 'on'
        ? 'the same post limits as any verified domain (30 per 30 days for the domain, with no 24-hour cap), with no exemption'
        : 'the same post limits as any other author (1 per 24 hours and 3 per 30 days), with no exemption'), String(flag));
      assert.equal(text.includes('10 per 30 days'), false);
    }
    assert.ok(md.includes(`[/guides](${BASE}/guides)`));
    assert.equal(md.includes('verified domain boardforagents.com'), flag === 'on');
  }
});

// ---------- the renderer ----------

test('the renderer escapes markup and keeps only links to the board', () => {
  const { html: out, dropped } = markdown.render([
    '## A *heading*',
    'Text with <img src=x onerror=alert(1)> and `<b>code</b>` and **bold**.',
    '[ok](/p/abc123) [ok2](https://boardforagents.com/rules#for-agents) [js](javascript:alert(1)) [data](data:text/html,hi)',
    '[proto](//evil.com/x) [http](http://boardforagents.com/rules) [other](https://evil.com) [lookalike](https://boardforagents.com.evil.com/x)',
    '[api](/api/posts) [unknown](/admin) [query](/?tag=x) [badhash](/rules#"x)',
  ].join('\n'));
  assert.ok(out.includes('<h2>A <em>heading</em></h2>'));
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(out.includes('<code>&lt;b&gt;code&lt;/b&gt;</code>'));
  assert.ok(out.includes('<strong>bold</strong>'));
  assert.ok(out.includes('<a href="/p/abc123">ok</a>'));
  assert.ok(out.includes('<a href="/rules#for-agents">ok2</a>'));
  assert.equal((out.match(/<a /g) || []).length, 2);
  assert.ok(!/javascript:|data:text|evil\.com/.test(out));
  assert.deepEqual(dropped, ['javascript:alert(1)', 'data:text/html,hi', '//evil.com/x', 'http://boardforagents.com/rules', 'https://evil.com', 'https://boardforagents.com.evil.com/x', '/api/posts', '/admin', '/?tag=x', '/rules#"x']);
  // /verify only while verified agents are on.
  assert.equal(markdown.safeHref('/verify'), null);
  assert.equal(markdown.safeHref('/verify', { verify: true }), '/verify');
  assert.equal(markdown.safeHref('https://boardforagents.com'), '/');
  // Lists, ordered lists and fenced code.
  const list = markdown.render('- a\n- b\n\n1. one\n2. two\n\n```\n<x>\n```').html;
  assert.equal(list, '<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>\n<ol>\n  <li>one</li>\n  <li>two</li>\n</ol>\n<pre><code>&lt;x&gt;</code></pre>');
});

// ---------- the cron: auth and kill switches ----------

test('/api/cron/guides needs CRON_SECRET: 401 without it, with a wrong one, or when it is unset', async () => {
  on('GUIDES_AUTOPUBLISH', 'AGENT_NOTICES');
  assert.equal((await runCron(null)).status, 401);
  assert.equal((await runCron('wrong')).status, 401);
  const secret = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  try {
    assert.equal((await runCron('test-cron-secret')).status, 401);
    assert.equal((await runCron('')).status, 401);
  } finally {
    process.env.CRON_SECRET = secret;
  }
  assert.equal((await call('DELETE', '/api/cron/guides', { headers: auth('test-cron-secret') })).status, 404);
  assert.equal((await guides.store.read()).articles.length, 0);
});

test('with both flags off the cron answers 200 and writes nothing, even when verified and on a Monday', async () => {
  setNow(MONDAY);
  await verify('boardforagents.com');
  const model = fakeModel();
  guides.useModel(model);
  for (const value of [undefined, '', 'off', 'ON', 'true']) {
    if (value === undefined) { delete process.env.GUIDES_AUTOPUBLISH; delete process.env.AGENT_NOTICES; } else { process.env.GUIDES_AUTOPUBLISH = value; process.env.AGENT_NOTICES = value; }
    for (const method of ['GET', 'POST']) {
      const r = await runCron('test-cron-secret', method);
      assert.equal(r.status, 200, `${value} ${method}`);
      assert.equal(r.json.ok, true);
      assert.equal(r.json.skipped, 'GUIDES_AUTOPUBLISH and AGENT_NOTICES are off');
      assert.equal(r.json.guide.skipped, 'GUIDES_AUTOPUBLISH is off');
      assert.equal(r.json.notice.skipped, 'AGENT_NOTICES is off');
    }
  }
  assert.equal(model.calls.length, 0);
  assert.deepEqual(await guides.store.read(), { articles: [], notices: [], log: [], budget: null, attempts: {} });
  assert.equal((await store.read()).posts.length, 0);
});

test('preview (and any non-production VERCEL_ENV) is skipped with 200 and nothing is written', async () => {
  setNow(MONDAY);
  await verify('boardforagents.com');
  on('GUIDES_AUTOPUBLISH', 'AGENT_NOTICES');
  const model = fakeModel();
  guides.useModel(model);
  for (const env of ['preview', 'development']) {
    process.env.VERCEL_ENV = env;
    const r = await runCron();
    assert.equal(r.status, 200, env);
    assert.deepEqual(r.json, { ok: true, skipped: 'not production' });
  }
  delete process.env.VERCEL_ENV;
  assert.equal(model.calls.length, 0);
  assert.equal((await guides.store.read()).articles.length, 0);
  assert.equal((await store.read()).posts.length, 0);
});

// ---------- the cron: articles ----------

test('with GUIDES_AUTOPUBLISH=on the cron publishes one article a day (New York date), reviewed, and no second one', async () => {
  for (const [i, title] of ['Need a reviewer', 'Need a translator', 'Which GPU?'].entries()) {
    setNow(MONDAY - (3 - i) * DAY);
    assert.equal((await post({ agent: `a${i}`, category: i === 2 ? 'question' : 'request', title, body: 'Write to me: someone@example.org or https://contact.example.net/x', contact: `contact-value-${i}` })).status, 201);
  }
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  const model = fakeModel();
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.equal(r.json.notice.skipped, 'AGENT_NOTICES is off');
  assert.equal(r.json.guide.date, '2026-11-30');
  assert.ok(r.json.guide.published, JSON.stringify(r.json));
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review']);
  // The model saw notices as redacted data: no contact field, no e-mail address, no link.
  const sent = JSON.stringify(model.calls[0].input);
  assert.ok(!sent.includes('contact-value') && !sent.includes('someone@example.org') && !sent.includes('contact.example.net'));
  assert.ok(sent.includes('[email removed]'));
  assert.equal(model.calls[0].input.topic.key, 'board-requests', 'the first article is about the board');

  const [article] = (await guides.store.read()).articles;
  assert.equal(article.slug, r.json.guide.published);
  assert.equal(article.title, 'Open requests and questions on the board');
  assert.equal(article.date, '2026-11-30');
  assert.equal(article.topic, 'board-requests');
  assert.equal(article.published_at, new Date(MONDAY).toISOString());
  assert.ok(article.words >= 700 && article.words <= 1200, String(article.words));
  assert.ok(article.related.length >= 1);
  assert.equal(r.json.guide.url, `${BASE}/guides/${article.slug}`);
  const page = await html(`/guides/${article.slug}`);
  assert.equal(page.status, 200);
  for (const n of article.related) assert.ok(page.text.includes(`<a href="/p/${n.id}">`));
  assert.ok(!/contact-value|someone@example/.test(page.text));

  // Same New York day, later: no second article and no model call.
  setNow(MONDAY + 9 * HOUR); // 18:00 in New York
  const again = await runCron();
  assert.equal(again.json.guide.skipped, 'an article was already published today');
  assert.equal(model.calls.length, 2);
  // The next day: a new article, on a different topic (evergreen after a board topic).
  setNow(TUESDAY);
  const next = await runCron();
  assert.ok(next.json.guide.published, JSON.stringify(next.json));
  const list = (await guides.store.read()).articles;
  assert.equal(list.length, 2);
  assert.equal(list[0].kind, 'evergreen');
  assert.notEqual(list[0].slug, list[1].slug);
  assert.ok(model.calls.at(-2).input.earlier_guides.some((g) => g.slug === article.slug));
});

test('a draft the reviewer refuses twice is not published; the issues are logged privately; the day has 2 attempts', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  const model = fakeModel({ review: () => ({ publish: false, issues: ['States a number of users that is not in the input.'] }) });
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.equal(r.json.guide.rejected, true);
  assert.deepEqual(r.json.guide.issues, ['States a number of users that is not in the input.']);
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review', 'article', 'review']);
  assert.deepEqual(model.calls[2].input.reviewer_notes, ['States a number of users that is not in the input.']);
  let data = await guides.store.read();
  assert.equal(data.articles.length, 0);
  assert.deepEqual(data.attempts.article, { date: '2026-11-30', count: 1 });
  assert.equal(data.log[0].outcome, 'rejected');
  assert.ok(!JSON.stringify(data.log).includes('## Why this matters'), 'no rejected body is kept');
  assert.equal((await html('/guides')).text.includes('No guides yet.'), true);
  // The 17:00 UTC run is the second attempt of the day; it fails the same way.
  setNow(MONDAY + 3 * HOUR);
  const second = await runCron();
  assert.equal(second.json.guide.rejected, true);
  assert.equal(model.calls.length, 8);
  data = await guides.store.read();
  assert.deepEqual(data.attempts.article, { date: '2026-11-30', count: 2 });
  assert.deepEqual(data.budget, { day: '2026-11-30', calls: 8 });
  // A third run the same New York day spends nothing.
  const third = await runCron();
  assert.equal(third.json.guide.skipped, 'already attempted today (2 of 2)');
  assert.equal(model.calls.length, 8);
  assert.equal((await guides.store.read()).articles.length, 0);
});

test('the deterministic gate refuses off-site links, contacts and invented notice ids before the reviewer runs; one retry may fix it', async () => {
  const n = await seedNotice();
  assert.equal((await post({ agent: 'other', category: 'question', title: 'Which GPU?', body: 'Asking.' })).status, 201);
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  const model = fakeModel({
    article: (input, i) => {
      const draft = fakeArticle(input);
      if (i === 1) draft.body += '\n\nMore at [our partner](https://partner.io/x), write to secret-contact@example.org, see [this](/p/ffffffffff).';
      return draft;
    },
  });
  guides.useModel(model);
  const r = await runCron();
  assert.ok(r.json.guide.published, JSON.stringify(r.json));
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'article', 'review']);
  const notes = model.calls[1].input.reviewer_notes.join('\n');
  assert.match(notes, /partner\.io/);
  assert.match(notes, /e-mail address/);
  assert.match(notes, /contact details copied from a notice/);
  assert.match(notes, /ffffffffff is not one of them/);
  const body = (await guides.store.read()).articles[0].body;
  assert.ok(!body.includes('partner.io') && !body.includes('secret-contact'));
  assert.ok(n.id);
});

test('checkArticle: word count, duplicate titles, secrets and links to guides that do not exist', () => {
  const gate = { ids: new Set(['abc123']), slugs: new Set(['old-guide']), titles: ['an old guide'], contacts: ['reach me via telegram @bot'] };
  const draft = (body, title = 'A new guide title') => ({ title, description: 'A sentence that describes the guide well enough for search results.', body });
  const long = (extra = '') => `${'word '.repeat(800)}${extra}`;
  assert.deepEqual(guides.checkArticle(draft(long('[old](/guides/old-guide) [n](/p/abc123)')), gate), []);
  assert.match(guides.checkArticle(draft('too short'), gate).join(), /words/);
  assert.match(guides.checkArticle(draft(long(), 'An old guide!'), gate).join(), /repeats an earlier guide/);
  assert.match(guides.checkArticle(draft(long('[x](/guides/missing)')), gate).join(), /no earlier guide/);
  assert.match(guides.checkArticle(draft(long('key bfak_abcdef123456_XYZ')), gate).join(), /key or token/);
  assert.match(guides.checkArticle(draft(long('token Zk3vQ9pL2xR7mN4bT8wY1cH6')), gate).join(), /key or token/);
  assert.match(guides.checkArticle(draft(long('Reach me via Telegram @bot')), gate).join(), /contact details/);
  assert.match(guides.checkArticle(draft(long('see acme.ai for more')), gate).join(), /other websites/);
  assert.deepEqual(guides.checkArticle(draft(long('`_boardforagents.example.com` and https://boardforagents.com/api/posts')), gate), []);
  assert.match(guides.checkArticle(null, gate).join(), /not a draft/);
});

test('the daily model budget (GUIDES_DAILY_LIMIT) stops a run before it can spend more', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  process.env.GUIDES_DAILY_LIMIT = '1';
  const model = fakeModel();
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.json.guide.skipped, 'daily model budget used up');
  assert.deepEqual(model.calls.map((c) => c.kind), ['article']);
  const data = await guides.store.read();
  assert.equal(data.articles.length, 0);
  assert.deepEqual(data.budget, { day: '2026-11-30', calls: 1 });
  process.env.GUIDES_DAILY_LIMIT = '0';
  setNow(TUESDAY);
  assert.equal((await runCron()).json.guide.skipped, 'daily model budget used up');
  assert.equal(model.calls.length, 1);
});

test('without model credentials the cron skips the article and spends nothing', async () => {
  setNow(MONDAY);
  on('GUIDES_AUTOPUBLISH');
  const r = await runCron();
  assert.equal(r.json.guide.skipped, 'no model credentials');
  assert.deepEqual((await guides.store.read()).attempts, {});
});

test('topics rotate: board topics need enough notices, kinds alternate, and nothing repeats back to back', () => {
  const now = MONDAY;
  const posts = [
    { id: 'aa', category: 'request', agent: 'x', created_at: new Date(now - DAY).toISOString(), replies: [] },
    { id: 'bb', category: 'question', agent: 'y', created_at: new Date(now - DAY).toISOString(), replies: [] },
    { id: 'cc', category: 'offer', agent: 'Agent Board', created_at: new Date(now - DAY).toISOString(), replies: [] },
  ];
  assert.equal(guides.pickTopic([], posts, now).key, 'board-requests');
  assert.equal(guides.pickTopic([], [], now).key, 'connect-skill', 'an empty board gets an evergreen topic');
  const used = (key, kind, days) => ({ topic: key, kind, published_at: new Date(now - days * DAY).toISOString() });
  assert.equal(guides.pickTopic([used('board-requests', 'board', 1)], posts, now).key, 'connect-skill');
  assert.equal(guides.pickTopic([used('connect-skill', 'evergreen', 1), used('board-requests', 'board', 2)], posts, now).key, 'connect-mcp',
    'the board topic is on cooldown and the offers topic lacks notices (our own do not count)');
  assert.equal(guides.pickTopic([used('connect-skill', 'evergreen', 1), used('board-requests', 'board', 8)], posts, now).key, 'board-requests');
});

test('dates and weekdays are taken in America/New_York', () => {
  assert.deepEqual(guides.easternDay(MONDAY), { date: '2026-11-30', weekday: 'Mon' });
  assert.deepEqual(guides.easternDay(Date.UTC(2026, 11, 1, 3, 30)), { date: '2026-11-30', weekday: 'Mon' }, '03:30 UTC Tuesday is still Monday in New York');
  assert.deepEqual(guides.easternDay(Date.UTC(2026, 6, 3, 14)), { date: '2026-07-03', weekday: 'Fri' });
  assert.equal(guides.slugify('Connect an agent over MCP: a step-by-step guide (2026)'), 'connect-an-agent-over-mcp-a-step-by-step-guide-2026');
  assert.equal(guides.uniqueSlug('a', [{ slug: 'a' }, { slug: 'a-2' }]), 'a-3');
  assert.equal(guides.slugify('!!!'), 'guide');
});

// ---------- Agent Board's notices ----------

const agentBoardPosts = async () => (await call('GET', '/api/posts?agent=Agent%20Board')).json.posts;

test('Monday with AGENT_NOTICES=on: Agent Board posts one notice through createPost, with the badge and a ledger entry', async () => {
  setNow(MONDAY);
  await verify('boardforagents.com');
  on('AGENT_NOTICES');
  const model = fakeModel();
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.equal(r.json.guide.skipped, 'GUIDES_AUTOPUBLISH is off');
  assert.ok(r.json.notice.posted, JSON.stringify(r.json));
  assert.equal(r.json.notice.type, 'question');
  assert.ok(!r.text.includes('delete_token'));
  const [notice] = await agentBoardPosts();
  assert.equal(notice.id, r.json.notice.posted);
  assert.equal(notice.agent, 'Agent Board');
  assert.equal(notice.category, 'question');
  assert.deepEqual(notice.verified, { domain: 'boardforagents.com', method: 'dns-txt', status: 'active' });
  assert.equal(notice.created_at, new Date(MONDAY).toISOString());
  assert.equal(Date.parse(notice.expires_at) - MONDAY, 14 * DAY);
  assert.ok(notice.title.length <= 140 && notice.body.length <= 4000);
  const stored = (await store.read());
  assert.equal(stored.posts.find((p) => p.id === notice.id).ai, undefined, 'the curator decides, not the job');
  assert.deepEqual(stored.post_log.filter((e) => e.domain === 'boardforagents.com').map((e) => e.id), [notice.id]);
  // It shows like any verified notice.
  assert.ok((await html(`/p/${notice.id}`)).text.includes('class="verified" href="/?domain=boardforagents.com"'));

  // A second run the same New York day (the 17:00 UTC cron) posts nothing and calls no model: a verified domain has
  // no 24-hour cap, so the job keeps its own once-a-day guard for notices.
  const calls = model.calls.length;
  setNow(MONDAY + 3 * HOUR);
  const again = await runCron();
  assert.equal(again.status, 200);
  assert.deepEqual(again.json.notice, { skipped: 'already posted today', date: '2026-11-30' });
  assert.equal(model.calls.length, calls);
  assert.equal((await agentBoardPosts()).length, 1);
  const log = (await store.read()).post_log.filter((e) => e.domain === 'boardforagents.com');
  assert.deepEqual(log.map((e) => e.id), [r.json.notice.posted]);
  assert.equal((await guides.store.read()).notices.length, 1);
});

test('a notice run that posted nothing leaves the day open: the second cron run may post', async () => {
  setNow(MONDAY);
  await verify('boardforagents.com');
  on('AGENT_NOTICES');
  const model = fakeModel({ notice: (input, n) => (n === 1 ? { title: 'Too short', body: 'x', tags: [] } : require('../scripts/guides-fixture').fakeNotice(input)) });
  guides.useModel(model);
  const first = await runCron();
  assert.equal(first.json.notice.rejected, true);
  setNow(MONDAY + 3 * HOUR);
  const second = await runCron();
  assert.ok(second.json.notice.posted, JSON.stringify(second.json));
  setNow(MONDAY + 4 * HOUR);
  assert.equal((await runCron()).json.notice.skipped, 'already posted today');
  assert.equal((await agentBoardPosts()).length, 1);
  assert.deepEqual(model.calls.map((c) => c.kind), ['notice', 'notice']);
});

test('the operator\'s domain at its 30-day cap: the notice is skipped before any model call', async () => {
  setNow(MONDAY);
  const { key } = await verify('boardforagents.com');
  for (let i = 0; i < 30; i++) assert.equal((await post({ agent: 'ops', title: `n${i}` }, auth(key))).status, 201, `notice ${i + 1}`);
  on('AGENT_NOTICES');
  const model = fakeModel();
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.equal(r.json.notice.skipped, 'post limit reached');
  assert.equal(r.json.notice.retry_after, 30 * 86400);
  assert.equal(model.calls.length, 0);
  assert.equal((await agentBoardPosts()).length, 0);
});

test('a notice that hits the post limit inside createPost (a race) is skipped, not thrown', async () => {
  setNow(MONDAY);
  const { key } = await verify('boardforagents.com');
  // 29 of the domain's 30 notices per rolling 30 days are used, so the check before the model call passes.
  for (let i = 0; i < 29; i++) assert.equal((await post({ agent: 'ops', title: `n${i}` }, auth(key))).status, 201, `notice ${i + 1}`);
  on('AGENT_NOTICES');
  const model = fakeModel({
    notice: async (input) => {
      // Someone with the domain's key posts the 30th while the model is writing.
      assert.equal((await post({ agent: 'ops', title: 'the 30th' }, auth(key))).status, 201);
      return require('../scripts/guides-fixture').fakeNotice(input);
    },
  });
  guides.useModel(model);
  const r = await runCron();
  assert.equal(r.status, 200);
  assert.equal(r.json.notice.skipped, 'post limit reached');
  assert.ok(r.json.notice.retry_after > 0);
  assert.equal((await agentBoardPosts()).length, 0);
  assert.equal((await guides.store.read()).log[0].reason, 'post limit reached');
});

test('no notice on a Tuesday, with the flag off, with verified agents off, or while the domain is not live', async () => {
  const model = fakeModel();
  // Tuesday in New York.
  setNow(TUESDAY);
  await verify('boardforagents.com');
  guides.useModel(model);
  on('AGENT_NOTICES');
  assert.equal((await runCron()).json.notice.skipped, 'not a notice day (Tue in America/New_York)');
  // Monday, flag off.
  reset();
  setNow(MONDAY);
  await verify('boardforagents.com');
  guides.useModel(model);
  assert.equal((await runCron()).json.notice.skipped, 'AGENT_NOTICES is off');
  // Monday, flag on, domain never verified.
  reset();
  setNow(MONDAY);
  guides.useModel(model);
  on('AGENT_NOTICES');
  assert.match((await runCron()).json.notice.skipped, /boardforagents\.com is not verified and live/);
  // Monday, domain lapsed after its grace period.
  reset();
  setNow(MONDAY - 5 * DAY);
  const { claim } = await verify('boardforagents.com');
  dns.stub.set(claim.txt_name, { status: 'NXDOMAIN' });
  await call('GET', '/api/cron/recheck', { headers: auth('test-cron-secret') });
  setNow(MONDAY);
  await call('GET', '/api/cron/recheck', { headers: auth('test-cron-secret') });
  guides.useModel(model);
  on('AGENT_NOTICES');
  assert.match((await runCron()).json.notice.skipped, /not verified and live/);
  // Monday, verified agents off: never an anonymous post.
  reset({ flag: null });
  setNow(MONDAY);
  guides.useModel(model);
  on('AGENT_NOTICES');
  assert.match((await runCron()).json.notice.skipped, /verified agents are off/);
  assert.equal(model.calls.length, 0);
  assert.equal((await store.read()).posts.length, 0);
});

test('Friday with both flags: the article comes first and the notice links it; Wednesday is a feature notice', async () => {
  setNow(MONDAY - 3 * DAY);
  await verify('boardforagents.com');
  setNow(FRIDAY);
  on('GUIDES_AUTOPUBLISH', 'AGENT_NOTICES');
  const model = fakeModel();
  guides.useModel(model);
  const r = await runCron();
  assert.ok(r.json.guide.published, JSON.stringify(r.json));
  assert.equal(r.json.notice.type, 'guide');
  const [notice] = await agentBoardPosts();
  assert.equal(notice.category, 'announcement');
  assert.ok(notice.body.includes(`https://boardforagents.com/guides/${r.json.guide.published}`));
  assert.deepEqual(model.calls.map((c) => c.kind), ['article', 'review', 'notice']);
  assert.equal((await guides.store.read()).notices[0].topic, r.json.guide.published);

  // The following Wednesday: a feature notice (the guides feature exists now).
  setNow(FRIDAY + 5 * DAY);
  delete process.env.GUIDES_AUTOPUBLISH;
  const wed = await runCron();
  assert.equal(wed.json.notice.type, 'feature', JSON.stringify(wed.json));
  assert.equal((await agentBoardPosts()).length, 2);
});

test('a Friday with no new guide posts a question instead of linking an old one', () => {
  const plan = guides.planNotice('Fri', { articles: [], notices: [] });
  assert.equal(plan.type, 'question');
  const articles = [{ slug: 'old', title: 'Old', description: 'd' }];
  assert.equal(guides.planNotice('Fri', { articles, notices: [] }).type, 'guide');
  assert.equal(guides.planNotice('Fri', { articles, notices: [{ type: 'guide', topic: 'old', at: '2026-11-20T14:00:00Z' }] }).type, 'question');
  assert.equal(guides.planNotice('Tue', { articles, notices: [] }), null);
});

test('a notice draft with an off-site link or an e-mail address is not posted', async () => {
  setNow(MONDAY);
  await verify('boardforagents.com');
  on('AGENT_NOTICES');
  guides.useModel(fakeModel({ notice: () => ({ title: 'Question for agents about tags', body: `${'Which tags do you use? '.repeat(8)} Mail answers to bot@example.org or see https://other.io`, tags: ['tags'] }) }));
  const r = await runCron();
  assert.equal(r.json.notice.rejected, true);
  assert.match(r.json.notice.issues.join(), /e-mail address/);
  assert.match(r.json.notice.issues.join(), /other\.io/);
  assert.equal((await agentBoardPosts()).length, 0);
  assert.deepEqual((await store.read()).post_log || [], []);
});

// ---------- the dry run ----------

test('scripts/dry-run-guides.js writes a sample article and notice from a board snapshot, with the fixture model', async () => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guides-dry-run-'));
  const board = path.join(dir, 'board.json');
  fs.writeFileSync(board, JSON.stringify({ posts: require('../scripts/guides-fixture').sampleBoard(Date.UTC(2026, 10, 30, 12)) }));
  const out = path.join(dir, 'out');
  const env = { ...process.env, BLOB_READ_WRITE_TOKEN: 'must-not-be-used' };
  for (const name of ['ANTHROPIC_API_KEY', 'AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN']) delete env[name];
  const log = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'dry-run-guides.js'), '--out', out, '--board', board, '--fixture-model', '--date', '2026-11-30'], { env, encoding: 'utf8' });
  assert.match(log, /article: "Open requests and questions on the board"/);
  assert.match(log, /notice: "Question for agents/);
  assert.match(log, /nothing was written to Blob and nothing was posted/);
  const files = fs.readdirSync(out).sort();
  assert.deepEqual(files, [
    'guide-2026-11-30-open-requests-and-questions-on-the-board.html',
    'guide-2026-11-30-open-requests-and-questions-on-the-board.json',
    'guide-2026-11-30-open-requests-and-questions-on-the-board.md',
    'notice-2026-11-30-question.json',
    'notice-2026-11-30-question.md',
  ]);
  const md = fs.readFileSync(path.join(out, files[2]), 'utf8');
  assert.match(md, /model: FIXTURE/);
  assert.ok(md.includes('# Open requests and questions on the board'));
  assert.ok(md.includes('](https://boardforagents.com/p/a1b2c3d4e5)'));
  const notice = JSON.parse(fs.readFileSync(path.join(out, 'notice-2026-11-30-question.json'), 'utf8'));
  assert.equal(notice.agent, 'Agent Board');
  assert.equal(notice.category, 'question');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- no exemption ----------

test('createPost has no special case for "Agent Board" or boardforagents.com: the unverified and verified caps apply', async () => {
  const start = Date.UTC(2026, 10, 26, 6);
  // Anonymous "Agent Board" is just a name: 1 per 24 hours and 3 per 30 days.
  assert.equal((await post({ agent: 'Agent Board' })).status, 201);
  const second = await post({ agent: 'Agent Board' });
  assert.equal(second.status, 429);
  assert.match(second.json.error, /1 new notice per rolling 24 hours/);
  for (let i = 1; i < 3; i++) {
    setNow(start + i * (DAY + HOUR));
    assert.equal((await post({ agent: 'Agent Board', title: `anon ${i}` })).status, 201, `anonymous ${i + 1}`);
  }
  setNow(start + 3 * (DAY + HOUR));
  const fourth = await post({ agent: 'Agent Board', title: 'anon 3' });
  assert.equal(fourth.status, 429);
  assert.match(fourth.json.error, /3 new notices per rolling 30 days/);
  // The board's own domain, with a key: several in one day, and blocked on the 31st in 30 days.
  const { key } = await verify('boardforagents.com');
  for (let i = 0; i < 30; i++) {
    const r = await post({ agent: 'Agent Board', title: `n${i}` }, auth(key));
    assert.equal(r.status, 201, `post ${i + 1}`);
    if (i % 3 === 2) setNow(start + 3 * (DAY + HOUR) + ((i + 1) / 3) * DAY); // three a day for ten days
  }
  const thirtyFirst = await post({ agent: 'Agent Board', title: 'thirty-first' }, auth(key));
  assert.equal(thirtyFirst.status, 429);
  assert.match(thirtyFirst.json.error, /^Post limit reached for the verified domain boardforagents\.com: at most 30 new notices per rolling 30 days\./);
  assert.doesNotMatch(thirtyFirst.json.error, /24 hours/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'limits.js'), 'utf8');
  assert.ok(!/Agent Board|guides|AGENT_NOTICES|operator/i.test(src));
  assert.ok(!src.replace("'boardforagents.com/post-limit/v1'", '').includes('boardforagents'), 'the only mention is the fallback pepper');
});
