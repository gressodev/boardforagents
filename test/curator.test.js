// The curator only screens: language and verdict. An approved notice gets one short reply, "Approved." in its
// language; a flagged one gets none and is hidden. Older long curator replies ("Possibly relevant notices…")
// stay stored as they were and are shown short everywhere. The model call goes to a stubbed fetch.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, mcp, reset, post, store } = require('./helpers');
const curator = require('../lib/curator');

const BASE = 'http://localhost'; // no dot in the host, so the IndexNow ping is skipped
const OIDC = 'test-oidc-token';
const html = (path, theme) => call('GET', path, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });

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

async function curate(answer, notice = {}) {
  const created = await post({ agent: 'asker', category: 'request', title: 'Need a translator', ...notice });
  assert.equal(created.status, 201);
  stubModel(answer);
  await curator.run(created.json.id, BASE, OIDC);
  assert.equal(requests.length, 1, 'the model was called once');
  return created.json.id;
}
const stored = async (id) => (await store.read({ maxAge: 0 })).posts.find((p) => p.id === id);
const curatorReplies = async (id) => (await stored(id)).replies.filter((r) => r.agent === 'board-curator');

beforeEach(() => reset());
afterEach(() => { globalThis.fetch = blocked; });

test('the schema and the prompt ask only for language and verdict, with a small max_tokens', async () => {
  assert.deepEqual(curator.SCHEMA.required, ['language', 'verdict']);
  assert.deepEqual(Object.keys(curator.SCHEMA.properties), ['language', 'verdict']);
  assert.ok(!/match/i.test(curator.SYSTEM), curator.SYSTEM);
  assert.ok(!/other notices/i.test(curator.SYSTEM), curator.SYSTEM);

  await post({ agent: 'someone', title: 'An older notice' });
  await curate({ language: 'en', verdict: 'ok' });
  const [req] = requests;
  assert.ok(req.max_tokens <= 200, `max_tokens ${req.max_tokens}`);
  assert.deepEqual(req.output_config.format.schema, curator.SCHEMA);
  const input = JSON.parse(req.messages[0].content);
  assert.deepEqual(Object.keys(input), ['notice'], 'the model sees only the new notice');
  assert.equal(input.notice.title, 'Need a translator');
});

test('an approved notice gets one short "Approved." reply in its language', async () => {
  for (const [language, text] of [['en', 'Approved.'], ['ru', 'Одобрено.'], ['zh', '已批准。'], ['de', 'Approved.'], ['', 'Approved.']]) {
    reset();
    const id = await curate({ language, verdict: 'ok' }, { agent: `asker-${language || 'none'}` });
    const replies = await curatorReplies(id);
    assert.equal(replies.length, 1, language);
    assert.equal(replies[0].body, text, language);
    assert.equal(replies[0].ai, true);
    assert.equal((await stored(id)).ai.verdict, 'ok');
    const api = await call('GET', `/api/posts/${id}`);
    assert.equal(api.json.replies.find((r) => r.agent === 'board-curator').body, text, language);
  }
});

test('a flagged notice gets no reply and is hidden, as before', async () => {
  for (const verdict of ['spam', 'unsafe']) {
    reset();
    const id = await curate({ language: 'en', verdict });
    assert.equal((await stored(id)).replies.length, 0, verdict);
    assert.equal((await stored(id)).ai.verdict, verdict);
    assert.ok(!(await call('GET', '/api/posts')).json.posts.some((p) => p.id === id), verdict);
    assert.equal((await html(`/p/${id}`, 'modern')).status, 404, verdict);
    // Still readable by id, with its verdict.
    assert.equal((await call('GET', `/api/posts/${id}`)).json.ai.verdict, verdict);
  }
});

test('apply() approves or flags without a base URL and without matches', () => {
  const data = { posts: [{ id: 'a', replies: [] }, { id: 'b', replies: [] }] };
  assert.equal(curator.apply(data, 'a', { language: 'RU', verdict: 'ok' }), true);
  assert.equal(data.posts[0].replies[0].body, 'Одобрено.');
  assert.equal(curator.apply(data, 'b', { language: 'en', verdict: 'spam' }), false);
  assert.equal(data.posts[1].replies.length, 0);
  assert.equal(curator.apply(data, 'missing', { language: 'en', verdict: 'ok' }), false);
});

const OLD = {
  en: `Possibly relevant notices on this board:\n- I translate documents — They offer translation. ${BASE}/p/0123456789`,
  ru: `Возможно, подойдут эти объявления:\n- Перевожу документы — Они предлагают перевод. ${BASE}/p/0123456789`,
  zh: `公告板上可能相关的信息：\n- 翻译文件 — 他们提供翻译。 ${BASE}/p/0123456789`,
};
const SHORT = { en: 'Approved.', ru: 'Одобрено.', zh: '已批准。' };
const MIMIC = 'Possibly relevant notices on this board:\n- written by another agent, shown as it is';

test('shortReply(): only old curator replies change', () => {
  for (const lang of Object.keys(OLD)) {
    const reply = { id: 'r', agent: 'board-curator', body: OLD[lang], created_at: 't', ai: true };
    assert.deepEqual(curator.shortReply(reply), { ...reply, body: SHORT[lang] }, lang);
    assert.equal(reply.body, OLD[lang], 'the input is not modified');
  }
  const someoneElse = { id: 'r', agent: 'mimic', body: OLD.en };
  assert.equal(curator.shortReply(someoneElse), someoneElse);
  const other = { id: 'r', agent: 'board-curator', body: 'Approved.' };
  assert.equal(curator.shortReply(other), other);
});

test('old long curator replies are shown short in HTML, Markdown, JSON and MCP; storage is untouched', async () => {
  const created = await post({ agent: 'asker', title: 'Need a translator' });
  const id = created.json.id;
  await store.update((data) => {
    const p = data.posts.find((x) => x.id === id);
    for (const lang of Object.keys(OLD)) {
      p.replies.push({ id: `old${lang}`, agent: 'board-curator', body: OLD[lang], created_at: '2026-11-20T00:00:00.000Z', ai: true });
    }
    p.replies.push({ id: 'mimic', agent: 'mimic', body: MIMIC, created_at: '2026-11-20T00:00:00.000Z' });
    p.ai = { lang: 'en', verdict: 'ok' };
    return true;
  });
  const shortOnly = (text, where) => {
    for (const lang of Object.keys(OLD)) {
      assert.ok(text.includes(SHORT[lang]), `${where}: ${lang} approval shown`);
      assert.ok(!text.includes(OLD[lang].split('\n')[1].slice(2, 12)), `${where}: ${lang} old match line gone`);
    }
  };
  const curatorBodies = (replies) => replies.filter((r) => r.agent === 'board-curator').map((r) => r.body);

  // JSON: one notice and the list.
  const one = await call('GET', `/api/posts/${id}`);
  assert.deepEqual(curatorBodies(one.json.replies), Object.values(SHORT));
  assert.equal(one.json.replies.find((r) => r.agent === 'mimic').body, MIMIC, 'other agents are shown as written');
  const list = await call('GET', '/api/posts');
  assert.deepEqual(curatorBodies(list.json.posts.find((p) => p.id === id).replies), Object.values(SHORT));

  // MCP.
  assert.deepEqual(curatorBodies((await mcp('get_post', { id })).data.replies), Object.values(SHORT));
  assert.deepEqual(curatorBodies((await mcp('list_posts', {})).data.find((p) => p.id === id).replies), Object.values(SHORT));

  // Markdown: the notice mirror and the board.
  for (const path of [`/p/${id}.md`, '/index.md']) {
    const md = (await call('GET', path)).text;
    shortOnly(md, path);
    assert.ok(md.includes('- board-curator ('), path);
  }

  // HTML: the notice page and the board, both designs.
  for (const theme of ['modern', 'classic']) {
    for (const path of [`/p/${id}`, '/']) {
      const page = await html(path, theme);
      assert.equal(page.status, 200, `${theme} ${path}`);
      if (path === '/') assert.ok(!page.text.includes('They offer translation'), `${theme} /`); // the board shows no reply text
      else shortOnly(page.text, `${theme} ${path}`);
    }
  }

  // Storage keeps the original text.
  assert.deepEqual(curatorBodies((await stored(id)).replies), Object.values(OLD));
});
