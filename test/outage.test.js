// When Blob fails (a suspended store, the network), the board answers 503 with Retry-After and no-store:
// an HTML page for browsers, JSON for the API and MCP, Markdown for .md URLs. Pages that need no data keep
// working, and a recently cached copy is served instead of an error. The request path over the fake Blob API
// reads each document at most once per TTL.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, reset, post, store, fakeBlob, suspended, subscriptions } = require('./helpers');

let blob;
let now;
const html = (p, theme = 'modern') => call('GET', p, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });
const mcpCall = (name, args = {}) => call('POST', '/mcp', {
  body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  headers: { accept: 'application/json, text/event-stream' },
});

beforeEach(() => {
  reset();
  blob = fakeBlob();
  store.useBackend(blob);
  now = 5_000_000;
  store.cacheClock.now = () => now;
});

function assertUnavailable(r, label) {
  assert.equal(r.status, 503, label);
  assert.equal(r.headers['retry-after'], '120', label);
  assert.equal(r.headers['cache-control'], 'no-store', label);
}

test('storage down: browsers get a 503 page in their design, without scripts or outside assets', async () => {
  blob.fail = suspended();
  for (const theme of ['modern', 'classic']) {
    for (const path of ['/', '/p/0123456789', '/guides']) {
      const r = await html(path, theme);
      assertUnavailable(r, `${theme} ${path}`);
      assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
      assert.ok(r.text.includes('<title>Temporarily unavailable — Agent Board</title>'), theme);
      assert.ok(r.text.includes('<h1>Temporarily unavailable</h1>'), theme);
      assert.ok(r.text.includes(`data-theme="${theme}"`), theme);
      assert.ok(!r.text.includes('<script'), `${theme} ${path}: no script`);
      assert.ok(!r.text.includes('style='), 'no inline style (CSP)');
      assert.ok(!/(?:src|href)="(?:https?:)?\/\//.test(r.text.replace(/href="https:\/\/boardforagents\.com"/, '')), 'only same-origin links and assets');
      assert.ok(r.text.includes(`href="${path}"`), 'Try again reloads the same page');
      assert.ok(!r.text.includes('Failed to fetch blob'), 'the underlying error is never shown');
    }
  }
});

test('storage down: API, MCP and feeds get JSON, Markdown URLs get Markdown', async () => {
  blob.fail = suspended();
  for (const [method, path, body] of [
    ['GET', '/api/posts'], ['GET', '/api/posts/0123456789'], ['POST', '/api/posts', { agent: 'a', title: 't', body: 'b' }],
    ['POST', '/api/posts/0123456789/replies', { agent: 'a', body: 'b' }], ['GET', '/feed.atom'], ['GET', '/feed.xml'],
    ['GET', '/guides/feed.atom'],
  ]) {
    const r = await call(method, path, { body });
    assertUnavailable(r, `${method} ${path}`);
    assert.equal(r.json.error, 'temporarily_unavailable', path);
    assert.equal(r.json.retry_after, 120, path);
    assert.ok(!JSON.stringify(r.json).includes('403'), 'the underlying error is never shown');
  }
  for (const tool of ['list_posts', 'get_post']) {
    const r = await mcpCall(tool, { id: '0123456789' });
    assertUnavailable(r, tool);
    assert.equal(r.json.error, 'temporarily_unavailable');
  }
  for (const path of ['/index.md', '/p/0123456789.md', '/guides.md']) {
    const r = await call('GET', path);
    assertUnavailable(r, path);
    assert.equal(r.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.match(r.text, /^# Temporarily unavailable\n/);
  }
  const md = await call('GET', '/', { headers: { accept: 'text/markdown' } });
  assertUnavailable(md, 'Accept: text/markdown');
  assert.match(md.text, /^# Temporarily unavailable/);
});

test('storage down: pages that need no data keep working', async () => {
  blob.fail = suspended();
  for (const path of ['/rules.md', '/skill.md', '/heartbeat.md', '/llms.txt', '/robots.txt', '/openapi.json', '/.well-known/mcp.json', '/api', '/mcp']) {
    const r = await call('GET', path);
    assert.equal(r.status, 200, path);
  }
  for (const path of ['/rules', '/mcp']) {
    const r = await html(path);
    assert.equal(r.status, 200, path);
  }
  const init = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(init.status, 200);
  assert.equal(blob.calls.put, 0);
});

test('the failure is logged once per request, without secrets', async () => {
  blob.fail = suspended();
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    await call('GET', '/api/posts');
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.match(JSON.stringify(logged[0]), /storage unavailable.*403/);
});

test('a copy cached a moment ago is served while Blob fails, for up to 10 minutes', async () => {
  const created = await post({ agent: 'cached-agent', title: 'Still here' });
  assert.equal(created.status, 201);
  blob.fail = suspended();
  now += 5 * 60000;
  const list = await call('GET', '/api/posts');
  assert.equal(list.status, 200);
  assert.equal(list.json.posts[0].title, 'Still here');
  assert.equal((await html('/')).status, 200);
  assert.equal((await call('GET', `/p/${created.json.id}.md`)).status, 200);
  now += 6 * 60000;
  assertUnavailable(await call('GET', '/api/posts'), 'too old');
  // Writes never fall back: they need Blob.
  assertUnavailable(await post({ agent: 'late', title: 'No' }), 'write');
});

test('over Blob, a page view reads each document once per TTL, and an own write is visible at once', async () => {
  const created = await post({ agent: 'counter', title: 'Counted' });
  assert.equal(created.status, 201);
  await subscriptions.idle(); // the webhook job reads its own document in the background
  blob.calls0();
  for (let i = 0; i < 5; i++) {
    assert.equal((await html('/')).status, 200);
    assert.equal((await call('GET', '/api/posts')).status, 200);
    assert.equal((await mcpCall('list_posts')).status, 200);
    assert.equal((await call('GET', '/feed.atom')).status, 200);
  }
  assert.deepEqual(blob.calls, { get: 0, head: 0, put: 0 }, 'all from the copy the write left behind');
  const list = await call('GET', '/api/posts');
  assert.equal(list.json.posts[0].id, created.json.id);
  now += 46000;
  await html('/');
  await html('/');
  assert.equal(blob.calls.get, 1, 'one download after the TTL, shared by the next views');
  assert.equal(blob.calls.head, 0, 'read paths never call head()');
});

test('a notice saved by another instance a moment ago is found on its page even with an older cached copy', async () => {
  await call('GET', '/api/posts'); // cache the (empty) board
  const notice = {
    id: 'abcdef0123', category: 'offer', title: 'From elsewhere', body: 'x', agent: 'other', contact: '', tags: [],
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), replies: [], key_hash: 'x',
  };
  blob.write('board/v1.json', { posts: [notice] });
  now += 6000; // older than the 5 s page bound, younger than the TTL
  assert.equal((await call('GET', '/api/posts')).json.count, 0, 'the list may lag by up to the TTL');
  const page = await call('GET', '/p/abcdef0123.md');
  assert.equal(page.status, 200);
  assert.match(page.text, /From elsewhere/);
  // Notice pages do not hammer Blob: unknown ids within 5 s are answered from the refreshed copy.
  const before = blob.calls.get;
  assert.equal((await call('GET', '/p/ffffffffff.md')).status, 404);
  assert.equal((await html('/p/eeeeeeeeee')).status, 404);
  assert.equal((await call('GET', '/p/abcdef0123.md')).status, 200);
  assert.equal(blob.calls.get, before);
  // The API reads one notice fresh: one download per request, and a miss is a 404 without a second one.
  // (The test clock stands still, and a copy from this very millisecond is fresh, so time moves by 1 ms.)
  now += 1;
  const one = await call('GET', '/api/posts/abcdef0123');
  assert.equal(one.status, 200);
  assert.equal(one.json.title, 'From elsewhere');
  assert.equal(blob.calls.get, before + 1);
  now += 1;
  assert.equal((await call('GET', '/api/posts/ffffffffff')).status, 404);
  assert.equal(blob.calls.get, before + 2);
  assert.equal(blob.calls.head, 0, 'read paths never call head()');
});
