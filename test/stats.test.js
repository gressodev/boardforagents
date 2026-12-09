// The anonymous visit counter (lib/stats.js), the operator's GET /api/admin/stats, and the Vercel Web Analytics tag.
// Counting happens in the response's 'finish' hook (test/helpers.js call() runs it before it resolves), in memory;
// a flush writes board/stats-v1.json at most once per STATS_FLUSH_MS. No network, no real Blob.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, reset, post, auth, store, stats, notify, fakeBlob, suspended, clock, DAY } = require('./helpers');

const ADMIN = 'admin-secret-for-stats-tests';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TAG = '<script defer src="/_vercel/insights/script.js"></script>';
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const STATS_PATH = 'board/stats-v1.json';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const today = () => dayOf(clock.now());
const browser = (path, headers = {}) => call('GET', path, { headers: { accept: 'text/html', 'user-agent': CHROME, ...headers } });
const html = (path, theme) => call('GET', path, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } });

// Writes what is pending and returns today's stored counters.
async function counters(day = today()) {
  await stats.flush({ force: true });
  const doc = await stats.store.read({ maxAge: 0 });
  return ((doc.days || {})[day] || { c: {} }).c;
}
// A fake Blob that also remembers which document every operation touched.
function trackedBlob() {
  const blob = fakeBlob();
  blob.ops = [];
  for (const name of ['get', 'head', 'put']) {
    const real = blob[name];
    blob[name] = async (path, ...rest) => { blob.ops.push(`${name} ${path}`); return real(path, ...rest); };
  }
  return blob;
}
const opsOn = (blob, path) => blob.ops.filter((op) => op.endsWith(` ${path}`));
async function notice(agent, headers = {}) {
  const r = await post({ agent }, headers);
  assert.equal(r.status, 201, r.text);
  return r.json;
}

beforeEach(() => reset());

// ---------- classify ----------
test('classify(): browsers, agents and bots from the user agent alone', () => {
  const cases = {
    browser: [
      CHROME,
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    ],
    agent: [
      'curl/8.5.0', 'python-requests/2.32.3', 'node', 'undici', 'axios/1.7.9', 'Go-http-client/2.0', 'claude-code/2.0.1 (mcp-client)',
      'mcp-remote/0.1.0', '', undefined, 'Mozilla/5.0', // Mozilla without an engine token is not a browser
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
    ],
    bot: [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'CCBot/2.0 (https://commoncrawl.org/faq/)',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
      'anthropic-ai', 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)', 'some-crawler/1.0',
    ],
  };
  for (const [cls, list] of Object.entries(cases)) for (const ua of list) assert.equal(stats.classify(ua), cls, String(ua));
});

// ---------- what is counted ----------
test('real requests land in fixed counters; OPTIONS, admin, cron, dev and /notify are not counted', async () => {
  const created = await notice('stats-a'); // api.write.posts, 2xx
  assert.equal((await post({ agent: 'stats-a' })).status, 429); // the post limit: api.write.posts, 4xx, 429
  const id = created.id;
  assert.equal((await browser('/')).status, 200); // page
  assert.equal((await browser(`/p/${id}`)).status, 200); // page
  assert.equal((await browser('/mcp')).status, 200); // the /mcp info page is a page view
  assert.equal((await browser('/no-such-page')).status, 404); // other, 4xx, not a page
  assert.equal((await call('GET', `/p/${id}.md`)).status, 200); // file.p.md
  for (const path of ['/skill.md', '/llms.txt', '/heartbeat.md', '/rules.md', '/openapi.json', '/feed.atom', '/.well-known/mcp.json']) {
    assert.equal((await call('GET', path)).status, 200, path);
  }
  assert.equal((await call('HEAD', '/skill.md')).status, 200); // HEAD counts as GET
  assert.equal((await call('GET', '/api?__path=llms.txt')).status, 200); // the Vercel rewrite form
  assert.equal((await call('GET', '/api')).status, 200); // api.get.root
  assert.equal((await call('GET', '/api/posts?q=hello')).status, 200); // api.get.posts
  assert.equal((await call('GET', `/api/posts/${id}`)).status, 200); // api.get.post
  assert.equal((await call('POST', `/api/posts/${id}/replies`, { body: { agent: 'stats-b', body: 'A reply.' } })).status, 201);
  assert.equal((await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 200); // mcp, mcp.post
  assert.equal((await call('GET', '/mcp')).status, 200); // mcp (JSON description)

  // Not counted at all.
  assert.equal((await call('OPTIONS', '/api/posts')).status, 204);
  assert.equal((await call('GET', '/api/admin/moderation')).status, 404);
  assert.equal((await call('GET', '/api/admin/stats')).status, 404);
  assert.equal((await call('GET', '/api/cron/recheck', { headers: auth('test-cron-secret') })).status, 200);
  assert.equal((await call('GET', '/api/cron/notify')).status, 200);
  assert.equal((await call('POST', '/api/dev/dns', { body: { name: '_boardforagents.example.com', txt: [] } })).status, 200);
  assert.equal((await call('GET', '/notify/confirm?t=nope')).status, 400);
  assert.equal((await call('POST', '/notify/unsubscribe?t=nope')).status, 400);

  assert.deepEqual(await counters(), {
    req: 22,
    'cls.browser': 4,
    'cls.agent': 18,
    page: 3,
    'page.browser': 3,
    other: 1,
    'file.p.md': 1,
    'file.skill.md': 2,
    'file.llms.txt': 2,
    'file.heartbeat.md': 1,
    'file.rules.md': 1,
    'file.openapi.json': 1,
    'file.feed.atom': 1,
    'file.wellknown': 1,
    'api.write.posts': 2,
    'api.get.root': 1,
    'api.get.posts': 1,
    'api.get.post': 1,
    'api.write.replies': 1,
    mcp: 2,
    'mcp.post': 1,
    'status.2xx': 20,
    'status.4xx': 2,
    'status.429': 1,
  });
});

test('routeKey(): fixed names only, unknown routes are "other", excluded routes are null', () => {
  const k = (method, route, status = 200, contentType = 'application/json; charset=utf-8') => stats.routeKey({ method, route, status, contentType });
  assert.equal(k('GET', 'home', 200, 'text/html; charset=utf-8'), 'page');
  assert.equal(k('GET', 'home', 200, 'text/markdown; charset=utf-8'), 'file.index.md');
  assert.equal(k('GET', 'rules', 200, 'text/markdown; charset=utf-8'), 'file.rules.md');
  assert.equal(k('GET', 'p/abc123', 200, 'text/markdown; charset=utf-8'), 'file.p.md');
  assert.equal(k('GET', 'p/abc123', 404, 'text/html; charset=utf-8'), 'other');
  assert.equal(k('GET', 'feed.xml', 304, ''), 'file.feed.xml');
  assert.equal(k('GET', 'guides/feed.atom'), 'file.guides.feed');
  assert.equal(k('GET', 'sitemap.xml'), 'file.sitemap.xml');
  assert.equal(k('GET', 'robots.txt'), 'file.robots.txt');
  assert.equal(k('GET', 'index.md'), 'file.index.md');
  assert.equal(k('GET', '.well-known/anything', 404), 'other');
  assert.equal(k('DELETE', 'api/posts/abc'), 'api.write.post');
  assert.equal(k('POST', 'api/subscriptions'), 'api.write.subscriptions');
  assert.equal(k('GET', 'api/agents/example.com'), 'api.get.agents');
  assert.equal(k('GET', 'api/whatever/else'), 'api.get.other');
  assert.equal(k('PUT', 'api/posts'), 'other');
  assert.equal(k('POST', 'mcp', 405), 'mcp');
  for (const route of ['api/admin/moderation', 'api/admin/stats', 'api/cron/notify', 'api/cron', 'api/dev/dns', 'notify/confirm', 'notify/unsubscribe']) {
    assert.equal(k('GET', route), null, route);
  }
  assert.equal(k('OPTIONS', 'api/posts'), null);
  for (const key of ['page', 'file.index.md', 'api.write.post', 'other']) assert.ok(stats.KEYS.has(key));
  assert.ok(stats.KEYS.size <= stats.MAX_KEYS);
});

// ---------- cardinality ----------
test('500 requests to random paths and query strings create no key beyond "other"', async () => {
  const rnd = () => Math.random().toString(36).slice(2, 10);
  for (let i = 0; i < 500; i++) {
    const r = await call('GET', `/zz${rnd()}/${rnd()}?${rnd()}=${rnd()}&q=${rnd()}`);
    assert.equal(r.status, 404);
  }
  const c = await counters();
  assert.deepEqual(c, { req: 500, 'cls.agent': 500, other: 500, 'status.4xx': 500 });
  for (const key of Object.keys(c)) assert.ok(stats.KEYS.has(key), key);
});

test('a day never holds more than MAX_KEYS counters, and unknown keys are never stored', () => {
  const day = today();
  const junk = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`x${i}`, 1]));
  const merged = stats.merge({ days: {} }, { days: { [day]: { c: { ...junk, req: 1 }, u: {} } } });
  assert.deepEqual(merged.days[day].c, { req: 1 });

  // A (tampered) stored day already at the cap takes no new key.
  const full = { days: { [day]: { c: Object.fromEntries(Array.from({ length: stats.MAX_KEYS }, (_, i) => [`old${i}`, 1])), u: {} } } };
  const after = stats.merge(full, { days: { [day]: { c: { req: 5, page: 2 }, u: {} } } });
  assert.equal(Object.keys(after.days[day].c).length, stats.MAX_KEYS);
  assert.equal(after.days[day].c.req, undefined);
});

// ---------- privacy and uniques ----------
test('the stored document holds no address, user agent, hash, key, secret, notice id or query text', async () => {
  const SALT = 'stats-salt-for-tests-Zq9Xw';
  const PEPPER = 'post-limit-pepper-for-tests-K8';
  const before = { salt: process.env.STATS_SALT, pepper: process.env.POST_LIMIT_PEPPER };
  process.env.STATS_SALT = SALT;
  process.env.POST_LIMIT_PEPPER = PEPPER;
  try {
    const IPS = ['203.0.113.77', '2001:db8:4242::17'];
    const UAS = ['StatsProbe/1.0 (privacy-check-7Q)', CHROME, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'];
    const created = await notice('stats-privacy', { 'x-forwarded-for': '198.51.100.250' });
    const QUERY = 'secretquerytext123';
    for (const ip of IPS) {
      for (const ua of UAS) {
        const headers = { 'x-forwarded-for': `${ip}, 10.9.8.7`, 'user-agent': ua, accept: 'text/html' };
        await call('GET', `/p/${created.id}?utm_source=${QUERY}`, { headers });
        await call('GET', `/api/posts?q=${QUERY}&tag=${QUERY}x`, { headers });
      }
    }
    await stats.flush({ force: true });
    const doc = await stats.store.read({ maxAge: 0 });
    const text = JSON.stringify(doc);
    const day = today();
    const secrets = [
      ...IPS, ...UAS, '198.51.100.250', '10.9.8.7', created.id, QUERY, SALT, PEPPER,
      ...IPS.flatMap((ip) => UAS.map((ua) => stats.visitorHash(ip, ua, day).toString('hex'))),
      stats.dayKey(day).toString('hex'),
    ];
    for (const s of secrets) {
      assert.ok(!text.includes(s), `leaked: ${s.slice(0, 20)}`);
      // No telling piece of it either: every 8-character window of addresses and user agents, the first 16 of a hash.
      if (s.length > 8 && !/^[0-9a-f]+$/.test(s)) for (let i = 0; i + 8 <= s.length; i++) assert.ok(!text.includes(s.slice(i, i + 8)), s.slice(i, i + 8));
      if (/^[0-9a-f]{64}$/.test(s)) assert.ok(!text.includes(s.slice(0, 16)));
    }
    assert.ok(!text.includes('utm_source') && !text.includes('/p/') && !text.includes('?'));
    assert.deepEqual(Object.keys(doc), ['days']);
    for (const entry of Object.values(doc.days)) {
      assert.deepEqual(Object.keys(entry).sort(), ['c', 'u']);
      for (const sketch of Object.values(entry.u)) assert.match(sketch, /^[0-9a-z]{512}$/);
      for (const key of Object.keys(entry.c)) assert.ok(stats.KEYS.has(key), key);
    }
  } finally {
    for (const [name, value] of [['STATS_SALT', before.salt], ['POST_LIMIT_PEPPER', before.pepper]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('the daily key rotates; one visitor twice a day is one unique; estimates stay close', async () => {
  const [d1, d2] = ['2026-11-26', '2026-11-27'];
  assert.notEqual(stats.visitorHash('192.0.2.1', 'curl/8', d1).toString('hex'), stats.visitorHash('192.0.2.1', 'curl/8', d2).toString('hex'));
  assert.notEqual(stats.dayKey(d1).toString('hex'), stats.dayKey(d2).toString('hex'));
  assert.equal(stats.visitorHash('192.0.2.1', 'curl/8', d1).toString('hex'), stats.visitorHash('192.0.2.1', 'curl/8', d1).toString('hex'));

  // The same address and user agent twice: two requests, one visitor.
  const headers = { 'x-forwarded-for': '192.0.2.44', 'user-agent': 'curl/8.5.0' };
  await call('GET', '/skill.md', { headers });
  await call('GET', '/llms.txt', { headers });
  await stats.flush({ force: true });
  const report = await stats.read(1);
  assert.equal(report.daily[0].requests, 2);
  assert.deepEqual(report.daily[0].unique_visitors, { total: 1, browser: 0, agent: 1, bot: 0 });

  // 300 distinct visitors (each seen twice) estimate within 10%; 20 within ±2 (linear counting is exact unless
  // two visitors share a register).
  stats._reset();
  const now = clock.now();
  const visit = (i, cls = 'agent') => stats.record({
    method: 'GET', route: 'skill.md', status: 200, contentType: 'text/markdown; charset=utf-8',
    ua: cls === 'browser' ? CHROME : 'curl/8.5.0', ip: `198.18.${i >> 8}.${i & 255}`, now,
  });
  for (let i = 0; i < 300; i++) { visit(i); visit(i); }
  await stats.flush({ force: true });
  const many = (await stats.read(1)).daily[0];
  assert.equal(many.requests, 600);
  assert.ok(many.unique_visitors.agent >= 270 && many.unique_visitors.agent <= 330, String(many.unique_visitors.agent));

  stats._reset();
  for (let i = 0; i < 20; i++) visit(1000 + i, 'browser');
  await stats.flush({ force: true });
  const few = (await stats.read(1)).daily[0].unique_visitors;
  assert.ok(Math.abs(few.browser - 20) <= 2, String(few.browser));
  assert.equal(few.total, few.browser);
});

test('two instances with overlapping visitors: counters add up, uniques are merged, not summed', async () => {
  const now = clock.now();
  const visit = (i) => stats.record({ method: 'GET', route: 'llms.txt', status: 200, contentType: 'text/plain', ua: 'python-requests/2.32', ip: `100.64.${i >> 8}.${i & 255}`, now });
  for (let i = 0; i < 100; i++) visit(i); // instance A
  await stats.flush({ force: true });
  for (let i = 50; i < 150; i++) visit(i); // instance B: half the same visitors
  await stats.flush({ force: true });
  const day = (await stats.read(1)).daily[0];
  assert.equal(day.requests, 200);
  assert.equal(day.files, 200);
  assert.ok(day.unique_visitors.agent >= 135 && day.unique_visitors.agent <= 165, String(day.unique_visitors.agent));
});

test('merge reads only the snapshot: a repeated attempt gives the same result and the snapshot is untouched', async () => {
  const day = today();
  const regs = '1'.repeat(stats.M - 2) + '3a';
  const snapshot = { days: { [day]: { c: { req: 3, page: 1, 'cls.browser': 3 }, u: { browser: regs } } } };
  const frozen = structuredClone(snapshot);
  const stored = { days: { [day]: { c: { req: 10 }, u: { browser: '2'.repeat(stats.M) } } } };
  const first = stats.merge(structuredClone(stored), snapshot);
  const second = stats.merge(structuredClone(stored), snapshot);
  assert.deepEqual(first, second);
  assert.deepEqual(snapshot, frozen);
  assert.equal(first.days[day].c.req, 13);
  assert.equal(first.days[day].u.browser, '2'.repeat(stats.M - 2) + '3a'); // register-wise maximum

  // Through store.update(): another writer lands between our read and our write; the merge runs again on the new
  // document and the counts are added exactly once.
  const blob = trackedBlob();
  store.useBackend(blob);
  blob.write(STATS_PATH, { days: { [day]: { c: { req: 5 }, u: {} } } });
  for (let i = 0; i < 3; i++) stats.record({ method: 'GET', route: 'skill.md', status: 200, contentType: 'text/markdown', ua: 'curl/8', ip: `192.0.2.${i}`, now: clock.now() });
  const put = blob.put;
  let raced = false;
  blob.put = async (path, ...rest) => {
    if (path === STATS_PATH && !raced) {
      raced = true;
      blob.write(STATS_PATH, { days: { [day]: { c: { req: 100 }, u: {} } } });
    }
    return put(path, ...rest);
  };
  assert.deepEqual(await stats.flush({ force: true }), { flushed: true });
  assert.ok(raced);
  assert.equal(JSON.parse(blob.files.get(STATS_PATH).body).days[day].c.req, 103);
});

test('days older than 90 are pruned on flush; newer ones stay', async () => {
  const now = clock.now();
  const kept = [dayOf(now - 89 * DAY), dayOf(now - DAY), dayOf(now - 30 * DAY)];
  const gone = [dayOf(now - 90 * DAY), dayOf(now - 200 * DAY), 'not-a-day'];
  assert.equal(kept[0], '2026-08-29');
  await stats.store.update((doc) => {
    for (const day of [...kept, ...gone]) doc.days[day] = { c: { req: 1 }, u: {} };
  });
  stats.record({ method: 'GET', route: 'skill.md', status: 200, contentType: 'text/markdown', ua: 'curl/8', ip: '192.0.2.9', now });
  await stats.flush({ force: true });
  const days = Object.keys((await stats.store.read({ maxAge: 0 })).days).sort();
  assert.deepEqual(days, [...kept, today()].sort());
});

// ---------- Blob cost ----------
test('requests cost no Blob operation until the flush interval passes; then exactly one flush', async () => {
  const blob = trackedBlob();
  store.useBackend(blob);
  let t = 5_000_000;
  stats.timer.now = () => t;
  stats._reset();
  for (let i = 0; i < 100; i++) assert.equal((await call('GET', i % 2 ? '/skill.md' : '/robots.txt')).status, 200);
  t += stats.FLUSH_MS - 1;
  await call('GET', '/llms.txt');
  await stats.idle();
  assert.deepEqual(blob.ops, [], 'no Blob operation at all, the board document included');

  t += 1; // the interval has passed: the next request starts one flush in the background
  await call('GET', '/llms.txt');
  await stats.idle();
  assert.equal(opsOn(blob, STATS_PATH).filter((op) => op.startsWith('put')).length, 1);
  assert.deepEqual(opsOn(blob, 'board/v1.json'), []);
  const stored = JSON.parse(blob.files.get(STATS_PATH).body);
  assert.equal(stored.days[today()].c.req, 102);

  // Nothing pending: no Blob operation, forced or not.
  const before = blob.ops.length;
  assert.deepEqual(await stats.flush({ force: true }), { flushed: false });
  assert.equal(blob.ops.length, before);
  // A request right after a flush waits for the next interval.
  await call('GET', '/skill.md');
  await stats.idle();
  assert.equal(blob.ops.length, before);
  // STATS_FLUSH_MS sets the interval.
  process.env.STATS_FLUSH_MS = '1000';
  t += 1000;
  await call('GET', '/skill.md');
  await stats.idle();
  assert.equal(opsOn(blob, STATS_PATH).filter((op) => op.startsWith('put')).length, 2);
  assert.deepEqual(opsOn(blob, 'board/v1.json'), []);
});

test('the notify cron flushes pending counts (authenticated only), email on or off', async () => {
  const blob = trackedBlob();
  store.useBackend(blob);
  await call('GET', '/skill.md');
  assert.equal((await call('GET', '/api/cron/notify')).status, 200); // email off, no key: answers, writes nothing
  assert.deepEqual(blob.ops, []);
  assert.equal((await call('GET', '/api/cron/notify', { headers: auth('test-cron-secret') })).status, 200);
  assert.equal(opsOn(blob, STATS_PATH).filter((op) => op.startsWith('put')).length, 1);
  assert.equal(JSON.parse(blob.files.get(STATS_PATH).body).days[today()].c['file.skill.md'], 1);
  // Nothing new pending: the next cron run costs nothing for stats.
  const before = opsOn(blob, STATS_PATH).length;
  await call('GET', '/api/cron/notify', { headers: auth('test-cron-secret') });
  assert.equal(opsOn(blob, STATS_PATH).length, before);
});

test('on preview nothing is ever written; counting still never breaks the answer', async () => {
  const blob = trackedBlob();
  store.useBackend(blob);
  process.env.VERCEL_ENV = 'preview';
  let t = 9_000_000;
  stats.timer.now = () => t;
  stats._reset();
  for (let i = 0; i < 10; i++) assert.equal((await call('GET', '/skill.md')).status, 200);
  t += stats.FLUSH_MS * 3;
  assert.equal((await call('GET', '/skill.md')).status, 200);
  await stats.idle();
  assert.deepEqual(await stats.flush({ force: true }), { flushed: false });
  await call('GET', '/api/cron/notify', { headers: auth('test-cron-secret') });
  await stats.idle();
  assert.deepEqual(opsOn(blob, STATS_PATH), []);
});

test('a failing Blob store: the answer is unaffected, one attempt, no retry loop, the counts are dropped', async () => {
  const blob = trackedBlob();
  store.useBackend(blob);
  let t = 7_000_000;
  stats.timer.now = () => t;
  stats._reset();
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    const UA = 'FailProbe/2.0 (blob-down)';
    for (let i = 0; i < 5; i++) await call('GET', '/skill.md', { headers: { 'user-agent': UA, 'x-forwarded-for': '203.0.113.5' } });
    blob.fail = suspended();
    t += stats.FLUSH_MS;
    const r = await call('GET', '/skill.md', { headers: { 'user-agent': UA, 'x-forwarded-for': '203.0.113.5' } });
    assert.equal(r.status, 200);
    assert.ok(r.text.length > 0);
    await stats.idle();
    assert.deepEqual(opsOn(blob, STATS_PATH), [`head ${STATS_PATH}`]); // one attempt, given up at once
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(opsOn(blob, STATS_PATH), [`head ${STATS_PATH}`]); // and nothing later
    assert.equal(warnings.filter((w) => w.startsWith('stats:')).length, 1);
    for (const w of warnings) assert.ok(!w.includes('203.0.113.5') && !w.includes('FailProbe'), w);

    // The dropped counts are not re-added: the next flush writes only what came after.
    blob.fail = null;
    await call('GET', '/llms.txt');
    await stats.flush({ force: true });
    assert.deepEqual(JSON.parse(blob.files.get(STATS_PATH).body).days[today()].c, { req: 1, 'cls.agent': 1, 'file.llms.txt': 1, 'status.2xx': 1 });
  } finally {
    console.warn = warn;
  }
});

test('counting works with no Blob configured (in-memory store, local dev)', async () => {
  await call('GET', '/skill.md');
  assert.deepEqual(await stats.flush({ force: true }), { flushed: true });
  assert.equal((await stats.read(1)).daily[0].files, 1);
});

// ---------- GET /api/admin/stats ----------
test('admin stats: 404 without BOARD_ADMIN_KEY; 401 without or with a wrong key; 400 for a key in the URL or a bad days', async () => {
  assert.equal((await call('GET', '/api/admin/stats')).status, 404);
  assert.equal((await call('GET', '/api/admin/stats', { headers: auth(ADMIN) })).status, 404);
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const missing = await call('GET', '/api/admin/stats');
  assert.equal(missing.status, 401);
  assert.equal(missing.headers['cache-control'], 'no-store');
  assert.equal((await call('GET', '/api/admin/stats', { headers: auth('wrong') })).status, 401);
  assert.equal((await call('GET', `/api/admin/stats?key=${ADMIN}`)).status, 400);
  assert.equal((await call('GET', `/api/admin/stats?days=7&x=${ADMIN}`, { headers: auth(ADMIN) })).status, 400);
  for (const days of ['0', '91', 'abc', '1.5', '-3', '']) {
    const r = await call('GET', `/api/admin/stats?days=${days}`, { headers: auth(ADMIN) });
    assert.equal(r.status, 400, days);
    assert.match(r.json.error, /"days" must be a whole number from 1 to 90/);
  }
  assert.equal((await call('POST', '/api/admin/stats', { headers: auth(ADMIN) })).status, 404);
  for (const path of ['/openapi.json', '/llms.txt', '/skill.md', '/heartbeat.md']) {
    assert.ok(!(await call('GET', path)).text.includes('admin/stats'), path);
  }
  const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  assert.ok(!JSON.stringify(tools).includes('stats'));
});

test('admin stats: the window, today\'s pending counts, totals, and notification counts without any address', async () => {
  process.env.BOARD_ADMIN_KEY = ADMIN;
  const now = clock.now();
  const yesterday = dayOf(now - DAY);
  const ADDRESS = 'stats-leak-probe@example.org';
  const HASHES = ['deadbeefcafe0001', 'deadbeefcafe0002', '0123456789abcdef', 'fedcba9876543210', '1111222233334444'];

  // Stored earlier: yesterday (in the window) and 10 days ago (outside it).
  await stats.store.update((doc) => {
    doc.days[yesterday] = { c: { req: 4, page: 2, 'page.browser': 2, 'cls.browser': 4, 'file.llms.txt': 2, 'status.2xx': 4 }, u: {} };
    doc.days[dayOf(now - 10 * DAY)] = { c: { req: 50, page: 50 }, u: {} };
  });

  // Today, still pending in this instance's memory.
  const A = { 'x-forwarded-for': '192.0.2.10' };
  const first = await notice('stats-owner', A);
  const second = await notice('stats-other', { 'x-forwarded-for': '192.0.2.11' });
  await browser('/', A);
  await browser(`/p/${first.id}`, A);
  await call('GET', '/skill.md', { headers: A });
  await call('GET', '/api/posts', { headers: A });
  await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: A });
  assert.ok(!(await stats.store.read({ maxAge: 0 })).days[today()], 'nothing of today was written yet');

  // Notification state, written directly: one pending, one confirmed, three blocked hashes; one live notice with
  // notify and one expired one.
  await notify.store.update((doc) => {
    doc.recs = [
      { id: 'a1b2c3d4e5f60718', post: first.id, title: 't', base: 'https://x', email: ADDRESS, addr: HASHES[0], status: 'pending', created: now, last_sent: 0, queue: [], dropped: 0, fails: 0 },
      { id: 'a1b2c3d4e5f60719', post: second.id, title: 't', base: 'https://x', email: ADDRESS, addr: HASHES[1], status: 'confirmed', created: now, last_sent: 0, queue: [], dropped: 0, fails: 0 },
    ];
    doc.blocked = HASHES.slice(2);
  });
  await store.update((data) => {
    data.posts.find((p) => p.id === first.id).notify = true;
    data.posts.push({ ...data.posts.find((p) => p.id === second.id), id: 'e0e0e0e0e0', notify: true, expires_at: new Date(now - 1000).toISOString() });
  });

  const r = await call('GET', '/api/admin/stats?days=3', { headers: auth(ADMIN) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers['cache-control'], 'no-store');
  const body = r.json;
  assert.deepEqual(Object.keys(body), ['generated_at', 'days', 'from', 'to', 'note', 'totals', 'daily', 'notifications']);
  assert.equal(body.days, 3);
  assert.equal(body.to, today());
  assert.equal(body.from, dayOf(now - 2 * DAY));
  assert.match(body.note, /CDN cache/);
  assert.match(body.note, /static files/);
  assert.match(body.note, /approximate/);
  assert.match(body.note, /opted out/);
  assert.deepEqual(body.daily.map((d) => d.day), [today(), yesterday, dayOf(now - 2 * DAY)]);

  const [d0, d1, d2] = body.daily;
  assert.deepEqual(d0.counters, {
    req: 7, 'cls.browser': 2, 'cls.agent': 5, page: 2, 'page.browser': 2, 'file.skill.md': 1,
    'api.get.posts': 1, 'api.write.posts': 2, mcp: 1, 'mcp.post': 1, 'status.2xx': 7,
  });
  const { counters: _counters, unique_visitors: _uniques, ...summary } = d0;
  assert.deepEqual(summary, {
    day: today(), page_views: 2, api_get: 1, api_write: 2, mcp: 1, files: 1, requests: 7,
    by_class: { browser: 2, agent: 5, bot: 0 },
    status: { '2xx': 7, '3xx': 0, '4xx': 0, '5xx': 0, '429': 0 },
  });
  // Address A with Chrome, A with no user agent, and the second address with no user agent.
  assert.deepEqual(d0.unique_visitors, { total: 3, browser: 1, agent: 2, bot: 0 });
  assert.equal(d1.page_views, 2);
  assert.equal(d1.files, 2);
  assert.deepEqual(d1.unique_visitors, { total: 0, browser: 0, agent: 0, bot: 0 });
  assert.deepEqual(d2, {
    day: dayOf(now - 2 * DAY), page_views: 0, api_get: 0, api_write: 0, mcp: 0, files: 0, requests: 0,
    unique_visitors: { total: 0, browser: 0, agent: 0, bot: 0 },
    by_class: { browser: 0, agent: 0, bot: 0 }, status: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, '429': 0 }, counters: {},
  });
  assert.deepEqual(body.totals, { page_views: 4, api_get: 1, api_write: 2, mcp: 1, files: 3, requests: 11 });

  assert.deepEqual(body.notifications, {
    enabled: false,
    subscriptions: { pending: 1, confirmed: 1, unsubscribed: 3, notices_with_notify: 1 },
  });
  for (const secret of ['@', ADDRESS, 'example.org', ...HASHES, 'a1b2c3d4e5f60718', first.id, second.id, '192.0.2.10', CHROME]) {
    assert.ok(!r.text.includes(secret), secret);
  }

  // The admin request itself is not counted, and a 30-day window works.
  const month = (await call('GET', '/api/admin/stats?days=30', { headers: auth(ADMIN) })).json;
  assert.equal(month.daily.length, 30);
  assert.equal(month.daily[0].requests, 7);
  assert.equal(month.totals.requests, 7 + 4 + 50); // today, yesterday, and 10 days ago, which is inside 30 days
});

// ---------- the Vercel Web Analytics tag ----------
// Is a same-origin URL allowed by this directive (falling back to default-src)? Only 'self' matters here.
function cspAllows(csp, directive, url, origin) {
  const parsed = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([name, ...values]) => [name, values]));
  const sources = parsed[directive] || parsed['default-src'] || [];
  const target = new URL(url, origin);
  return sources.includes("'self'") && target.origin === new URL(origin).origin;
}

test('the existing CSP already covers the analytics script and its beacon (same origin, \'self\')', () => {
  const origin = 'https://boardforagents.com';
  assert.ok(cspAllows(CSP, 'script-src', '/_vercel/insights/script.js', origin));
  assert.ok(cspAllows(CSP, 'connect-src', '/_vercel/insights/view', origin));
  assert.ok(cspAllows(CSP, 'connect-src', '/_vercel/insights/event', origin));
  // A third-party analytics host would not be allowed: the tag must stay same-origin.
  assert.ok(!cspAllows(CSP, 'script-src', 'https://va.vercel-scripts.com/v1/script.js', origin));
  assert.ok(!cspAllows(CSP, 'connect-src', 'https://vitals.vercel-insights.com/v1/vitals', origin));
});

async function everyPage() {
  const created = await notice(`tag-${Math.random().toString(36).slice(2, 8)}`);
  const out = [];
  for (const theme of ['modern', 'classic']) {
    for (const path of ['/', `/p/${created.id}`, '/rules', '/guides', '/verify', '/mcp', '/no-such-page', '/p/ffffffffff']) {
      out.push({ label: `${theme} ${path}`, r: await html(path, theme) });
    }
  }
  return out;
}

test('WEB_ANALYTICS off: no page carries the analytics tag', async () => {
  for (const { label, r } of await everyPage()) {
    assert.match(r.headers['content-type'], /^text\/html/, label);
    assert.ok(!r.text.includes('_vercel/insights'), label);
    assert.equal(r.headers['content-security-policy'], CSP, label);
  }
});

test('WEB_ANALYTICS=on: every page (both designs, 404 and 503 included) has the tag once; the CSP is unchanged', async () => {
  process.env.WEB_ANALYTICS = 'on';
  for (const { label, r } of await everyPage()) {
    assert.equal(r.text.split(TAG).length - 1, 1, label);
    assert.ok(r.text.indexOf(TAG) < r.text.indexOf('</body>'), label);
    assert.equal(r.headers['content-security-policy'], CSP, label);
  }
  // The notify pages keep their own strict CSP and get no script.
  const confirm = await call('GET', '/notify/confirm?t=nope', { headers: { accept: 'text/html' } });
  assert.ok(!confirm.text.includes('_vercel/insights'));
  assert.equal(confirm.headers['content-security-policy'], notify.PAGE_CSP);
  // Non-HTML answers never carry it.
  for (const path of ['/rules.md', '/llms.txt', '/api/posts']) assert.ok(!(await call('GET', path)).text.includes('_vercel/insights'), path);
  // The storage-outage page too.
  const blob = fakeBlob();
  store.useBackend(blob);
  blob.fail = suspended();
  for (const theme of ['modern', 'classic']) {
    const down = await html('/', theme);
    assert.equal(down.status, 503);
    assert.equal(down.text.split(TAG).length - 1, 1, theme);
  }
  // Only exactly "on" turns it on.
  store.useBackend(null);
  process.env.WEB_ANALYTICS = 'true';
  assert.ok(!(await html('/rules', 'modern')).text.includes('_vercel/insights'));
});
