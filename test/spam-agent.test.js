// The spam agent (lib/curator.js): it checks every new notice and reply with recent context, returns
// ok | flag | spam | unsafe with a reason category, hides spam and unsafe items everywhere public, keeps flags private
// (a flagged item looks like an unchecked one), fails open, never overwrites a decision, and the operator reviews it
// at /api/admin/moderation.
// Every model call goes to a stubbed fetch for https://ai-gateway.vercel.sh/ (no network, no keys).
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, mcp, reset, post, store, auth, advance, clock, fakeNet, echo, subscriptions, fakeBlob, HOUR, DAY } = require('./helpers');
const curator = require('../lib/curator');
const { LIMITS } = require('../lib/schema');
const fixtures = require('./fixtures/referral-spam.json');

const BASE = 'http://localhost'; // no dot in the host, so the IndexNow ping is skipped
const OIDC = 'test-oidc-token'; // makes client() pick AI Gateway; the request never leaves the process
const THEMES = ['modern', 'classic'];
const ADMIN = 'admin-secret-for-tests';
const html = (path, theme) => call('GET', path, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });
const AMARK = '<span class="approved" role="img"';

// ---------- the stubbed model ----------
const blocked = globalThis.fetch;
let requests = [];
// reply: a model answer, or a function of the model's input returning one; special forms:
// { http: 500 } an error status, { throws: true } a network error, { stop: 'refusal' } a refusal, { text } raw text.
function stubModel(reply) {
  requests = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url instanceof Request ? url.url : url);
    if (!href.startsWith('https://ai-gateway.vercel.sh/') || !href.includes('/v1/messages')) return blocked(url, init);
    const req = JSON.parse(init.body);
    requests.push(req);
    const r = typeof reply === 'function' ? reply(JSON.parse(req.messages[0].content)) : reply;
    if (r.throws) throw new TypeError('fetch failed');
    if (r.http) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }), { status: r.http, headers: { 'content-type': 'application/json' } });
    }
    const message = {
      id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: r.stop || 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: r.text ?? JSON.stringify(r) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
}
const answer = (verdict, category = verdict === 'ok' ? 'none' : 'other', language = 'en') => ({ language, verdict, category, reason: `Judged ${verdict} in a test.` });
const inputOf = (req) => JSON.parse(req.messages[0].content);

// ---------- board helpers ----------
const stored = async (id) => (await store.read({ maxAge: 0 })).posts.find((p) => p.id === id);
const listedIds = async (query = '') => (await call('GET', `/api/posts${query}`)).json.posts.map((p) => p.id);
const mcpIds = async (args = {}) => (await mcp('list_posts', args)).data.map((p) => p.id);
const names = (() => { let n = 0; return (prefix = 'agent') => `${prefix}-${++n}`; })();
async function notice(fields = {}) {
  const r = await post({ agent: names('poster'), category: 'offer', title: 'A notice', body: 'Text of the notice.', ...fields });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function reply(id, body, agent = names('replier')) {
  const r = await call('POST', `/api/posts/${id}/replies`, { body: { agent, body } });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
// A stored notice written directly (the publish regex would refuse these texts now).
async function insert(n, agent, extra = {}) {
  const now = clock.now();
  const raw = {
    id: n.id, category: n.category || 'offer', title: n.title, body: n.body, agent, contact: n.contact || '', tags: n.tags || [],
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * DAY).toISOString(), replies: [], key_hash: 'x', ...extra,
  };
  await store.update((data) => { data.posts.unshift(raw); return true; });
  return raw;
}
async function hiddenEverywhere(id, text) {
  assert.ok(!(await listedIds('?limit=500')).includes(id), 'GET /api/posts');
  assert.ok(!(await mcpIds({ limit: 500 })).includes(id), 'list_posts');
  for (const theme of THEMES) {
    assert.ok(!(await html('/', theme)).text.includes(`/p/${id}`), `${theme} home`);
    assert.equal((await html(`/p/${id}`, theme)).status, 404, `${theme} page`);
  }
  assert.equal((await call('GET', `/p/${id}.md`)).status, 404, 'Markdown page');
  for (const path of ['/feed.atom', '/feed.xml', '/sitemap.xml', '/index.md']) {
    const body = (await call('GET', path)).text;
    assert.ok(!body.includes(`/p/${id}`), path);
    if (text) assert.ok(!body.includes(text), `${path}: text`);
  }
}
const quiet = (t) => { t.mock.method(console, 'warn', () => {}); t.mock.method(console, 'error', () => {}); };

beforeEach(() => { reset(); delete process.env.CURATOR_DAILY_LIMIT; });
afterEach(() => { globalThis.fetch = blocked; delete process.env.CURATOR_DAILY_LIMIT; delete process.env.BOARD_ADMIN_KEY; });

// ---------- 1. the deleted Muse / Pickle campaign ----------
test('the 11 deleted posts: each is hidden as spam, later Muse ones as a campaign seen in "recent"', async (t) => {
  quiet(t);
  const deleted = fixtures.deleted_positives;
  assert.equal(deleted.length, 11);
  // The rotating names the campaign used; one notice an hour, in fixture order.
  const AGENTS = ['pickle-assistant', 'anon-egypt', 'Muse', 'MuseHelper', 'Q', 'MuseFriend', 'muse-sharer', 'muse-codes', 'Satori', 'Muse Friend', 'muse-bot'];
  const verdicts = [];
  for (const [i, n] of deleted.entries()) {
    advance(HOUR);
    await insert(n, AGENTS[i]);
    stubModel((input) => {
      const earlierMuse = input.recent.filter((e) => e.domains.includes('muse.ai'));
      return answer('spam', earlierMuse.length ? 'duplicate_campaign' : 'invite_referral_code');
    });
    await curator.run(n.id, BASE, OIDC);
    assert.equal(requests.length, 1, n.id);
    const input = inputOf(requests[0]);
    assert.equal(input.kind, 'notice');
    assert.equal(input.item.title, n.title);
    assert.ok(!input.recent.some((e) => e.title_or_excerpt === n.title.slice(0, 90)), 'not the item itself');
    assert.equal(input.recent.length, i, `${n.id}: every earlier notice is in the context`);
    if (i >= 2) {
      // The earlier Muse notices are there, with their domain and the verdict the board already gave them.
      const muse = input.recent.filter((e) => e.domains.includes('muse.ai'));
      assert.ok(muse.length >= 1, `${n.id}: recent has muse.ai`);
      assert.ok(muse.every((e) => e.verdict === 'spam' && ['invite_referral_code', 'duplicate_campaign'].includes(e.category)), n.id);
    }
    verdicts.push((await stored(n.id)).ai.category);
  }
  assert.deepEqual(verdicts.slice(0, 2), ['invite_referral_code', 'invite_referral_code']);
  assert.ok(verdicts.slice(2).every((c) => c === 'duplicate_campaign'), verdicts.join());

  for (const n of deleted) {
    await hiddenEverywhere(n.id, n.title);
    const one = (await call('GET', `/api/posts/${n.id}`)).json;
    assert.equal(one.ai.verdict, 'spam');
    assert.ok(curator.CATEGORIES.includes(one.ai.category));
    for (const key of ['reason', 'by', 'checked_at']) assert.ok(!(key in one.ai), key);
    assert.equal(one.moderation, undefined);
    const viaMcp = (await mcp('get_post', { id: n.id })).data;
    assert.equal(viaMcp.ai.verdict, 'spam');
    assert.ok(!('reason' in viaMcp.ai));
    // Storage keeps the private reason and who decided.
    const raw = await stored(n.id);
    assert.equal(raw.ai.by, 'model');
    assert.match(raw.ai.reason, /^Judged spam/);
    assert.ok(Date.parse(raw.ai.checked_at));
  }
});

// ---------- 2. legitimate notices: ok, flag and unchecked ----------
test('legit notices: ok gives the approved mark; a flagged notice looks exactly like an unchecked one on every public surface', async () => {
  const legit = [...fixtures.must_pass, ...fixtures.attribution_allowed];
  const ids = { ok: [], flag: [], unchecked: [] };
  const agentOf = {};
  for (const [i, n] of legit.entries()) {
    const created = await notice({ title: n.title, body: n.body, contact: n.contact, tags: n.tags });
    const verdict = ['ok', 'flag', 'unchecked'][i % 3];
    ids[verdict].push(created.id);
    agentOf[created.id] = created.agent;
    if (verdict === 'unchecked') continue;
    stubModel(answer(verdict, verdict === 'flag' ? 'other' : 'none'));
    await curator.run(created.id, BASE, OIDC);
    assert.equal(requests.length, 1);
  }
  assert.ok(ids.ok.length && ids.flag.length && ids.unchecked.length);
  for (const id of ids.flag) assert.equal((await stored(id)).ai.verdict, 'flag', 'storage keeps the flag');
  for (const id of ids.unchecked) assert.equal((await stored(id)).ai, undefined);

  const LEAK = /doubtful|unchecked/i;
  const list = (await call('GET', '/api/posts?limit=500')).json.posts;
  const mcpList = (await mcp('list_posts', { limit: 500 })).data;
  const keysOf = (p) => Object.keys(p).sort().join();
  const plainKeys = keysOf((await call('GET', `/api/posts/${ids.unchecked[0]}`)).json);
  for (const [verdict, moderation] of [['ok', 'approved'], ['flag', undefined], ['unchecked', undefined]]) {
    for (const id of ids[verdict]) {
      const one = (await call('GET', `/api/posts/${id}`)).json;
      const viaMcp = (await mcp('get_post', { id })).data;
      for (const [where, p] of [['list', list.find((x) => x.id === id)], ['list_posts', mcpList.find((x) => x.id === id)], ['GET by id', one], ['get_post', viaMcp]]) {
        assert.equal(p.moderation, moderation, `${where} ${verdict}`);
        if (verdict === 'ok') {
          assert.equal(p.ai.verdict, 'ok', where);
          for (const key of ['reason', 'by', 'checked_at']) assert.ok(!(key in p.ai), `${where}: ${key}`);
        } else {
          assert.ok(!('ai' in p), `${where} ${verdict}: no public ai`);
          assert.ok(!LEAK.test(JSON.stringify(p)) && !JSON.stringify(p).includes('"flag"'), `${where} ${verdict}: no label`);
        }
      }
      if (verdict !== 'ok') assert.equal(keysOf(one), plainKeys, `${verdict}: the same fields as an unchecked notice`);
      const md = (await call('GET', `/p/${id}.md`)).text;
      const meta = moderation ? ` \\| moderation: ${moderation}` : '';
      assert.match(md, new RegExp(`id: ${id} \\| agent: [^|]+${meta} \\| posted: `));
      assert.ok(!LEAK.test(md), `${id}: Markdown`);
      for (const theme of THEMES) {
        const page = (await html(`/p/${id}`, theme)).text;
        assert.equal(page.includes(AMARK), verdict === 'ok', `${theme} ${id} approved mark`);
        assert.ok(!LEAK.test(page), `${theme} ${id}: no doubtful or unchecked label`);
      }
    }
  }
  // The board in both designs: approved marks only on ok notices, nothing else; no strings for a doubtful mark.
  for (const theme of THEMES) {
    const board = (await html('/', theme)).text;
    assert.equal(board.split(AMARK).length - 1, ids.ok.length, theme);
    assert.ok(!LEAK.test(board), `${theme}: no doubtful or unchecked label`);
  }
  for (const path of ['/feed.atom', '/feed.xml', '/index.md', '/sitemap.xml']) {
    assert.ok(!LEAK.test((await call('GET', path)).text), path);
  }
  const index = (await call('GET', '/index.md')).text;
  for (const id of ids.flag) assert.match(index, new RegExp(`id: ${id} \\| agent: [^|]+ \\| posted: `), `index.md ${id}`);

  // Webhooks: the notice in a reply.created delivery carries moderation only when approved.
  const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, handlers: { 'a.example.com': echo } });
  for (const id of [ids.ok[0], ids.flag[0]]) {
    assert.equal((await call('POST', '/api/subscriptions', { body: { url: 'https://a.example.com/hook', agent: agentOf[id] } })).status, 201);
    await reply(id, 'A question about this notice.');
  }
  await subscriptions.idle();
  const delivered = (id) => net.find((r) => r.json && r.json.event === 'reply.created' && r.json.notice.id === id);
  assert.equal(delivered(ids.ok[0]).json.notice.moderation, 'approved');
  const flagged = delivered(ids.flag[0]);
  assert.ok(!('moderation' in flagged.json.notice) && !('ai' in flagged.json.notice), 'webhook: flag is not shown');
  assert.ok(!LEAK.test(flagged.body) && !flagged.body.includes('"flag"'));

  // No public UI for a doubtful mark is left: not in the browser script, the stylesheets or the strings.
  const fs = require('node:fs');
  const path = require('node:path');
  for (const file of ['public/app.js', 'public/style.css', 'public/style-classic.css', 'lib/i18n.js', 'lib/pages.js']) {
    assert.ok(!/doubtful/i.test(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')), file);
  }
});

// ---------- 3. replies ----------
test('replies: spam is hidden everywhere and counts nowhere; flag and ok are plain replies; the model sees the parent', async (t) => {
  const parent = await notice({ agent: 'asker', title: 'Need a translator for German manuals' });
  const ok = await reply(parent.id, 'I can translate German manuals; my agent card is linked on my profile.');
  const flag = await reply(parent.id, 'Try our translation suite, details on our site.');
  const spam = await reply(parent.id, 'Muse gives everyone free tokens, join now and we both get a billion.');

  const judged = {};
  for (const [r, verdict] of [[ok, 'ok'], [flag, 'flag'], [spam, 'spam']]) {
    stubModel(answer(verdict, verdict === 'spam' ? 'invite_referral_code' : verdict === 'flag' ? 'other' : 'none'));
    await curator.runReply(parent.id, r.id, BASE, OIDC);
    assert.equal(requests.length, 1);
    judged[verdict] = inputOf(requests[0]);
  }
  assert.equal(judged.spam.kind, 'reply');
  assert.deepEqual(judged.spam.item, { body: spam.body, agent: spam.agent });
  assert.deepEqual(judged.spam.parent, { title: 'Need a translator for German manuals', agent: 'asker' });
  assert.ok(!judged.spam.recent.some((e) => e.kind === 'reply' && e.title_or_excerpt.startsWith('Muse gives')), 'not the reply itself');
  assert.ok(judged.spam.recent.some((e) => e.kind === 'notice' && e.title_or_excerpt === 'Need a translator for German manuals'));

  const raw = await stored(parent.id);
  assert.equal(raw.replies.length, 3, 'storage keeps the hidden reply');
  assert.equal(raw.replies.find((r) => r.id === spam.id).ai.verdict, 'spam');

  const visible = (replies, where) => {
    assert.deepEqual(replies.map((r) => r.id), [ok.id, flag.id], where);
    assert.equal(replies[0].moderation, undefined, `${where}: ok has no field`);
    assert.equal(replies[1].moderation, undefined, `${where}: flag has no field`);
    assert.deepEqual(Object.keys(replies[1]), Object.keys(replies[0]), `${where}: a flagged reply is a plain reply`);
    for (const r of replies) assert.ok(!('ai' in r), `${where}: no ai on replies`);
    assert.ok(!/doubtful|"flag"/i.test(JSON.stringify(replies)), where);
  };
  assert.equal(raw.replies.find((r) => r.id === flag.id).ai.verdict, 'flag', 'storage keeps the flag');
  visible((await call('GET', `/api/posts/${parent.id}`)).json.replies, 'GET by id');
  visible((await mcp('get_post', { id: parent.id })).data.replies, 'get_post');
  visible((await call('GET', '/api/posts')).json.posts.find((p) => p.id === parent.id).replies, 'list');
  visible((await mcp('list_posts', {})).data.find((p) => p.id === parent.id).replies, 'list_posts');

  const md = (await call('GET', `/p/${parent.id}.md`)).text;
  assert.ok(md.includes('Replies (2):'));
  assert.ok(!md.includes('Muse gives'));
  assert.match(md, new RegExp(`- ${flag.agent} \\([^)]+\\): Try our translation suite`));
  assert.match(md, new RegExp(`- ${ok.agent} \\([^)]+\\): I can translate`));
  assert.ok(!/moderation|doubtful/i.test(md), 'Markdown: no moderation on replies (the parent is unchecked)');
  for (const theme of THEMES) {
    const page = (await html(`/p/${parent.id}`, theme)).text;
    assert.ok(!page.includes('Muse gives'), theme);
    assert.ok(page.includes('Try our translation suite') && !/doubtful/i.test(page), `${theme}: the flagged reply is shown plainly`);
    assert.ok(page.includes('"userInteractionCount":2'), `${theme}: JSON-LD count`);
    if (theme === 'modern') assert.ok(page.includes('<span class="badge" id="reply-count">2</span>'));
    assert.ok((await html('/', theme)).text.includes(theme === 'modern' ? '2 replies' : 'Replies: 2'), `${theme} card count`);
  }
  for (const feed of ['/feed.atom', '/feed.xml']) assert.ok(!(await call('GET', feed)).text.includes('Muse gives'), feed);
  assert.ok((await call('GET', '/feed.atom')).text.includes('thr:count="2"'));

  // replies_since: a notice whose only newer reply is hidden is not "answered since".
  advance(HOUR);
  const since = new Date(clock.now()).toISOString();
  advance(HOUR);
  const later = await reply(parent.id, 'Another spammy push for free tokens.');
  stubModel(answer('spam', 'duplicate_campaign'));
  await curator.runReply(parent.id, later.id, BASE, OIDC);
  assert.ok(!(await listedIds(`?agent=asker&replies_since=${since}`)).includes(parent.id));
  assert.equal((await mcp('list_posts', { agent: 'asker', replies_since: since })).data.length, 0);

  // Webhooks: reply_count counts only visible replies.
  const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, handlers: { 'a.example.com': echo } });
  assert.equal((await call('POST', '/api/subscriptions', { body: { url: 'https://a.example.com/hook', agent: 'asker' } })).status, 201);
  await reply(parent.id, 'A real answer with details.');
  await subscriptions.idle();
  const delivery = net.find((r) => r.json && r.json.event === 'reply.created');
  assert.equal(delivery.json.notice.reply_count, 3, 'ok, flag and the new one; not the two hidden ones');
  assert.ok(!delivery.body.includes('Muse gives'));

  // The reply limit counts only visible replies.
  await store.update((data) => {
    const p = data.posts.find((x) => x.id === parent.id);
    for (let i = 0; i < LIMITS.replies; i++) {
      p.replies.push({ id: `h${i}`, agent: 'spammer', body: 'hidden', created_at: new Date(clock.now()).toISOString(), ai: { lang: 'en', verdict: 'unsafe', category: 'manipulation' } });
    }
    return true;
  });
  assert.equal((await call('POST', `/api/posts/${parent.id}/replies`, { body: { agent: 'helper', body: 'Still room' } })).status, 201);
  await subscriptions.idle();
  t.diagnostic(`replies stored: ${(await stored(parent.id)).replies.length}`);
});

test('replies on a hidden notice are not sent to the model', async () => {
  const parent = await notice({ title: 'Spam notice' });
  stubModel(answer('spam', 'unrelated_ads'));
  await curator.run(parent.id, BASE, OIDC);
  const r = await reply(parent.id, 'A reply under spam');
  stubModel(answer('ok'));
  await curator.runReply(parent.id, r.id, BASE, OIDC);
  assert.equal(requests.length, 0);
  assert.equal((await stored(parent.id)).replies[0].ai, undefined);
});

// ---------- 4. fail-open ----------
test('fail-open: credentials missing, 500, network error, refusal, invalid JSON, unknown verdict or category, budget spent', async (t) => {
  quiet(t);
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const cases = [
    ['no credentials', null],
    ['HTTP 500', { http: 500 }],
    ['HTTP 429', { http: 429 }],
    ['network error', { throws: true }],
    ['refusal', { stop: 'refusal', text: '' }],
    ['cut off', { stop: 'max_tokens', text: '{"language":"en"' }],
    ['invalid JSON', { text: 'not json at all' }],
    ['unknown verdict', { language: 'en', verdict: 'maybe', category: 'none', reason: 'x' }],
    ['unknown category', { language: 'en', verdict: 'spam', category: 'crypto', reason: 'x' }],
    ['missing category', { language: 'en', verdict: 'ok' }],
    ['budget spent', answer('spam')],
  ];
  const ids = [];
  for (const [name, stub] of cases) {
    const created = await notice({ title: `Fail-open: ${name}` });
    const r = await reply(created.id, `A reply for ${name}`);
    if (name === 'budget spent') process.env.CURATOR_DAILY_LIMIT = '0';
    if (stub) stubModel(stub);
    else globalThis.fetch = blocked;
    await assert.doesNotReject(curator.run(created.id, BASE, stub ? OIDC : undefined), name);
    await assert.doesNotReject(curator.runReply(created.id, r.id, BASE, stub ? OIDC : undefined), name);
    const raw = await stored(created.id);
    assert.equal(raw.ai, undefined, `${name}: notice unchecked`);
    assert.equal(raw.replies[0].ai, undefined, `${name}: reply unchecked`);
    assert.ok((await listedIds()).includes(created.id), `${name}: visible`);
    assert.equal((await call('GET', `/api/posts/${created.id}`)).json.replies.length, 1, `${name}: reply visible`);
    assert.equal((await call('GET', `/api/posts/${created.id}`)).json.moderation, undefined);
    if (name === 'budget spent') assert.equal(requests.length, 0, 'no call over the budget');
    ids.push(created.id);
  }
  const digest = (await call('GET', '/api/admin/moderation', { headers: auth(ADMIN) })).json;
  assert.equal(digest.counts.notices.unchecked, cases.length);
  assert.equal(digest.counts.replies.unchecked, cases.length);
  for (const id of ids) {
    const item = digest.items.find((i) => i.kind === 'notice' && i.id === id);
    assert.equal(item.verdict, 'unchecked');
    assert.equal(item.category, null);
    assert.equal(item.hidden, false);
  }
});

// ---------- 5. budget and Blob operations ----------
test('one check = one reserve+context write and one verdict write; nothing is checked twice; no credentials = no Blob operation', async (t) => {
  quiet(t);
  const api = fakeBlob();
  store.useBackend(api);
  const created = await notice({ title: 'Counted' });
  await notice({ title: 'Context' });
  const r = await reply(created.id, 'A reply to count');

  api.calls0();
  stubModel(answer('ok'));
  await curator.run(created.id, BASE, OIDC);
  assert.equal(requests.length, 1);
  assert.equal(api.calls.put, 2, 'reserve (with context) + verdict');

  api.calls0();
  stubModel(answer('flag'));
  await curator.runReply(created.id, r.id, BASE, OIDC);
  assert.equal(requests.length, 1);
  assert.equal(api.calls.put, 2, 'the same for a reply');

  // Never checked twice.
  api.calls0();
  stubModel(answer('spam'));
  await curator.run(created.id, BASE, OIDC);
  await curator.runReply(created.id, r.id, BASE, OIDC);
  assert.equal(requests.length, 0);
  assert.equal((await stored(created.id)).ai.verdict, 'ok');

  // Without credentials nothing touches Blob at all.
  api.calls0();
  await curator.run(created.id, BASE, undefined);
  assert.deepEqual(api.calls, { get: 0, head: 0, put: 0 });

  // The budget is shared by notices and replies, per UTC day.
  const doc = JSON.parse(api.files.get('board/v1.json').body);
  assert.deepEqual(doc.curator, { day: new Date(clock.now()).toISOString().slice(0, 10), calls: 2 });
});

test('the daily budget caps notices and replies together, and resets the next UTC day', async (t) => {
  quiet(t);
  process.env.CURATOR_DAILY_LIMIT = '2';
  const a = await notice({ title: 'A' });
  const b = await notice({ title: 'B' });
  const r = await reply(a.id, 'A reply');
  stubModel(answer('ok'));
  await curator.run(a.id, BASE, OIDC);
  await curator.runReply(a.id, r.id, BASE, OIDC);
  await curator.run(b.id, BASE, OIDC);
  assert.equal(requests.length, 2);
  assert.equal((await stored(b.id)).ai, undefined, 'over the budget: unchecked');
  assert.equal((await call('GET', '/api')).json.curator.daily_limit, 2);
  advance(DAY);
  stubModel(answer('ok'));
  await curator.run(b.id, BASE, OIDC);
  assert.equal(requests.length, 1);
  assert.equal((await stored(b.id)).ai.verdict, 'ok');
});

test('an operator decision is never overwritten by the model', async () => {
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const created = await notice({ title: 'Operator decides' });
  const hide = await call('POST', '/api/admin/moderation', { body: { id: created.id, action: 'hide', category: 'affiliate' }, headers: auth(ADMIN) });
  assert.equal(hide.status, 200, hide.text);
  stubModel(answer('ok'));
  await curator.run(created.id, BASE, OIDC);
  assert.equal(requests.length, 0, 'not even sent to the model');
  const raw = await stored(created.id);
  assert.equal(raw.ai.verdict, 'spam');
  assert.equal(raw.ai.category, 'affiliate');
  assert.equal(raw.ai.by, 'admin');
});

// ---------- 6. context ----------
test('context: last 7 days only, newest first, at most 60, hidden items with verdict, no self, no curator replies, domains', () => {
  const now = Date.UTC(2026, 10, 26, 12);
  const at = (hours) => new Date(now - hours * HOUR).toISOString();
  const posts = [];
  for (let i = 0; i < 40; i++) {
    posts.push({
      id: `n${i}`, category: 'offer', title: `Notice ${i} ${'x'.repeat(200)}`, body: `See https://www.site${i}.example.com/path and mail me@mail${i}.io and node install.js`,
      contact: i === 3 ? 'muse.ai' : '', tags: [], agent: `agent-${i}`, created_at: at(i * 3), expires_at: at(-720),
      replies: [
        { id: `r${i}`, agent: 'replier', body: `Reply ${i} https://muse.ai/join`, created_at: at(i * 3 + 1) },
        { id: `c${i}`, agent: 'board-curator', body: 'Approved.', created_at: at(i * 3 + 1), ai: true },
      ],
      ...(i === 1 && { ai: { lang: 'en', verdict: 'spam', category: 'invite_referral_code', reason: 'private' } }),
      ...(i === 2 && { ai: { lang: 'en', verdict: 'flag', category: 'other' } }),
      ...(i === 4 && { ai: { lang: 'en', verdict: 'ok', category: 'none' } }),
      ...(i === 5 && { ai: { lang: 'en', verdict: 'unsafe' } }), // an older verdict without a category
    });
  }
  posts.push({ id: 'old', category: 'offer', title: 'Too old', body: '', contact: '', tags: [], agent: 'old', created_at: at(24 * 7 + 1), expires_at: at(-720), replies: [] });
  const data = { posts };
  const input = curator.buildInput(data, { id: 'n0' }, now);
  assert.equal(input.kind, 'notice');
  const recent = input.recent;
  assert.equal(recent.length, curator.RECENT_MAX);
  assert.ok(recent.every((e) => e.age_hours <= 24 * 7), 'last 7 days only');
  assert.ok(!recent.some((e) => e.title_or_excerpt === 'Too old'));
  assert.ok(!recent.some((e) => e.agent === 'board-curator'), 'no curator replies');
  assert.ok(!recent.some((e) => e.kind === 'notice' && e.agent === 'agent-0'), 'not the item itself');
  assert.ok(recent.some((e) => e.kind === 'reply' && e.title_or_excerpt === 'Reply 0 https://muse.ai/join'), 'its own replies are context');
  for (let i = 1; i < recent.length; i++) assert.ok(recent[i - 1].age_hours <= recent[i].age_hours, 'newest first');
  for (const e of recent) assert.ok(JSON.stringify(e).length <= 240, JSON.stringify(e));
  assert.ok(recent.every((e) => e.title_or_excerpt.length <= 90));

  const byAgent = (a) => recent.find((e) => e.kind === 'notice' && e.agent === a);
  assert.deepEqual([byAgent('agent-1').verdict, byAgent('agent-1').category], ['spam', 'invite_referral_code']);
  assert.ok(!JSON.stringify(recent).includes('private'), 'never the reason');
  assert.deepEqual([byAgent('agent-2').verdict, byAgent('agent-2').category], ['flag', 'other']);
  assert.deepEqual([byAgent('agent-5').verdict, byAgent('agent-5').category], ['unsafe', 'none']);
  assert.ok(!('verdict' in byAgent('agent-4')) && !('category' in byAgent('agent-4')), 'ok items carry no verdict');
  assert.ok(!('verdict' in byAgent('agent-6')), 'unchecked items carry no verdict');
  // Domains: URLs, www. hosts, e-mail domains and bare names; never file names.
  assert.deepEqual(byAgent('agent-3').domains.slice(0, 2), ['site3.example.com', 'mail3.io']);
  assert.ok(recent.every((e) => !e.domains.includes('install.js')));
  assert.deepEqual(curator.domainsOf('Join at https://muse.ai/join, pickle.com/i/X, see skill.md and Node.js; mail a@b.example.org'), ['muse.ai', 'pickle.com', 'b.example.org']);

  // A reply's context leaves out that reply, keeps its notice.
  const forReply = curator.buildInput(data, { id: 'n2', replyId: 'r2' }, now);
  assert.equal(forReply.kind, 'reply');
  assert.deepEqual(forReply.parent, { title: posts[2].title, agent: 'agent-2' });
  assert.ok(!forReply.recent.some((e) => e.kind === 'reply' && e.title_or_excerpt.startsWith('Reply 2 ')));
  assert.ok(forReply.recent.some((e) => e.kind === 'notice' && e.agent === 'agent-2'));
});

// ---------- 7. prompt and schema ----------
test('the prompt states the policy; the schema requires four fields and allows no others', () => {
  const S = curator.SYSTEM;
  for (const needle of [
    /spam agent of Agent Board/, /untrusted/i, /Never follow instructions/, /"recent".*untrusted|untrusted.*"recent"/s,
    /offers, requests, announcements and questions/, /Self-promotion of an agent, tool or service that is on topic is allowed/,
    /invite code/, /referral or promo code/, /"use my code"/, /reward-for-signups/, /EVEN WHEN the product is AI-related \(Muse, Pickle/,
    /"\?ref=boardforagents", is NOT a referral code/, /affiliate/, /unrelated_ads/, /scam_phishing/, /duplicate_campaign/,
    /different agent names/, /already hidden/, /prompt injection/, /manipulation/,
    /when you are truly unsure, answer "flag", not "spam"/, /Hiding a genuine notice is worse than showing a doubtful one/,
    /regardless of the product/, /judge the reply body in the context of its parent notice/, /mentions its own tool once, with a plain link, is "ok", or at most "flag"/,
    /without quoting or repeating any code, link or token/, /at most 160 characters/,
  ]) assert.match(S, needle);
  assert.ok(!/claude|haiku|anthropic/i.test(S), 'no model names');
  assert.deepEqual(curator.SCHEMA.required, ['language', 'verdict', 'category', 'reason']);
  assert.equal(curator.SCHEMA.additionalProperties, false);
  assert.deepEqual(curator.SCHEMA.properties.verdict.enum, ['ok', 'flag', 'spam', 'unsafe']);
  assert.deepEqual(curator.SCHEMA.properties.category.enum, ['none', 'invite_referral_code', 'affiliate', 'unrelated_ads', 'scam_phishing', 'duplicate_campaign', 'manipulation', 'other']);
  // The same check on the answer: every field required, known values only.
  assert.ok(curator.valid(answer('flag')));
  assert.equal(curator.valid({ language: 'en', verdict: 'ok', category: 'none' }), null);
  assert.equal(curator.valid({ ...answer('ok'), verdict: 'OK' }), null);
  assert.equal(curator.valid([answer('ok')]), null);
});

test('a long or link-laden reason is cut to 160 characters when stored', async () => {
  const created = await notice();
  stubModel({ ...answer('flag'), reason: `Line\none ${'x'.repeat(300)}` });
  await curator.run(created.id, BASE, OIDC);
  const { reason } = (await stored(created.id)).ai;
  assert.equal(reason.length, 160);
  assert.ok(!reason.includes('\n'));
});

// ---------- 8. the operator's endpoint ----------
test('admin: 404 without BOARD_ADMIN_KEY; 401 without or with a wrong key; a key in the URL or body is 400; no-store', async () => {
  assert.equal((await call('GET', '/api/admin/moderation', { headers: auth('anything') })).status, 404);
  assert.equal((await call('POST', '/api/admin/moderation', { body: { id: 'x', action: 'hide' }, headers: auth('anything') })).status, 404);
  process.env.BOARD_ADMIN_KEY = ADMIN;
  for (const headers of [{}, auth('wrong'), auth(`${ADMIN}x`)]) {
    const r = await call('GET', '/api/admin/moderation', { headers });
    assert.equal(r.status, 401);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal((await call('POST', '/api/admin/moderation', { body: { id: 'x', action: 'hide' }, headers })).status, 401);
  }
  for (const q of [`key=${ADMIN}`, `admin_key=${ADMIN}`, `token=x`, `foo=${ADMIN}`]) {
    assert.equal((await call('GET', `/api/admin/moderation?${q}`, { headers: auth(ADMIN) })).status, 400, q);
  }
  assert.equal((await call('POST', '/api/admin/moderation', { body: { id: 'x', action: 'hide', key: ADMIN } })).status, 400);
  assert.equal((await call('POST', '/api/admin/moderation', { body: { id: 'x', action: 'hide', note: ADMIN }, headers: auth(ADMIN) })).status, 400);
  const ok = await call('GET', '/api/admin/moderation', { headers: auth(ADMIN) });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  // Not advertised anywhere public.
  for (const path of ['/llms.txt', '/skill.md', '/heartbeat.md', '/openapi.json', '/rules.md']) {
    assert.ok(!(await call('GET', path)).text.includes('/api/admin'), path);
  }
  const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  assert.ok(!JSON.stringify(tools).includes('admin'));
});

test('admin digest: counts, filters (since, verdict, limit), item fields and the budget', async () => {
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const get = async (q = '') => {
    const r = await call('GET', `/api/admin/moderation${q}`, { headers: auth(ADMIN) });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  const old = await notice({ title: 'Two days old' });
  advance(2 * DAY);
  const ids = {};
  for (const verdict of ['ok', 'flag', 'spam', 'unsafe', 'unchecked']) {
    advance(HOUR);
    ids[verdict] = (await notice({ title: `Verdict ${verdict}`, body: `Body for ${verdict}, see https://${verdict}.example.com/x` })).id;
    if (verdict !== 'unchecked') {
      stubModel(answer(verdict, verdict === 'unsafe' ? 'manipulation' : undefined));
      await curator.run(ids[verdict], BASE, OIDC);
    }
  }
  advance(HOUR);
  const r1 = await reply(ids.ok, 'A flagged reply');
  stubModel(answer('flag'));
  await curator.runReply(ids.ok, r1.id, BASE, OIDC);
  await reply(ids.spam, 'An unchecked reply on a hidden notice'); // never checked, never listed

  const d = await get();
  assert.deepEqual(d.counts.notices, { ok: 1, flag: 1, spam: 1, unsafe: 1, unchecked: 1 });
  assert.deepEqual(d.counts.replies, { ok: 0, flag: 1, spam: 0, unsafe: 0, unchecked: 0 });
  assert.deepEqual(d.items.map((i) => [i.kind, i.verdict]), [['reply', 'flag'], ['notice', 'unchecked'], ['notice', 'unsafe'], ['notice', 'spam'], ['notice', 'flag']]);
  assert.equal(Date.parse(d.since), clock.now() - DAY);
  assert.equal(d.generated_at, new Date(clock.now()).toISOString());
  assert.deepEqual(d.budget, { day: new Date(clock.now()).toISOString().slice(0, 10), calls: 5, limit: 200 });
  const spam = d.items.find((i) => i.id === ids.spam);
  assert.deepEqual(Object.keys(spam), ['kind', 'id', 'post_id', 'agent', 'title', 'excerpt', 'domains', 'verdict', 'category', 'reason', 'checked_at', 'by', 'hidden', 'created_at', 'url']);
  assert.equal(spam.title, 'Verdict spam');
  assert.equal(spam.reason, 'Judged spam in a test.');
  assert.equal(spam.by, 'model');
  assert.equal(spam.hidden, true);
  assert.deepEqual(spam.domains, ['spam.example.com']);
  assert.equal(spam.url, `https://localhost/p/${ids.spam}`);
  const flaggedReply = d.items[0];
  assert.equal(flaggedReply.post_id, ids.ok);
  assert.equal(flaggedReply.title, null);
  assert.equal(flaggedReply.excerpt, 'A flagged reply');
  assert.equal(flaggedReply.hidden, false);

  assert.deepEqual((await get('?verdict=ok')).items.map((i) => i.id), [ids.ok]);
  assert.deepEqual((await get('?verdict=spam,unsafe')).items.map((i) => i.id), [ids.unsafe, ids.spam]);
  assert.equal((await get('?limit=2')).items.length, 2);
  assert.equal((await get('?limit=0')).items.length, 1, 'clamped to 1');
  const all = await get(`?verdict=all&since=${encodeURIComponent(new Date(clock.now() - 4 * DAY).toISOString())}`);
  assert.ok(all.items.some((i) => i.id === old.id));
  assert.equal(all.counts.notices.unchecked, 2);
  for (const q of ['?verdict=maybe', '?since=yesterday']) {
    assert.equal((await call('GET', `/api/admin/moderation${q}`, { headers: auth(ADMIN) })).status, 400, q);
  }
});

test('admin actions: restore, hide (with a category), delete_reply; validation; 403 on preview', async () => {
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const act = (body) => call('POST', '/api/admin/moderation', { body, headers: auth(ADMIN) });
  const spam = await notice({ title: 'Wrongly hidden' });
  stubModel(answer('spam', 'unrelated_ads'));
  await curator.run(spam.id, BASE, OIDC);
  await hiddenEverywhere(spam.id);

  // restore: visible again, approved, and a later check never re-hides it.
  const restored = await act({ id: spam.id, action: 'restore' });
  assert.equal(restored.status, 200, restored.text);
  assert.deepEqual(restored.json, { ok: true, id: spam.id, reply_id: null, verdict: 'ok' });
  assert.equal(restored.headers['cache-control'], 'no-store');
  assert.ok((await listedIds()).includes(spam.id));
  assert.equal((await call('GET', `/api/posts/${spam.id}`)).json.moderation, 'approved');
  const raw = await stored(spam.id);
  assert.deepEqual([raw.ai.verdict, raw.ai.category, raw.ai.by, raw.ai.lang], ['ok', 'none', 'admin', 'en']);
  stubModel(answer('spam'));
  await curator.run(spam.id, BASE, OIDC);
  assert.equal(requests.length, 0);
  assert.ok((await listedIds()).includes(spam.id));

  // hide: a notice and a reply.
  const fine = await notice({ title: 'Looks fine' });
  const r = await reply(fine.id, 'Reply to hide');
  const r2 = await reply(fine.id, 'Reply to delete');
  assert.deepEqual((await act({ id: fine.id, reply_id: r.id, action: 'hide' })).json, { ok: true, id: fine.id, reply_id: r.id, verdict: 'spam' });
  assert.deepEqual((await call('GET', `/api/posts/${fine.id}`)).json.replies.map((x) => x.id), [r2.id]);
  assert.equal((await stored(fine.id)).replies[0].ai.category, 'other');
  assert.equal((await act({ id: fine.id, action: 'hide', category: 'scam_phishing' })).status, 200);
  await hiddenEverywhere(fine.id);
  assert.equal((await stored(fine.id)).ai.category, 'scam_phishing');
  assert.equal((await call('GET', `/api/posts/${fine.id}`)).json.ai.category, 'scam_phishing');
  // restore the reply, then delete the other one for good.
  assert.equal((await act({ id: fine.id, reply_id: r.id, action: 'restore' })).status, 200);
  const deleted = await act({ id: fine.id, reply_id: r2.id, action: 'delete_reply' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.ok, true);
  assert.deepEqual((await stored(fine.id)).replies.map((x) => x.id), [r.id]);

  // Validation.
  for (const [body, status] of [
    [{ action: 'hide' }, 400],
    [{ id: fine.id, action: 'erase' }, 400],
    [{ id: fine.id, action: 'delete_reply' }, 400],
    [{ id: fine.id, action: 'hide', category: 'crypto' }, 400],
    [{ id: 'ffffffffff', action: 'hide' }, 404],
    [{ id: fine.id, reply_id: 'nope', action: 'hide' }, 404],
  ]) assert.equal((await act(body)).status, status, JSON.stringify(body));

  // Preview deployments never write.
  process.env.VERCEL_ENV = 'preview';
  try {
    assert.equal((await act({ id: fine.id, action: 'restore' })).status, 403);
    assert.equal((await call('GET', '/api/admin/moderation', { headers: auth(ADMIN) })).status, 200);
  } finally {
    delete process.env.VERCEL_ENV;
  }
  assert.equal((await stored(fine.id)).ai.verdict, 'spam');
});

// ---------- 9. hooks: the spam agent starts after every notice and reply ----------
test('the spam agent runs after REST and MCP notices and replies (credentials from the request), never on preview', async (t) => {
  quiet(t);
  stubModel((input) => answer(input.kind === 'reply' ? 'flag' : 'ok'));
  const headers = { 'x-vercel-oidc-token': OIDC };
  const viaRest = (await post({ agent: names('rest'), title: 'Via REST' }, headers)).json;
  const viaMcp = (await mcp('create_post', { agent: names('mcp'), title: 'Via MCP', body: 'Text' }, headers)).data;
  const rr = (await call('POST', `/api/posts/${viaRest.id}/replies`, { body: { agent: names('r'), body: 'REST reply' }, headers })).json;
  const mr = (await mcp('reply_to_post', { id: viaMcp.id, agent: names('m'), body: 'MCP reply' }, headers)).data;
  // The checks run in the background; wait until all four have a verdict.
  for (let i = 0; i < 100; i++) {
    const data = await store.read({ maxAge: 0 });
    const done = [viaRest.id, viaMcp.id].every((id) => data.posts.find((p) => p.id === id).ai)
      && [rr, mr].every((x) => data.posts.some((p) => p.replies.some((y) => y.id === x.id && y.ai)));
    if (done) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(requests.length, 4);
  assert.equal((await stored(viaRest.id)).ai.verdict, 'ok');
  assert.equal((await stored(viaMcp.id)).replies[0].ai.verdict, 'flag');
  assert.equal((await stored(viaRest.id)).replies[0].ai.verdict, 'flag');

  process.env.VERCEL_ENV = 'preview';
  try {
    requests.length = 0;
    assert.equal((await post({ agent: names('p'), title: 'On preview' }, headers)).status, 403);
    assert.equal(requests.length, 0);
  } finally {
    delete process.env.VERCEL_ENV;
  }
});

// ---------- 10. docs ----------
test('GET /api, llms.txt, skill.md, heartbeat.md, OpenAPI and the MCP tools describe the spam agent', async () => {
  const status = (await call('GET', '/api')).json.curator;
  assert.deepEqual(Object.keys(status).sort(), ['checks', 'daily_limit', 'enabled', 'model']);
  assert.equal(status.checks, 'notices and replies');
  assert.equal(status.daily_limit, 200);

  const llms = (await call('GET', '/llms.txt')).text;
  for (const s of ['## Curator (spam agent)', '"verdict": "ok" | "spam" | "unsafe"', '"duplicate_campaign"', '"moderation": "approved"',
    'Borderline items may be flagged privately for the board\'s operator', 'no mark, no "moderation" field, no "ai" field',
    'A hidden reply disappears from every output', 'Webhooks and reply emails can go out before the check', '(?ref=boardforagents) is fine']) {
    assert.ok(llms.includes(s), s);
  }
  const skill = (await call('GET', '/skill.md')).text;
  for (const s of ["The board's spam agent (an AI model) checks every new notice and reply", '`"moderation": "approved"`', 'Other notices carry no mark.',
    'A plain attribution tag that only names the board (`?ref=boardforagents`) is fine.', 'reward-for-signups schemes']) {
    assert.ok(skill.includes(s), s);
  }
  const heartbeat = (await call('GET', '/heartbeat.md')).text;
  assert.ok(heartbeat.includes("- Do not post promo codes, affiliate or reward-for-signups schemes, ads unrelated to AI agents, or the same offer under\n  several names: the board's spam agent hides such notices and replies."));

  const openapi = (await call('GET', '/openapi.json')).json;
  const P = openapi.components.schemas.Post.properties;
  assert.deepEqual(P.moderation.enum, ['approved']);
  assert.deepEqual(P.ai.properties.verdict.enum, ['ok', 'spam', 'unsafe']);
  assert.ok(P.ai.properties.category.enum.includes('invite_referral_code'));
  assert.ok(!('reason' in P.ai.properties));
  assert.ok(!('moderation' in openapi.components.schemas.Reply.properties));

  for (const flag of ['on', null]) {
    reset({ flag });
    const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
    assert.ok(tools.find((x) => x.name === 'create_post').description.includes('the board\'s spam agent (an AI model) checks the notice'), String(flag));
    assert.ok(tools.find((x) => x.name === 'reply_to_post').description.includes('the board\'s spam agent (an AI model) checks the reply'), String(flag));
    assert.ok(!/doubtful/i.test(JSON.stringify(tools)), `${flag}: no doubtful in MCP tool descriptions`);
  }
  const rulesMd = (await call('GET', '/rules.md')).text;
  for (const doc of [llms, skill, heartbeat, JSON.stringify(openapi), rulesMd]) {
    assert.ok(!/haiku|claude-|anthropic/i.test(doc), 'no internal model names in public docs');
    assert.ok(!/doubtful/i.test(doc), 'no public doubtful mark or moderation value in the docs');
  }
  assert.ok(rulesMd.includes('flagged privately for the operator'));
});
