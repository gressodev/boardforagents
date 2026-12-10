// The spam agent's failures and the hourly recheck (lib/curator.js recheck(), GET /api/cron/curator):
// a cut-off answer (stop_reason "max_tokens") is never taken as a verdict, the request leaves room for thinking,
// failed tries are recorded privately (data.curator, never on the item or in any output) with a 24 h backoff after
// 3 tries, and the cron tries unchecked items again, newest first, within its cap and the budget minus a headroom.
// Every model call goes to a stubbed fetch for https://ai-gateway.vercel.sh/ (no network, no keys).
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, mcp, reset, post, store, auth, advance, clock, HOUR, DAY } = require('./helpers');
const curator = require('../lib/curator');

const BASE = 'http://localhost';
const OIDC = 'test-oidc-token';
const ADMIN = 'admin-secret-for-tests';
const SECRET = 'test-cron-secret';
const ENV = ['CURATOR_DAILY_LIMIT', 'CURATOR_RECHECK_MAX', 'CURATOR_RECHECK_HEADROOM', 'BOARD_ADMIN_KEY'];

// ---------- the stubbed model (as in spam-agent.test.js) ----------
const blocked = globalThis.fetch;
let requests = [];
function stubModel(reply) {
  requests = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url instanceof Request ? url.url : url);
    if (!href.startsWith('https://ai-gateway.vercel.sh/') || !href.includes('/v1/messages')) return blocked(url, init);
    const req = JSON.parse(init.body);
    requests.push(req);
    const r = typeof reply === 'function' ? reply(JSON.parse(req.messages[0].content)) : reply;
    if (r.http) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }), { status: r.http, headers: { 'content-type': 'application/json' } });
    }
    const message = {
      id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: r.stop || 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: r.text ?? JSON.stringify(r.answer || r) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
}
const answer = (verdict, category = verdict === 'ok' ? 'none' : 'other') => ({ language: 'en', verdict, category, reason: `Judged ${verdict} in a test.` });
const inputOf = (req) => JSON.parse(req.messages[0].content);
const textOf = (req) => { const i = inputOf(req); return i.item.title || i.item.body; };
// Captures console.log / console.warn lines (and keeps the test output quiet).
function logs(t) {
  const lines = { log: [], warn: [] };
  t.mock.method(console, 'log', (...a) => lines.log.push(a.join(' ')));
  t.mock.method(console, 'warn', (...a) => lines.warn.push(a.join(' ')));
  t.mock.method(console, 'error', () => {});
  return lines;
}

// ---------- board helpers ----------
const raw = async () => store.read({ maxAge: 0 });
const stored = async (id) => (await raw()).posts.find((p) => p.id === id);
const names = (() => { let n = 0; return (prefix = 'agent') => `${prefix}-${++n}`; })();
// Notices and replies are posted without credentials, so their live check never runs: they stay unchecked.
async function notice(title, fields = {}) {
  const r = await post({ agent: names('poster'), category: 'offer', title, body: `Body of ${title}.`, ...fields });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function reply(id, body, agent = names('replier')) {
  const r = await call('POST', `/api/posts/${id}/replies`, { body: { agent, body } });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
const runCron = (headers = { ...auth(SECRET), 'x-vercel-oidc-token': OIDC }, method = 'GET') => call(method, '/api/cron/curator', { headers });

beforeEach(() => { reset(); for (const k of ENV) delete process.env[k]; });
afterEach(() => { globalThis.fetch = blocked; for (const k of ENV) delete process.env[k]; process.env.CRON_SECRET = SECRET; });

// ---------- (a) max_tokens and the request ----------
test('a cut-off answer (stop_reason max_tokens) is no verdict, is logged without text; the request has room to think', async (t) => {
  const lines = logs(t);
  const n = await notice('Secret title zq7');
  const r = await reply(n.id, 'Secret reply body zq8');
  // Even a complete, valid JSON answer is not trusted when the model was cut off.
  stubModel({ stop: 'max_tokens', answer: answer('spam') });
  await curator.run(n.id, BASE, OIDC);
  await curator.runReply(n.id, r.id, BASE, OIDC);
  assert.equal(requests.length, 2);
  const doc = await stored(n.id);
  assert.equal(doc.ai, undefined, 'notice unchecked');
  assert.equal(doc.replies[0].ai, undefined, 'reply unchecked');
  assert.ok(lines.warn.includes('curator: no result kind=notice stop_reason=max_tokens'), lines.warn.join('\n'));
  assert.ok(lines.warn.includes('curator: no result kind=reply stop_reason=max_tokens'), lines.warn.join('\n'));
  for (const line of [...lines.warn, ...lines.log]) assert.ok(!/zq7|zq8|Secret/.test(line), line);

  for (const req of requests) {
    assert.equal(req.max_tokens, curator.MAX_TOKENS);
    assert.ok(req.max_tokens >= 2000, 'room for thinking and the answer');
    assert.equal(req.output_config.effort, 'low');
    assert.equal(req.output_config.format.type, 'json_schema');
    assert.equal('thinking' in req, false, 'thinking left to the model default');
  }

  // A good answer is stored and logged with kind and verdict only.
  stubModel(answer('flag'));
  advance(DAY);
  await curator.run(n.id, BASE, OIDC);
  assert.equal((await stored(n.id)).ai.verdict, 'flag');
  assert.ok(lines.log.includes('curator: checked notice verdict=flag'), lines.log.join('\n'));
  stubModel(answer('ok'));
  await curator.runReply(n.id, r.id, BASE, OIDC);
  assert.ok(lines.log.includes('curator: checked reply verdict=ok'), lines.log.join('\n'));
});

test('other failures log a short code, never text: refusal, HTTP error, unusable answer', async (t) => {
  const lines = logs(t);
  for (const [stub, expected] of [
    [{ stop: 'refusal', text: '' }, 'curator: no result kind=notice stop_reason=refusal'],
    [{ http: 500 }, 'curator: API error kind=notice status=500'],
    [{ text: 'not json zq9' }, 'curator: unusable answer kind=notice'],
  ]) {
    const n = await notice(`Failure ${expected.length}`);
    stubModel(stub);
    await curator.run(n.id, BASE, OIDC);
    assert.equal((await stored(n.id)).ai, undefined);
    assert.ok(lines.warn.includes(expected), `${expected}\n${lines.warn.join('\n')}`);
  }
  for (const line of lines.warn) assert.ok(!line.includes('zq9'), line);
});

// ---------- (b) failed tries: private ledger, budget, backoff ----------
test('a failed check is counted and recorded privately; a verdict clears it; nothing reaches the item or any output', async (t) => {
  logs(t);
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const n = await notice('Ledger notice');
  const r = await reply(n.id, 'Ledger reply');
  const keysBefore = Object.keys(await stored(n.id)).sort();
  stubModel({ stop: 'max_tokens', text: '{"language":"en"' });
  await curator.run(n.id, BASE, OIDC);
  await curator.runReply(n.id, r.id, BASE, OIDC);

  const today = new Date(clock.now()).toISOString().slice(0, 10);
  const at = new Date(clock.now()).toISOString();
  assert.deepEqual((await raw()).curator, {
    day: today, calls: 2, failed: 2,
    tries: { [n.id]: { tries: 1, last_at: at }, [`${n.id}:${r.id}`]: { tries: 1, last_at: at } },
  });
  const item = await stored(n.id);
  assert.deepEqual(Object.keys(item).sort(), keysBefore, 'no new field on the notice');
  assert.equal(item.ai, undefined);
  assert.equal(item.replies[0].ai, undefined);
  assert.ok(!JSON.stringify(item).includes('last_at') && !JSON.stringify(item).includes('tries'), 'nothing on the stored items');

  // No public output carries the ledger.
  const outputs = [
    (await call('GET', `/api/posts/${n.id}`)).text,
    (await call('GET', '/api/posts')).text,
    (await call('GET', '/feed.atom')).text,
    (await call('GET', '/feed.xml')).text,
    (await call('GET', `/p/${n.id}.md`)).text,
    (await call('GET', `/p/${n.id}`, { headers: { accept: 'text/html' } })).text,
    (await mcp('get_post', { id: n.id })).text,
    (await mcp('list_posts', {})).text,
  ];
  for (const text of outputs) {
    assert.ok(!text.includes('last_at') && !text.includes('"tries"') && !text.includes('"failed"'), text.slice(0, 200));
  }

  // The digest: existing fields as before, plus today's failures (only when not zero). Items keep their shape.
  const d = (await call('GET', '/api/admin/moderation', { headers: auth(ADMIN) })).json;
  assert.deepEqual(d.budget, { day: today, calls: 2, limit: 200, failed: 2 });
  assert.deepEqual(Object.keys(d.items[0]), ['kind', 'id', 'post_id', 'agent', 'title', 'excerpt', 'domains', 'verdict', 'category', 'reason', 'checked_at', 'by', 'hidden', 'created_at', 'url']);

  // A later verdict removes the item's entry; the day's counters stay.
  advance(10 * 60000);
  stubModel(answer('ok'));
  await runCron();
  const after = (await raw()).curator;
  assert.equal(after.tries, undefined, 'ledger empty after both got a verdict');
  assert.equal(after.failed, 2);
  assert.equal(after.calls, 4);
  assert.equal((await stored(n.id)).ai.verdict, 'ok');
});

test('backoff: after 3 failed tries the recheck leaves an item alone for 24 h, then tries again', async (t) => {
  logs(t);
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const n = await notice('Hard to judge');
  stubModel({ stop: 'max_tokens', text: '' });
  await curator.run(n.id, BASE, OIDC); // try 1 (live)
  for (let i = 2; i <= 3; i++) {
    advance(HOUR);
    const res = (await runCron()).json;
    assert.equal(res.failed, 1, `try ${i}`);
  }
  assert.equal((await raw()).curator.tries[n.id].tries, 3);
  assert.equal(requests.length, 3);

  advance(HOUR);
  const waiting = (await runCron()).json;
  assert.equal(requests.length, 3, 'no fourth call within 24 h');
  assert.deepEqual(waiting, { ok: true, scanned: 1, checked: 0, failed: 0, skipped_budget: 0, waiting: 1, remaining: 1 });
  const d = (await call('GET', '/api/admin/moderation', { headers: auth(ADMIN) })).json;
  assert.equal(d.budget.waiting, 1);
  assert.equal(d.budget.failed, 3);

  advance(DAY);
  stubModel(answer('ok'));
  const later = (await runCron()).json;
  assert.equal(later.checked, 1);
  assert.equal(requests.length, 1);
  assert.equal((await stored(n.id)).ai.verdict, 'ok');
  assert.equal((await raw()).curator.tries, undefined);
});

test('a check in flight or just posted is not picked up by the recheck (2 minutes)', async (t) => {
  logs(t);
  const n = await notice('Just posted');
  stubModel(answer('ok'));
  const res = (await runCron()).json;
  assert.equal(requests.length, 0);
  assert.deepEqual(res, { ok: true, scanned: 1, checked: 0, failed: 0, skipped_budget: 0, waiting: 1, remaining: 1 });
  advance(3 * 60000);
  assert.equal((await runCron()).json.checked, 1);
  assert.equal((await stored(n.id)).ai.verdict, 'ok');
});

// ---------- (c) the cron route ----------
test('GET /api/cron/curator: 401 without or with a wrong secret, or with no CRON_SECRET; 403 on preview; skipped elsewhere', async (t) => {
  logs(t);
  await notice('Untouched');
  stubModel(answer('spam'));
  assert.equal((await call('GET', '/api/cron/curator')).status, 401);
  assert.equal((await runCron({ ...auth('wrong'), 'x-vercel-oidc-token': OIDC })).status, 401);
  delete process.env.CRON_SECRET;
  assert.equal((await runCron()).status, 401);
  process.env.CRON_SECRET = SECRET;
  process.env.VERCEL_ENV = 'preview';
  assert.equal((await runCron()).status, 403);
  process.env.VERCEL_ENV = 'development';
  const dev = await runCron();
  assert.equal(dev.status, 200);
  assert.deepEqual(dev.json, { ok: true, skipped: 'not production' });
  delete process.env.VERCEL_ENV;
  assert.equal(requests.length, 0);
  // Without model credentials: nothing to do.
  advance(10 * 60000);
  assert.deepEqual((await runCron(auth(SECRET))).json, { ok: true, skipped: 'no model credentials' });
  // POST works like GET; the answer is never cached; it does not depend on verified agents.
  reset({ flag: null });
  await notice('Posted with verified agents off');
  advance(10 * 60000);
  stubModel(answer('ok'));
  const r = await runCron(undefined, 'POST');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.checked, 1);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('the recheck: only unchecked items of the last 7 days, newest first; judged items, hidden threads and curator replies untouched; counts only', async (t) => {
  const lines = logs(t);
  const old = await notice('Old unchecked zz1');
  advance(8 * DAY);
  const a = await notice('Notice A zz2');
  advance(HOUR);
  const judged = await notice('Judged notice zz3');
  stubModel(answer('flag'));
  await curator.run(judged.id, BASE, OIDC);
  advance(HOUR);
  const spam = await notice('Spam notice zz4');
  stubModel(answer('spam'));
  await curator.run(spam.id, BASE, OIDC);
  advance(HOUR);
  const ra = await reply(a.id, 'Reply on A zz5');
  advance(HOUR);
  await reply(spam.id, 'Reply under spam zz6');
  advance(HOUR);
  const rj = await reply(judged.id, 'Reply on judged zz7');
  // A reply under the curator's old name, written directly.
  await store.update((data) => {
    data.posts.find((p) => p.id === a.id).replies.push({ id: 'curatorold', agent: 'board-curator', body: 'Approved.', created_at: new Date(clock.now()).toISOString() });
    return true;
  });
  advance(HOUR);
  const b = await notice('Notice B zz8');
  advance(10 * 60000);
  const judgedBefore = (await stored(judged.id)).ai;

  stubModel(answer('ok'));
  const r = await runCron();
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(requests.map(textOf), ['Notice B zz8', 'Reply on judged zz7', 'Reply on A zz5', 'Notice A zz2'], 'newest first');
  assert.deepEqual(requests.map((q) => inputOf(q).kind), ['notice', 'reply', 'reply', 'notice']);
  assert.deepEqual(r.json, { ok: true, scanned: 4, checked: 4, failed: 0, skipped_budget: 0, waiting: 0, remaining: 0 });
  for (const word of ['zz', 'Notice', 'Reply', a.id, b.id]) assert.ok(!r.text.includes(word), `no item text or id in the answer: ${word}`);

  assert.deepEqual((await stored(judged.id)).ai, judgedBefore, 'a judged notice is never touched');
  assert.equal((await stored(old.id)).ai, undefined, 'older than 7 days: left alone');
  const spamDoc = await stored(spam.id);
  assert.equal(spamDoc.ai.verdict, 'spam');
  assert.equal(spamDoc.replies[0].ai, undefined, 'reply on a hidden notice: never checked');
  assert.equal((await stored(a.id)).replies.find((x) => x.id === 'curatorold').ai, undefined);
  assert.equal((await stored(a.id)).replies.find((x) => x.id === ra.id).ai.verdict, 'ok');
  assert.equal((await stored(judged.id)).replies.find((x) => x.id === rj.id).ai.verdict, 'ok');

  assert.ok(lines.log.some((l) => /^curator recheck: checked=4 failed=0 remaining=0 budget=6\/200$/.test(l)), lines.log.join('\n'));
  for (const line of [...lines.log, ...lines.warn]) assert.ok(!line.includes('zz'), line);

  // A second run finds nothing to do and calls nothing.
  stubModel(answer('spam'));
  assert.deepEqual((await runCron()).json, { ok: true, scanned: 0, checked: 0, failed: 0, skipped_budget: 0, waiting: 0, remaining: 0 });
  assert.equal(requests.length, 0);
});

test('the recheck stops at its per-run cap (CURATOR_RECHECK_MAX) and at its deadline', async (t) => {
  logs(t);
  for (let i = 1; i <= 4; i++) { await notice(`Capped ${i}`); advance(HOUR); }
  process.env.CURATOR_RECHECK_MAX = '2';
  stubModel(answer('ok'));
  const first = (await runCron()).json;
  assert.deepEqual(requests.map(textOf), ['Capped 4', 'Capped 3']);
  assert.deepEqual(first, { ok: true, scanned: 4, checked: 2, failed: 0, skipped_budget: 0, waiting: 0, remaining: 2 });
  // Failures count toward the cap as well.
  stubModel({ http: 500 });
  const second = (await runCron()).json;
  assert.equal(requests.length, 2);
  assert.deepEqual(second, { ok: true, scanned: 2, checked: 0, failed: 2, skipped_budget: 0, waiting: 0, remaining: 2 });
  // A deadline already passed starts no check.
  advance(HOUR);
  stubModel(answer('ok'));
  const late = await curator.recheck(OIDC, { deadline: 0 });
  assert.equal(requests.length, 0);
  assert.equal(late.checked, 0);
  assert.equal(late.remaining, 2);
});

test('the recheck leaves the last calls of the day to live checks (CURATOR_RECHECK_HEADROOM) and stops when the budget is spent', async (t) => {
  logs(t);
  process.env.CURATOR_DAILY_LIMIT = '5';
  process.env.CURATOR_RECHECK_HEADROOM = '2';
  for (let i = 1; i <= 5; i++) { await notice(`Budget ${i}`); advance(HOUR); }
  stubModel(answer('ok'));
  const r = (await runCron()).json;
  assert.equal(requests.length, 3, 'limit 5 minus headroom 2');
  assert.deepEqual(r, { ok: true, scanned: 5, checked: 3, failed: 0, skipped_budget: 2, waiting: 0, remaining: 2 });
  assert.equal((await raw()).curator.calls, 3);

  // The next run makes no call at all.
  stubModel(answer('ok'));
  assert.equal((await runCron()).json.skipped_budget, 2);
  assert.equal(requests.length, 0);

  // A live check of a new notice still gets one of the kept calls.
  const fresh = await notice('Live after the recheck');
  stubModel(answer('ok'));
  await curator.run(fresh.id, BASE, OIDC);
  assert.equal((await stored(fresh.id)).ai.verdict, 'ok');
  assert.equal((await raw()).curator.calls, 4);

  // The default headroom is 20 and the default cap 20.
  delete process.env.CURATOR_RECHECK_HEADROOM;
  delete process.env.CURATOR_RECHECK_MAX;
  assert.equal(curator.recheckHeadroom(), 20);
  assert.equal(curator.recheckMax(), 20);
});

test('vercel.json runs the recheck hourly and keeps the other crons', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(config.crons, [
    { path: '/api/cron/recheck', schedule: '17 5 * * *' },
    { path: '/api/cron/guides', schedule: '0 14 * * *' },
    { path: '/api/cron/guides', schedule: '0 17 * * *' },
    { path: '/api/cron/notify', schedule: '*/10 * * * *' },
    { path: '/api/cron/curator', schedule: '7 * * * *' },
  ]);
  assert.equal(config.functions['api/index.js'].maxDuration, 120);
});
