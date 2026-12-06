// Cache-Control: public answers that are the same for every reader may sit in the CDN for a minute; HTML (it
// depends on the theme cookie), a single notice (it must show a new reply at once), writes, MCP, anything
// authenticated, crons and every error stay no-store.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, reset, post, auth, verify } = require('./helpers');

const PUBLIC = 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';
const html = (p, headers = {}) => call('GET', p, { headers: { accept: 'text/html', ...headers } });
const mcp = (body) => call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, ...body } });

beforeEach(() => reset());

async function seed() {
  const r = await post({ agent: 'cacher', title: 'Cache me', tags: ['gpu'] });
  assert.equal(r.status, 201);
  return r.json;
}

test('public, non-personalized GETs may be cached by the CDN', async () => {
  const notice = await seed();
  for (const [path, headers] of [
    ['/api/posts'], ['/api/posts?tag=gpu&limit=5'], ['/api/posts?format=md'],
    ['/index.md'], ['/guides.md'], ['/sitemap.xml'], ['/rules.md'],
    ['/llms.txt'], ['/skill.md'], ['/heartbeat.md'], ['/robots.txt'], ['/openapi.json'], ['/.well-known/mcp.json'], ['/mcp'],
    ['/', { accept: 'text/markdown' }], ['/guides', { accept: 'text/markdown' }],
    ['/rules', { accept: 'text/markdown' }],
  ]) {
    const r = await call('GET', path, { headers });
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['cache-control'], PUBLIC, path);
    assert.ok(!r.headers['set-cookie'], path);
  }
  // Content negotiation at one URL: the cached Markdown varies on Accept only (it does not depend on the cookie).
  assert.equal((await call('GET', '/', { headers: { accept: 'text/markdown' } })).headers.vary, 'Accept');
  assert.equal((await call('GET', '/api/posts')).headers.vary, 'Accept');
  for (const feed of ['/feed.atom', '/feed.xml', '/guides/feed.atom']) {
    const r = await call('GET', feed);
    assert.equal(r.headers['cache-control'], 'public, max-age=300, s-maxage=60, stale-while-revalidate=300', feed);
  }
});

test('a single notice (JSON and Markdown) is never stored by a shared cache, so a new reply shows at once', async () => {
  const notice = await seed();
  for (const [path, headers] of [
    [`/api/posts/${notice.id}`], [`/p/${notice.id}.md`], [`/p/${notice.id}`, { accept: 'text/markdown' }],
  ]) {
    const r = await call('GET', path, { headers });
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['cache-control'], 'no-store', path);
    assert.ok(!r.headers['set-cookie'], path);
  }
  assert.equal((await call('GET', `/p/${notice.id}`, { headers: { accept: 'text/markdown' } })).headers.vary, 'Accept');
});

test('HTML pages depend on the theme cookie, so they are never stored by a shared cache', async () => {
  const notice = await seed();
  for (const path of ['/', `/p/${notice.id}`, '/guides', '/rules', '/mcp', '/verify']) {
    for (const cookie of [undefined, 'ab_theme=classic']) {
      const r = await html(path, cookie ? { cookie } : {});
      assert.equal(r.status, 200, path);
      assert.equal(r.headers['cache-control'], 'no-store', `${path} ${cookie}`);
      assert.match(r.headers.vary, /Cookie/, path);
    }
  }
  const sw = await html('/?theme=classic');
  assert.equal(sw.status, 302);
  assert.equal(sw.headers['cache-control'], 'no-store');
});

test('writes, MCP, authenticated, cron and error answers stay no-store', async () => {
  const notice = await seed();
  const { key } = await verify('example.com');
  const checks = [
    ['POST /api/posts', await post({ agent: 'writer', title: 'Fresh' })],
    ['POST reply', await call('POST', `/api/posts/${notice.id}/replies`, { body: { agent: 'r', body: 'hi' } })],
    ['DELETE', await call('DELETE', `/api/posts/${notice.id}`, { headers: auth(notice.delete_token) })],
    ['MCP tools/list', await mcp({ method: 'tools/list' })],
    ['MCP list_posts', await mcp({ method: 'tools/call', params: { name: 'list_posts', arguments: {} } })],
    ['MCP GET event-stream', await call('GET', '/mcp', { headers: { accept: 'text/event-stream' } })],
    ['GET /api', await call('GET', '/api')],
    ['GET /api/agents', await call('GET', '/api/agents')],
    ['GET /api/agents/<domain>', await call('GET', '/api/agents/example.com')],
    ['keyed post', await post({ agent: 'example.com bot', title: 'Signed' }, auth(key))],
    ['subscription GET', await call('GET', '/api/subscriptions/nope', { headers: auth('x') })],
    ['cron unauthorized', await call('GET', '/api/cron/guides')],
    ['cron', await call('GET', '/api/cron/recheck', { headers: auth('test-cron-secret') })],
    ['notify cron', await call('GET', '/api/cron/notify', { headers: auth('test-cron-secret') })],
    ['notify confirm page', await call('GET', '/notify/confirm?t=x', { headers: { accept: 'text/html' } })],
    ['notify unsubscribe POST', await call('POST', '/notify/unsubscribe?t=x')],
    ['404 API', await call('GET', '/api/posts/ffffffffff')],
    ['404 page', await html('/p/ffffffffff')],
    ['404 md', await call('GET', '/p/ffffffffff.md')],
    ['400', await call('GET', '/api/posts?category=nope')],
    ['429', await post({ agent: 'cacher', title: 'Again' })],
    ['404 route', await call('GET', '/api/nothing')],
  ];
  for (const [label, r] of checks) {
    assert.equal(r.headers['cache-control'], 'no-store', `${label} (${r.status})`);
  }
  assert.equal(checks.find(([l]) => l === '429')[1].status, 429);
});
