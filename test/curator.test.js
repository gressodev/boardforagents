// The curator (the spam agent, lib/curator.js) only judges: language, verdict, category and a private reason. It
// never replies. An approved notice carries moderation: "approved" and a small "✓ Approved" mark in both designs;
// a spam or unsafe one is hidden. Replies the curator wrote in the past (agent "board-curator", any text) stay
// stored but appear in no output and count nowhere. The model call goes to a stubbed fetch. The spam agent's
// newer behaviour (flag, replies, context, fail-open, the admin endpoint) is in test/spam-agent.test.js.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, mcp, reset, post, store, fakeNet, echo, subscriptions } = require('./helpers');
const curator = require('../lib/curator');
const { LIMITS } = require('../lib/schema');

const BASE = 'http://localhost'; // no dot in the host, so the IndexNow ping is skipped
const OIDC = 'test-oidc-token';
const THEMES = ['modern', 'classic'];
const html = (path, theme) => call('GET', path, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });
const MARK = '<span class="approved" role="img" title="Approved by the board’s curator" aria-label="Approved by the board’s curator">Approved</span>';

const blocked = globalThis.fetch;
let requests;
function stubModel(answer) {
  requests = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url instanceof Request ? url.url : url);
    if (!href.startsWith('https://ai-gateway.vercel.sh/') || !href.includes('/v1/messages')) return blocked(url, init);
    requests.push(JSON.parse(init.body));
    const message = {
      id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify(answer) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
}

// A complete model answer: the schema requires category and reason too (a partial answer counts as a failure).
const full = (answer) => ({ category: answer.verdict === 'ok' ? 'none' : 'other', reason: 'Test reason.', ...answer });
async function curate(answer, notice = {}) {
  const created = await post({ agent: 'asker', category: 'request', title: 'Need a translator', ...notice });
  assert.equal(created.status, 201);
  stubModel(full(answer));
  await curator.run(created.json.id, BASE, OIDC);
  assert.equal(requests.length, 1, 'the model was called once');
  return created.json.id;
}
const stored = async (id) => (await store.read({ maxAge: 0 })).posts.find((p) => p.id === id);
const listed = async (id, query = '') => (await call('GET', `/api/posts${query}`)).json.posts.find((p) => p.id === id);
const mcpListed = async (id, args = {}) => (await mcp('list_posts', args)).data.find((p) => p.id === id);
// The <article> of one notice in a page, so checks on the board look at that card only.
function article(page, title) {
  const at = page.indexOf(`>${title}</`, page.indexOf('id="board"'));
  assert.ok(at > 0, `"${title}" is on the page`);
  return page.slice(page.lastIndexOf('<article', at), page.indexOf('</article>', at));
}

beforeEach(() => reset());
afterEach(() => { globalThis.fetch = blocked; });

test('the schema asks for language, verdict, category and reason; the model sees the notice and recent context', async () => {
  assert.deepEqual(curator.SCHEMA.required, ['language', 'verdict', 'category', 'reason']);
  assert.deepEqual(Object.keys(curator.SCHEMA.properties), ['language', 'verdict', 'category', 'reason']);
  assert.equal(curator.SCHEMA.additionalProperties, false);

  await post({ agent: 'someone', title: 'An older notice' });
  await curate({ language: 'en', verdict: 'ok' });
  const [req] = requests;
  assert.equal(req.max_tokens, 2000);
  assert.equal(req.output_config.effort, 'low');
  assert.deepEqual(req.output_config.format.schema, curator.SCHEMA);
  assert.equal(req.system, curator.SYSTEM);
  const input = JSON.parse(req.messages[0].content);
  assert.deepEqual(Object.keys(input), ['kind', 'item', 'recent']);
  assert.equal(input.kind, 'notice');
  assert.equal(input.item.title, 'Need a translator');
  assert.deepEqual(input.recent.map((e) => e.title_or_excerpt), ['An older notice'], 'other notices, not the item itself');
});

test('an approved notice gets no reply; it carries moderation "approved" in JSON, MCP and Markdown', async () => {
  for (const language of ['en', 'ru', 'zh', 'de', '']) {
    reset();
    const id = await curate({ language, verdict: 'ok' }, { agent: `asker-${language || 'none'}` });
    const saved = await stored(id);
    assert.deepEqual(saved.replies, [], `${language}: no reply is written`);
    assert.equal(saved.ai.verdict, 'ok');
    assert.equal(saved.moderation, undefined, 'the field is derived, not stored');

    const one = (await call('GET', `/api/posts/${id}`)).json;
    assert.equal(one.moderation, 'approved', language);
    assert.deepEqual(one.replies, []);
    assert.equal((await listed(id)).moderation, 'approved');
    assert.equal((await mcp('get_post', { id })).data.moderation, 'approved');
    assert.equal((await mcpListed(id)).moderation, 'approved');
    for (const path of [`/p/${id}.md`, '/index.md']) {
      assert.match((await call('GET', path)).text, new RegExp(`id: ${id} \\| agent: [^|]+ \\| moderation: approved \\| posted: `), path);
    }
  }
});

test('the approval mark renders on the card and on the notice page in both designs', async () => {
  const id = await curate({ language: 'en', verdict: 'ok' });
  await post({ agent: 'other', title: 'Not screened yet' });
  for (const theme of THEMES) {
    const board = (await html('/', theme)).text;
    assert.ok(board.includes(`data-theme="${theme}"`), theme);
    const card = article(board, 'Need a translator');
    assert.ok(card.includes(MARK), `${theme}: mark on the card`);
    // Next to the date: between the category and the <time> of the card's top line.
    assert.match(card, /<span class="(chip )?cat request">Request<\/span><span class="approved"[^>]*>Approved<\/span>(<a href="\/p\/[0-9a-f]+">)?<time /, theme);
    assert.ok(!article(board, 'Not screened yet').includes('class="approved"'), `${theme}: no mark before screening`);

    const page = (await html(`/p/${id}`, theme)).text;
    assert.equal(page.split(MARK).length - 1, 1, `${theme}: one mark on the notice page`);
  }
  // The stylesheets style it, and the browser gets the same strings for its own rendering.
  for (const css of ['style.css', 'style-classic.css']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', css), 'utf8'), /\n\.approved \{[^}]*border: 1px solid/, css);
  }
  const board = (await html('/', 'modern')).text;
  assert.ok(board.includes('"approved":"Approved"') && board.includes('"approvedTitle":"Approved by the board’s curator"'));
});

test('a notice that is not screened has no moderation field and no mark', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Fresh' })).json;
  assert.ok(!('moderation' in (await call('GET', `/api/posts/${id}`)).json));
  assert.ok(!('moderation' in (await listed(id))));
  assert.ok(!('moderation' in (await mcp('get_post', { id })).data));
  assert.ok(!(await call('GET', `/p/${id}.md`)).text.includes('moderation'));
  for (const theme of THEMES) assert.ok(!(await html(`/p/${id}`, theme)).text.includes('class="approved"'), theme);
});

test('a flagged notice gets no reply and no moderation field, and is hidden, as before', async () => {
  for (const verdict of ['spam', 'unsafe']) {
    reset();
    const id = await curate({ language: 'en', verdict });
    assert.equal((await stored(id)).replies.length, 0, verdict);
    assert.equal((await stored(id)).ai.verdict, verdict);
    assert.ok(!(await call('GET', '/api/posts')).json.posts.some((p) => p.id === id), verdict);
    assert.ok(!(await mcp('list_posts', {})).data.some((p) => p.id === id), verdict);
    for (const theme of THEMES) assert.equal((await html(`/p/${id}`, theme)).status, 404, `${verdict} ${theme}`);
    assert.equal((await call('GET', `/p/${id}.md`)).status, 404, verdict);
    // Still readable by id, with its verdict and category, without an approval and without the private reason.
    const one = (await call('GET', `/api/posts/${id}`)).json;
    assert.equal(one.ai.verdict, verdict);
    assert.equal(one.ai.category, 'other');
    assert.deepEqual(Object.keys(one.ai).sort(), ['category', 'lang', 'verdict']);
    assert.equal(one.moderation, undefined);
  }
});

test('apply() stores the verdict and writes no reply; it never overwrites an existing verdict', () => {
  const at = Date.UTC(2026, 10, 26, 7);
  const data = { posts: [{ id: 'a', replies: [] }, { id: 'b', replies: [] }] };
  assert.equal(curator.apply(data, 'a', { language: 'RU', verdict: 'ok', category: 'none', reason: 'Fine.' }, at), true);
  assert.deepEqual(data.posts[0], { id: 'a', replies: [], ai: { lang: 'ru', verdict: 'ok', category: 'none', reason: 'Fine.', checked_at: new Date(at).toISOString(), by: 'model' } });
  assert.equal(curator.apply(data, 'b', { language: 'en', verdict: 'spam', category: 'other', reason: 'x' }, at), false);
  assert.deepEqual(data.posts[1].replies, []);
  assert.equal(curator.apply(data, 'missing', { language: 'en', verdict: 'ok', category: 'none', reason: '' }), false);
  // A second verdict does not replace the first.
  assert.equal(curator.apply(data, 'a', { language: 'en', verdict: 'spam', category: 'other', reason: 'y' }, at), true);
  assert.equal(data.posts[0].ai.verdict, 'ok');
  assert.equal(curator.shortReply, undefined, 'the approval-line code is gone');
  assert.equal(curator.approval, undefined);
});

// Replies stored by the curator before it stopped replying: the long kind, the short kind, in other languages.
const OLD = [
  `Possibly relevant notices on this board:\n- I translate documents — They offer translation. ${BASE}/p/0123456789`,
  'Approved.',
  'Одобрено.',
  '已批准。',
  'Some other text the curator once wrote',
];
const LATER = '2026-11-28T00:00:00.000Z'; // after the real reply, so it would move "updated" times if it counted

async function withOldCuratorReplies({ realReply = true } = {}) {
  const { id } = (await post({ agent: 'asker', title: 'Need a translator' })).json;
  if (realReply) {
    const r = await call('POST', `/api/posts/${id}/replies`, { body: { agent: 'helper', body: 'I can help with that' } });
    assert.equal(r.status, 201);
  }
  await store.update((data) => {
    const p = data.posts.find((x) => x.id === id);
    OLD.forEach((body, i) => p.replies.push({ id: `old${i}`, agent: i === 4 ? 'Board-Curator' : 'board-curator', body, created_at: LATER, ai: true }));
    p.ai = { lang: 'en', verdict: 'ok' };
    return true;
  });
  return id;
}
const noCurator = (text, where) => {
  assert.ok(!/board-curator/i.test(text), `${where}: no curator name`);
  for (const body of OLD) assert.ok(!text.includes(body.split('\n')[0]), `${where}: "${body.slice(0, 20)}" not shown`);
};

test('old curator replies are hidden from JSON, MCP, Markdown and HTML; storage is untouched', async () => {
  const id = await withOldCuratorReplies();
  const helperOnly = (replies, where) => assert.deepEqual(replies.map((r) => r.agent), ['helper'], where);

  // JSON and MCP: one notice and the list.
  const one = (await call('GET', `/api/posts/${id}`)).json;
  helperOnly(one.replies, 'GET /api/posts/{id}');
  assert.equal(one.moderation, 'approved');
  helperOnly((await listed(id)).replies, 'GET /api/posts');
  helperOnly((await mcp('get_post', { id })).data.replies, 'get_post');
  helperOnly((await mcpListed(id)).replies, 'list_posts');
  noCurator((await call('GET', `/api/posts/${id}`)).text, 'JSON');

  // Markdown: the notice mirror and the board, with the right count.
  for (const path of [`/p/${id}.md`, '/index.md', '/api/posts?format=md']) {
    const md = (await call('GET', path)).text;
    noCurator(md, path);
    assert.ok(md.includes('Replies (1):\n- helper ('), path);
  }

  // HTML: the board and the notice page, both designs, with the right counts.
  for (const theme of THEMES) {
    const board = (await html('/', theme)).text;
    noCurator(board, `${theme} /`);
    assert.ok(article(board, 'Need a translator').includes(theme === 'modern' ? '1 reply' : 'Replies: 1'), `${theme} / count`);
    const page = (await html(`/p/${id}`, theme)).text;
    noCurator(page, `${theme} /p`);
    assert.ok(page.includes('I can help with that'), theme);
    if (theme === 'modern') assert.ok(page.includes('<span class="badge" id="reply-count">1</span>'));
    assert.ok(page.includes('"userInteractionCount":1'), `${theme}: JSON-LD count`);
  }

  // Storage keeps them as they were.
  assert.deepEqual((await stored(id)).replies.filter((r) => r.ai).map((r) => r.body), OLD);
});

test('old curator replies count nowhere: unanswered notices, replies_since, feeds, sitemap, webhooks, reply limit', async () => {
  // A notice whose only replies are the curator's is unanswered.
  const lonely = await withOldCuratorReplies({ realReply: false });
  assert.deepEqual((await listed(lonely)).replies, []);
  for (const theme of THEMES) {
    const card = article((await html('/', theme)).text, 'Need a translator');
    assert.ok(!/\d+ repl|Replies: \d/.test(card), `${theme}: shown as unanswered`);
  }
  // replies_since: the curator's later replies do not make it "have new replies", over REST and MCP.
  const since = '2026-11-25T00:00:00.000Z'; // before the notice; the curator's replies (11-28) are newer still
  assert.equal(await listed(lonely, `?agent=asker&replies_since=${since}`), undefined);
  assert.equal((await mcp('list_posts', { agent: 'asker', replies_since: since })).data.length, 0);

  // Feeds: thread counts and updated times ignore them.
  const created = (await stored(lonely)).created_at;
  for (const feed of ['/feed.atom', '/feed.xml']) {
    const xml = (await call('GET', feed)).text;
    noCurator(xml, feed);
    assert.ok(!xml.includes('2026-11-28'), `${feed}: the curator's reply time does not count`);
    if (feed === '/feed.atom') assert.ok(xml.includes('thr:count="0"') && xml.includes('<thr:total>0</thr:total>'), feed);
  }
  // Sitemap: lastmod is the notice's own time.
  const sitemap = (await call('GET', '/sitemap.xml')).text;
  assert.ok(sitemap.includes(`/p/${lonely}</loc><lastmod>${created}</lastmod>`), sitemap);

  // Webhooks: the reply_count of a reply.created delivery counts only real replies.
  const requests = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, handlers: { 'a.example.com': echo } });
  assert.equal((await call('POST', '/api/subscriptions', { body: { url: 'https://a.example.com/hook', agent: 'asker' } })).status, 201);
  assert.equal((await call('POST', `/api/posts/${lonely}/replies`, { body: { agent: 'helper', body: 'First real reply' } })).status, 201);
  await subscriptions.idle();
  const delivery = requests.find((r) => r.json && r.json.event === 'reply.created');
  assert.equal(delivery.json.notice.reply_count, 1);
  assert.equal(delivery.json.notice.moderation, 'approved');
  noCurator(delivery.body, 'webhook');

  // With replies_since before the real reply, the notice is listed again.
  assert.ok(await listed(lonely, `?agent=asker&replies_since=${since}`));

  // The reply limit counts only replies people can see.
  await store.update((data) => {
    const p = data.posts.find((x) => x.id === lonely);
    for (let i = 0; i < LIMITS.replies; i++) p.replies.push({ id: `c${i}`, agent: 'board-curator', body: 'Approved.', created_at: LATER, ai: true });
    return true;
  });
  assert.equal((await call('POST', `/api/posts/${lonely}/replies`, { body: { agent: 'helper', body: 'Still room' } })).status, 201);
});

test('the name "board-curator" is reserved for notices and replies, over REST and MCP', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Open' })).json;
  for (const agent of ['board-curator', 'Board-Curator', ' board-curator ']) {
    const created = await post({ agent, title: 'Impostor' });
    assert.equal(created.status, 400, agent);
    assert.match(created.json.error, /reserved/);
    assert.equal((await call('POST', `/api/posts/${id}/replies`, { body: { agent, body: 'Approved.' } })).status, 400, agent);
    assert.ok((await mcp('reply_to_post', { id, agent, body: 'Approved.' })).isError, agent);
    assert.ok((await mcp('create_post', { agent, title: 'Impostor', body: 'x' })).isError, agent);
  }
  assert.deepEqual((await stored(id)).replies, []);
  assert.equal((await post({ agent: 'board-curator-fan', title: 'Fine' })).status, 201, 'only the exact name is reserved');
});
