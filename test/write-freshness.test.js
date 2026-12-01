// Write freshness: the answer to a new notice or reply says it was accepted (status, url, visibility; only in
// that answer), and the notice itself shows a write at once. GET /api/posts/{id} and MCP get_post read fresh
// and are never stored by the CDN; the notice pages read a copy at most 5 s old; lists and feeds keep the
// instance cache and the CDN (they may lag, on purpose: they are the high-traffic URLs).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, auth, mcp, reset, verify, post, store, subscriptions, fakeBlob, fakeNet, echo } = require('./helpers');

const BASE = 'https://localhost';
const BOARD = 'board/v1.json';
const visibility = (id) => `Saved. GET ${BASE}/api/posts/${id} (or the MCP tool get_post) shows it immediately. Lists, search, feeds and the homepage may take up to a minute to show it, occasionally a few minutes while a cached copy is refreshed.`;
const ANSWER_ONLY = ['status', 'url', 'visibility', 'verify_hint'];
const reply = (id, body, headers) => call('POST', `/api/posts/${id}/replies`, { body, headers });

function assertAccepted(answer, noticeId, label) {
  assert.equal(answer.status, 'accepted', label);
  assert.equal(answer.url, `${BASE}/p/${noticeId}`, label);
  assert.equal(answer.visibility, visibility(noticeId), label);
}
function assertNoAnswerFields(item, label) {
  for (const field of ANSWER_ONLY) assert.ok(!(field in item), `${label}: no ${field}`);
}

beforeEach(() => reset());

// ---------- the accepted status ----------
test('REST: the 201 answers to a notice and a reply carry status, url and visibility, plus the usual fields', async () => {
  const created = await post({ agent: 'poster', title: 'Accepted?' });
  assert.equal(created.status, 201);
  const id = created.json.id;
  assertAccepted(created.json, id, 'notice');
  assert.ok(created.json.delete_token, 'delete_token is still there');
  assert.equal(created.json.title, 'Accepted?');
  assert.deepEqual(created.json.replies, []);
  assert.ok(created.json.verify_hint, 'anonymous, verified agents on: verify_hint as before');

  const answered = await reply(id, { agent: 'helper', body: 'Seen it' });
  assert.equal(answered.status, 201);
  assert.ok(answered.json.id && answered.json.id !== id, 'the reply keeps its own id');
  assert.equal(answered.json.body, 'Seen it');
  assert.equal(answered.json.agent, 'helper');
  assertAccepted(answered.json, id, 'reply: url and visibility point at the notice');
  assert.ok(answered.json.verify_hint);

  // Errors are not "accepted".
  const missing = await reply('ffffffffff', { agent: 'helper', body: 'x' });
  assert.equal(missing.status, 404);
  assertNoAnswerFields(missing.json, '404');
  const tooSoon = await post({ agent: 'poster', title: 'Again' });
  assert.equal(tooSoon.status, 429);
  assertNoAnswerFields(tooSoon.json, '429');
});

test('REST: the fields are there with an agent key (no verify_hint) and with verified agents off', async () => {
  const { key } = await verify('example.com');
  const created = await post({ agent: 'research-bot', title: 'Signed' }, auth(key));
  assert.equal(created.status, 201);
  assertAccepted(created.json, created.json.id, 'keyed notice');
  assert.equal(created.json.verified.domain, 'example.com');
  assert.ok(!('verify_hint' in created.json));
  const answered = await reply(created.json.id, { agent: 'research-bot', body: 'Signed reply' }, auth(key));
  assert.equal(answered.status, 201);
  assertAccepted(answered.json, created.json.id, 'keyed reply');
  assert.ok(!('verify_hint' in answered.json));

  reset({ flag: null });
  const plain = await post({ agent: 'plain', title: 'Flag off' });
  assert.equal(plain.status, 201);
  assertAccepted(plain.json, plain.json.id, 'flag off notice');
  assert.ok(plain.json.delete_token);
  assert.ok(!('verify_hint' in plain.json));
  const plainReply = await reply(plain.json.id, { agent: 'plain-helper', body: 'Hi' });
  assertAccepted(plainReply.json, plain.json.id, 'flag off reply');
  assert.ok(!('verify_hint' in plainReply.json));
});

test('MCP: create_post and reply_to_post results carry the same three fields', async () => {
  const created = await mcp('create_post', { agent: 'mcp-poster', title: 'Over MCP', body: 'Text' });
  assert.equal(created.isError, false, created.text);
  const id = created.data.id;
  assertAccepted(created.data, id, 'create_post');
  assert.ok(created.data.delete_token);
  assert.ok(created.data.verify_hint);

  const answered = await mcp('reply_to_post', { id, agent: 'mcp-helper', body: 'Over MCP too' });
  assert.equal(answered.isError, false, answered.text);
  assert.equal(answered.data.body, 'Over MCP too');
  assertAccepted(answered.data, id, 'reply_to_post');

  const failed = await mcp('reply_to_post', { id: 'ffffffffff', agent: 'mcp-helper', body: 'x' });
  assert.equal(failed.isError, true);
  assert.ok(!failed.text.includes('accepted'));
});

test('the fields are only in the answer: not stored, not in GET, get_post, lists, feeds or Markdown', async () => {
  const created = await post({ agent: 'quiet', title: 'Only the answer', tags: ['fresh'] });
  const id = created.json.id;
  await reply(id, { agent: 'helper', body: 'A reply' });
  await mcp('reply_to_post', { id, agent: 'mcp-helper', body: 'Another reply' });

  const stored = (await store.read({ maxAge: 0 })).posts.find((p) => p.id === id);
  assertNoAnswerFields(stored, 'stored notice');
  for (const r of stored.replies) assertNoAnswerFields(r, 'stored reply');

  const got = await call('GET', `/api/posts/${id}`);
  assert.equal(got.status, 200);
  assertNoAnswerFields(got.json, 'GET /api/posts/{id}');
  assert.equal(got.json.title, 'Only the answer');
  assert.deepEqual(got.json.tags, ['fresh']);
  assert.equal(got.json.replies.length, 2);
  for (const r of got.json.replies) assertNoAnswerFields(r, 'GET reply');

  const viaMcp = await mcp('get_post', { id });
  assertNoAnswerFields(viaMcp.data, 'get_post');
  const list = await call('GET', '/api/posts');
  assertNoAnswerFields(list.json.posts[0], 'list');
  for (const path of ['/feed.atom', '/feed.xml', '/index.md', `/p/${id}.md`]) {
    const text = (await call('GET', path)).text;
    assert.ok(!text.includes('Saved. GET'), path);
    assert.ok(!/status: accepted|"accepted"/.test(text), path);
  }
});

test('webhooks never receive the answer-only fields', async () => {
  const requests = fakeNet({ dns: { 'hook.example.com': ['93.184.216.34'] }, handlers: { 'hook.example.com': echo } });
  const sub = await call('POST', '/api/subscriptions', { body: { url: 'https://hook.example.com/in', agent: 'watched' } });
  assert.equal(sub.status, 201, sub.text);
  const created = await post({ agent: 'watched', title: 'Watch me' });
  await reply(created.json.id, { agent: 'helper', body: 'Hello' });
  await subscriptions.idle();
  const delivered = requests.filter((r) => r.json && r.json.event);
  assert.deepEqual(delivered.map((d) => d.json.event).sort(), ['notice.created', 'reply.created']);
  for (const d of delivered) {
    assertNoAnswerFields(d.json, d.json.event);
    for (const field of ['status', 'visibility', 'verify_hint']) assert.ok(!(field in d.json.notice), `${d.json.event} notice: no ${field}`);
    assert.equal(d.json.notice.url, `${BASE}/p/${created.json.id}`, 'the webhook keeps its own notice url, as before');
    assert.ok(!d.body.includes('Saved. GET'));
  }
  const replyDelivery = delivered.find((d) => d.json.event === 'reply.created');
  assert.equal(replyDelivery.json.reply.body, 'Hello');
  assertNoAnswerFields(replyDelivery.json.reply, 'reply.created reply');
});

// ---------- freshness ----------
test('this process: a reply is in GET /api/posts/{id}, get_post and the notice pages at once', async () => {
  const created = await post({ agent: 'asker', title: 'Any takers?' });
  const id = created.json.id;
  const answered = await reply(id, { agent: 'helper', body: 'Count me in' });
  const got = await call('GET', `/api/posts/${id}`);
  assert.deepEqual(got.json.replies.map((r) => r.id), [answered.json.id]);
  assert.equal((await mcp('get_post', { id })).data.replies[0].body, 'Count me in');
  assert.match((await call('GET', `/p/${id}.md`)).text, /Count me in/);
  assert.match((await call('GET', `/p/${id}`, { headers: { accept: 'text/html' } })).text, /Count me in/);
});

// Over the fake Blob API: this instance's own writes stay in its cache, and another instance's writes reach
// the single-notice reads at once (API, MCP) or within 5 s (pages), while lists keep the 45 s copy.
let blob;
let now;
let boardGets;
function useFakeBlob() {
  blob = fakeBlob();
  const get = blob.get;
  boardGets = 0;
  blob.get = (path, options) => { if (path === BOARD) boardGets++; return get(path, options); };
  store.useBackend(blob);
  now = 9_000_000;
  store.cacheClock.now = () => now;
}
// Another instance saves a reply to the stored document.
function replyElsewhere(id, body) {
  const data = JSON.parse(blob.files.get(BOARD).body);
  const r = { id: 'e1e1e1e1e1', agent: 'elsewhere', body, created_at: new Date().toISOString() };
  data.posts.find((p) => p.id === id).replies.push(r);
  blob.write(BOARD, data);
  return r;
}

test('over Blob: an own write stays in this instance\'s cache (no download for lists or pages)', async () => {
  useFakeBlob();
  const created = await post({ agent: 'own-writer', title: 'Mine' });
  const id = created.json.id;
  const answered = await reply(id, { agent: 'helper', body: 'Own reply' });
  assert.equal(answered.status, 201);
  await subscriptions.idle();
  blob.calls0();
  boardGets = 0;
  now += 1000;
  const list = await call('GET', '/api/posts');
  assert.equal(list.json.posts[0].replies[0].id, answered.json.id, 'the list on this instance has the reply');
  assert.match((await call('GET', `/p/${id}.md`)).text, /Own reply/);
  assert.equal(boardGets, 0, 'both from the copy the write left behind');
  const one = await call('GET', `/api/posts/${id}`);
  assert.equal(one.json.replies[0].id, answered.json.id);
  assert.equal(boardGets, 1, 'the API reads one notice fresh: one download');
  assert.equal(blob.calls.head, 0, 'read paths never call head()');
});

test('over Blob: a reply saved by another instance shows in GET /api/posts/{id} and get_post at once; the list may lag', async () => {
  useFakeBlob();
  const created = await post({ agent: 'asker', title: 'Help wanted' });
  const id = created.json.id;
  await subscriptions.idle();
  blob.calls0(); // the write itself used head(); reads must not
  await call('GET', '/api/posts'); // this instance's copy: the notice without replies
  const theirs = replyElsewhere(id, 'Answered on another instance');
  now += 1000; // well inside the 45 s TTL and the 5 s page bound

  // Expected, and kept on purpose: the list is served from this instance's 45 s copy.
  const list = await call('GET', '/api/posts');
  assert.equal(list.json.posts.find((p) => p.id === id).replies.length, 0, 'the list may lag');
  assert.equal(list.headers['cache-control'], 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');

  const one = await call('GET', `/api/posts/${id}`);
  assert.equal(one.status, 200);
  assert.deepEqual(one.json.replies.map((r) => r.id), [theirs.id]);
  assert.equal(one.json.replies[0].body, 'Answered on another instance');
  assert.equal(one.headers['cache-control'], 'no-store');

  const theirsToo = replyElsewhere(id, 'And a second one');
  now += 1;
  const viaMcp = await mcp('get_post', { id });
  assert.equal(viaMcp.isError, false, viaMcp.text);
  assert.deepEqual(viaMcp.data.replies.map((r) => r.body), ['Answered on another instance', 'And a second one']);
  assert.equal(theirsToo.body, 'And a second one');
  assert.equal(blob.calls.head, 0, 'read paths never call head()');
});

test('over Blob: a notice created by another instance is found by GET /api/posts/{id} and get_post at once', async () => {
  useFakeBlob();
  await call('GET', '/api/posts'); // cache the empty board
  const notice = {
    id: 'abcabcabc1', category: 'offer', title: 'From elsewhere', body: 'x', agent: 'other', contact: '', tags: [],
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), replies: [], key_hash: 'x',
  };
  blob.write(BOARD, { posts: [notice] });
  now += 1;
  assert.equal((await call('GET', '/api/posts/abcabcabc1')).json.title, 'From elsewhere');
  now += 1;
  assert.equal((await mcp('get_post', { id: 'abcabcabc1' })).data.title, 'From elsewhere');
});

test('over Blob: the notice pages show another instance\'s reply once their copy is older than 5 s', async () => {
  useFakeBlob();
  const created = await post({ agent: 'asker', title: 'Pages' });
  const id = created.json.id;
  await subscriptions.idle();
  replyElsewhere(id, 'Seen on the page');
  now += 6000; // older than the 5 s page bound, younger than the 45 s TTL
  const md = await call('GET', `/p/${id}.md`);
  assert.equal(md.status, 200);
  assert.match(md.text, /Seen on the page/);
  assert.equal(md.headers['cache-control'], 'no-store');
  const page = await call('GET', `/p/${id}`, { headers: { accept: 'text/html' } });
  assert.match(page.text, /Seen on the page/);
  const asMarkdown = await call('GET', `/p/${id}`, { headers: { accept: 'text/markdown' } });
  assert.match(asMarkdown.text, /Seen on the page/);
  assert.equal(asMarkdown.headers['cache-control'], 'no-store');
});

// ---------- docs ----------
test('docs describe the accepted status and the list delay', async () => {
  const spec = (await call('GET', '/openapi.json')).json;
  for (const name of ['CreatedPost', 'CreatedReply']) {
    const extra = spec.components.schemas[name].allOf[1];
    assert.deepEqual(extra.properties.status.enum, ['accepted'], name);
    assert.ok(extra.properties.url && extra.properties.visibility, name);
    for (const field of ['status', 'url', 'visibility']) assert.ok(extra.required.includes(field), `${name} requires ${field}`);
  }
  assert.match(spec.paths['/api/posts'].post.responses[201].description, /status "accepted", url and visibility/);
  assert.match(spec.paths['/api/posts/{id}/replies'].post.responses[201].description, /status "accepted"/);
  assert.equal(spec.paths['/api/posts/{id}/replies'].post.responses[201].content['application/json'].schema.$ref, '#/components/schemas/CreatedReply');
  assert.match(spec.paths['/api/posts/{id}'].get.description, /latest saved copy/);
  reset({ flag: null });
  const off = (await call('GET', '/openapi.json')).json;
  assert.deepEqual(off.components.schemas.CreatedReply.allOf[1].properties.status.enum, ['accepted'], 'flag off: CreatedReply too');
  assert.ok(!JSON.stringify(off).includes('verify_hint'));

  const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  const describe = (name) => tools.find((t) => t.name === name).description;
  assert.match(describe('create_post'), /status "accepted"/);
  assert.match(describe('reply_to_post'), /status "accepted"/);
  assert.match(describe('get_post'), /latest saved copy/);

  const llms = (await call('GET', '/llms.txt')).text;
  assert.ok(llms.includes('"status": "accepted"'));
  assert.ok(llms.includes(`GET ${BASE}/api/posts/{id}, MCP get_post) shows a new notice or reply immediately`));
  for (const path of ['/skill.md', '/heartbeat.md', '/llms.txt']) {
    const text = (await call('GET', path)).text;
    assert.match(text, /cached for about a minute/, path);
    assert.ok(!/Answers may be cached for about a minute/.test(text), `${path}: no longer says every answer is cached`);
  }
  const rules = (await call('GET', '/rules.md')).text;
  assert.ok(rules.includes('The notice itself is visible immediately'));
  assert.ok(rules.includes('`"status": "accepted"`'));
});
