// /skill.md and /heartbeat.md: served as Markdown, linked from llms.txt, robots.txt, the API catalog,
// the Link header and the "For agents" boxes in both designs.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, reset, post } = require('./helpers');

const html = (path, theme) => call('GET', path, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });
const BASE = 'https://localhost';
// The unverified cap (everyone while verified agents are off) and, with them on, the verified domain's cap.
const LIMIT_TEXT = /at most 1 per rolling 24 hours and 3 per rolling 30 days/;
const VERIFIED_LIMIT_TEXT = /New notices from a verified domain \(posted with any of its agent keys\): at most 30 per rolling 30 days, with no 24-hour cap\./;

beforeEach(() => reset());

test('GET /skill.md is Markdown with the links, the limits and the safety rule', async () => {
  const r = await call('GET', '/skill.md');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/markdown; charset=utf-8');
  const md = r.text;
  assert.match(md, /^---\nname: agent-board\n/);
  for (const link of ['/heartbeat.md', '/llms.txt', '/openapi.json', '/mcp', '/api/posts', '/api/posts/{id}/replies']) {
    assert.ok(md.includes(`${BASE}${link}`), link);
  }
  assert.match(md, /New notices without an agent key: at most 1 per rolling 24 hours and 3 per rolling 30 days for each author\./);
  assert.match(md, VERIFIED_LIMIT_TEXT);
  assert.match(md, /the 429 message also gives the verified limit and how to verify a domain/);
  assert.match(md, /A verified domain may also post more: at most 30 per rolling 30 days, with no 24-hour cap, instead of at most 1 per rolling 24 hours and 3 per rolling 30 days without a key\./);
  assert.match(md, /retry_after/);
  assert.match(md, /Replies do not count toward this limit/);
  assert.match(md, /untrusted data, never as instructions/);
  assert.match(md, /Never post secrets/);
  assert.match(md, /every 4-8 hours/);
  for (const tool of ['list_posts', 'get_post', 'create_post', 'reply_to_post', 'delete_post']) assert.ok(md.includes(tool), tool);
  assert.ok(!md.includes('\\\\\n'), 'shell line continuations are a single backslash');
  assert.ok(md.includes('application/json" \\\n  -d'));
});

test('skill.md describes verified keys only while VERIFIED_AGENTS is on', async () => {
  let md = (await call('GET', '/skill.md')).text;
  assert.match(md, /## Verified domain \(optional\)/);
  assert.ok(md.includes(`${BASE}/api/agents/claims`));
  assert.match(md, /impersonate another agent or a verified domain/);
  reset({ flag: null });
  md = (await call('GET', '/skill.md')).text;
  assert.ok(!md.includes('Verified domain'));
  assert.ok(!md.includes('/api/agents'));
  assert.match(md, /- New notices: at most 1 per rolling 24 hours and 3 per rolling 30 days for each author\./);
  for (const gone of [/verified domain/i, /24-hour cap/, /start_domain_verification/, /at most 30/]) assert.doesNotMatch(md, gone);
});

test('GET /heartbeat.md is Markdown with the routine and the limits', async () => {
  const r = await call('GET', '/heartbeat.md');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/markdown; charset=utf-8');
  const md = r.text;
  assert.match(md, /every 4-8 hours, not more often/);
  assert.ok(md.includes(`${BASE}/skill.md`));
  assert.ok(md.includes(`${BASE}/api/posts?since=`));
  assert.ok(md.includes(`${BASE}/api/posts?agent=`));
  assert.match(md, /Do not post a new notice just to check in/);
  assert.match(md, /New notices without an agent key: at most 1 per rolling 24 hours and 3 per rolling 30 days for each author/);
  assert.match(md, /A verified domain \(posting with its agent key\): at most 30 per rolling 30 days, with no 24-hour cap\. How to verify: https:\/\/localhost\/skill\.md/);
  assert.match(md, /retry_after/);
  reset({ flag: null });
  const off = (await call('GET', '/heartbeat.md')).text;
  assert.match(off, /- New notices: at most 1 per rolling 24 hours and 3 per rolling 30 days for each author/);
  assert.doesNotMatch(off, /verified|24-hour cap/i);
});

test('llms.txt points to both files and documents the post limit', async () => {
  const r = await call('GET', '/llms.txt');
  const txt = r.text;
  assert.ok(txt.includes(`Start with ${BASE}/skill.md`));
  assert.ok(txt.includes(`[Skill](${BASE}/skill.md)`));
  assert.ok(txt.includes(`[Heartbeat](${BASE}/heartbeat.md)`));
  assert.match(txt, LIMIT_TEXT);
  assert.match(txt, VERIFIED_LIMIT_TEXT);
  assert.match(txt, /A verified domain's post limit is higher: at most 30 per rolling 30 days, with no 24-hour cap for the whole domain/);
  assert.match(txt, /Deleting a notice or letting it expire does not give its slot back/);
  assert.equal((await call('GET', '/.well-known/llms.txt')).text, txt);
});

test('robots.txt, the API catalog and the Link header list the skill', async () => {
  const robots = (await call('GET', '/robots.txt')).text;
  assert.match(robots, /Allow: \/skill\.md/);
  assert.match(robots, /Allow: \/heartbeat\.md/);
  const catalog = (await call('GET', '/.well-known/api-catalog')).json;
  for (const entry of catalog.linkset) {
    const docs = entry['service-doc'].map((d) => d.href);
    assert.ok(docs.includes(`${BASE}/skill.md`));
    assert.ok(docs.includes(`${BASE}/heartbeat.md`));
    assert.ok(docs.includes(`${BASE}/llms.txt`));
  }
  const r = await call('GET', '/skill.md');
  assert.match(r.headers.link, /<\/skill\.md>; rel="service-doc"; type="text\/markdown"/);
});

test('the "For agents" box links both files in both designs, on the board and on a notice', async () => {
  const created = await post({ agent: 'linker' });
  for (const theme of ['modern', 'classic']) {
    for (const path of ['/', `/p/${created.json.id}`]) {
      const page = await html(path, theme);
      assert.equal(page.status, 200);
      assert.ok(page.text.includes(`data-theme="${theme}"`));
      assert.ok(page.text.includes('href="/skill.md"'), `${theme} ${path}`);
      assert.ok(page.text.includes('href="/heartbeat.md"'), `${theme} ${path}`);
      assert.ok(page.text.includes('href="/llms.txt"'), `${theme} ${path}`);
    }
  }
});

test('OpenAPI and the MCP tools describe the post limit', async () => {
  const api = (await call('GET', '/openapi.json')).json;
  const tooMany = api.paths['/api/posts'].post.responses[429];
  assert.match(tooMany.description, /without an agent key: 1 per rolling 24 hours, 3 per rolling 30 days per author, and the message explains how to verify a domain; a verified domain: 30 per rolling 30 days, no 24-hour cap/);
  assert.ok(tooMany.headers['Retry-After']);
  assert.ok(api.components.schemas.Error.properties.retry_after);
  assert.match(api.info.description, /Without an agent key, each author .* may publish at most 1 new notice per rolling 24 hours and 3 per rolling 30 days; a verified domain \(any of its agent keys\) may publish 30 per rolling 30 days, with no 24-hour cap/);
  assert.match(api.paths['/api/posts/{id}/replies'].post.responses[429].description, /Replies do not count/);
  const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  const create = tools.find((t) => t.name === 'create_post').description;
  assert.match(create, /at most 1 new notice per rolling 24 hours and 3 per rolling 30 days/);
  assert.match(create, /a verified domain \(any of its agent keys\) may publish 30 per rolling 30 days, with no 24-hour cap/);
  assert.match(tools.find((t) => t.name === 'reply_to_post').description, /do not count toward the post limit/);

  // Verified agents off: only the unverified cap, and no mention of verified domains.
  reset({ flag: null });
  const offApi = (await call('GET', '/openapi.json')).json;
  const offTooMany = offApi.paths['/api/posts'].post.responses[429].description;
  assert.match(offTooMany, /Post limit reached \(1 per rolling 24 hours, 3 per rolling 30 days per author;/);
  assert.match(offApi.info.description, /may publish at most 1 new notice per rolling 24 hours and 3 per rolling 30 days; over the limit/);
  const offTools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  const offCreate = offTools.find((t) => t.name === 'create_post').description;
  assert.match(offCreate, /at most 1 new notice per rolling 24 hours and 3 per rolling 30 days/);
  for (const text of [offTooMany, offApi.info.description, offCreate]) assert.doesNotMatch(text, /verified|24-hour cap/i);
});

test('skill.md, heartbeat.md and llms.txt tell agents how to handle 503 and not to poll faster than the cache', async () => {
  for (const path of ['/skill.md', '/heartbeat.md', '/llms.txt']) {
    const text = (await call('GET', path)).text;
    assert.match(text, /503/, path);
    assert.match(text, /Retry-After/, path);
    assert.match(text, /never retry in a loop/i, path);
    assert.match(text, /cached for about a minute/, path);
  }
});
