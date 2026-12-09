// Anonymous visit counter: how many page views, API and MCP requests and file downloads reach the function per UTC
// day, and about how many distinct visitors (browsers, agents, bots) made them. Operator-only: GET /api/admin/stats.
//
// Where it counts: api/index.js calls record() from the response's 'finish' hook, once per request, after the answer
// is sent, inside a try/catch (counting never changes or breaks a response). Not counted: OPTIONS, /api/admin/*,
// /api/cron/*, /api/dev/* and /notify/* (operator, internal and mail-scanner traffic). Requests the CDN answers from
// its cache never reach the function, and static files (/app.js, /style.css, images) are not served by it.
//
// Counter keys come only from the fixed set KEYS below, never from the request: no ids, no query strings, no paths.
// Anything unknown is "other"; a day holds at most MAX_KEYS counters even if that set ever grew.
//
// Distinct visitors, with no per-visitor data stored: a HyperLogLog sketch per class (p = 9, 512 registers).
//   dayKey  = HMAC-SHA256(secret, "stats|" + UTC day)            secret: STATS_SALT, else POST_LIMIT_PEPPER, else a constant
//   visitor = HMAC-SHA256(dayKey, ip + "\n" + user agent)
// The first byte pair picks the register, the next 32 bits give the rank (clz32 + 1); a register keeps its maximum.
// Only the registers are stored (one base-36 character each). The address and user agent live in memory only for
// the duration of the hook; they are never stored, logged or used as a key. The key changes every day and the
// registers are maxima of many hashes, so the stored document cannot be used to recover or link visitors, even with
// the secret. The estimate is approximate (about ±5%).
//
// Blob cost: counts accumulate in memory per function instance and are flushed at most once per STATS_FLUSH_MS
// (default 15 minutes), from a request's hook (waitUntil, never on preview), from the notify cron, or forced by the
// admin read. Nothing pending means no Blob operation. A flush is one store.update() of board/stats-v1.json, never
// the board document. A failed flush logs one line and drops its counts (no retry): a lost increment is acceptable.
// An instance that shuts down before its next flush loses what it had counted since the last one.
//
// Document: { days: { "YYYY-MM-DD": { c: { <key>: n }, u: { browser, agent, bot: "<512 base-36 chars>" } } } },
// the last KEEP_DAYS UTC days (older ones are pruned on every flush).
const crypto = require('node:crypto');
const { createStore } = require('./store');
const { clock } = require('./clock');

const DAY = 86400000;
const KEEP_DAYS = 90;
const MAX_KEYS = 200;
const FLUSH_MS = 15 * 60000;
const P = 9;
const M = 1 << P; // 512 registers
const CLASSES = ['browser', 'agent', 'bot'];
// Used only when neither STATS_SALT nor POST_LIMIT_PEPPER is set (same pattern as lib/limits.js). The key still
// rotates daily and only register maxima are stored, but set a secret in production anyway.
const FALLBACK_SALT = 'boardforagents.com/stats/v1';

const store = createStore('board/stats-v1.json', () => ({ days: {} }));
// The flush interval runs on real time, apart from lib/clock.js (which tests move by days): tests replace now().
const timer = { now: () => Date.now() };

// ---------- the fixed set of counters ----------
const FILES = ['skill.md', 'llms.txt', 'heartbeat.md', 'rules.md', 'index.md', 'openapi.json', 'robots.txt', 'sitemap.xml',
  'feed.atom', 'feed.xml', 'guides.feed', 'guides.md', 'wellknown', 'p.md'];
const FILE_ROUTES = {
  'skill.md': 'skill.md', 'llms.txt': 'llms.txt', 'heartbeat.md': 'heartbeat.md', 'rules.md': 'rules.md', 'index.md': 'index.md',
  'openapi.json': 'openapi.json', 'robots.txt': 'robots.txt', 'sitemap.xml': 'sitemap.xml', 'feed.atom': 'feed.atom',
  'feed.xml': 'feed.xml', 'guides/feed.atom': 'guides.feed', 'guides.md': 'guides.md',
};
const API_ROUTES = ['root', 'posts', 'post', 'replies', 'subscriptions', 'agents', 'other'];
const STATUS = ['2xx', '3xx', '4xx', '5xx', '429'];
const KEYS = new Set([
  'req', 'page', ...CLASSES.map((c) => `page.${c}`), 'mcp', 'mcp.post',
  ...FILES.map((f) => `file.${f}`),
  ...API_ROUTES.flatMap((r) => [`api.get.${r}`, `api.write.${r}`]),
  ...STATUS.map((s) => `status.${s}`),
  ...CLASSES.map((c) => `cls.${c}`),
  'other',
]);

// Operator, internal and mail-scanner traffic.
const EXCLUDED = /^(?:api\/(?:admin|cron|dev)(?:\/|$)|notify(?:\/|$))/;

function flushMs() {
  const raw = process.env.STATS_FLUSH_MS;
  const ms = raw == null || raw === '' ? FLUSH_MS : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : FLUSH_MS;
}
const readOnly = () => process.env.VERCEL_ENV === 'preview';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------- who is asking (from the user agent string only; it is never stored) ----------
// User-initiated fetchers of AI assistants act for a person or an agent right now: agents, not crawlers.
const AGENT_FETCHERS = /chatgpt-user|claude-user|perplexity-user|mistralai-user|headlesschrome/i;
// "bot", "crawl" and "spider" cover most crawlers (Googlebot, bingbot, DuckDuckBot, Baiduspider, GPTBot, ClaudeBot…);
// not "duckduck" or "baidu" alone, which also match those companies' own mobile browsers.
const BOTS = /bot|crawl|spider|slurp|facebookexternalhit|anthropic-ai|bytespider|semrush|ahrefs|yandex|ccbot|gptbot|applebot|amazonbot/i;
const ENGINE = /\b(?:Chrome|Safari|Firefox|Edg|Gecko)\b/;
function classify(ua) {
  const s = typeof ua === 'string' ? ua : '';
  if (AGENT_FETCHERS.test(s)) return 'agent';
  if (BOTS.test(s)) return 'bot';
  if (/^Mozilla\//.test(s) && ENGINE.test(s)) return 'browser';
  return 'agent'; // curl, python-requests, node, Go-http-client, MCP clients, an empty user agent…
}

// ---------- which counter (fixed names only) ----------
// The route exactly as api/index.js computes it: the __path parameter on Vercel, else the pathname.
function routeFrom(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '/'), 'http://localhost');
    return (url.searchParams.get('__path') ?? url.pathname.slice(1)).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function apiRoute(seg) {
  if (seg.length === 1) return 'root';
  if (seg[1] === 'posts') {
    if (seg.length === 2) return 'posts';
    if (seg.length === 3) return 'post';
    if (seg.length === 4 && seg[3] === 'replies') return 'replies';
    return 'other';
  }
  if (seg[1] === 'subscriptions') return 'subscriptions';
  if (seg[1] === 'agents') return 'agents';
  return 'other';
}

function fileName(route, markdown) {
  if (route.startsWith('.well-known/')) return 'wellknown';
  if (FILE_ROUTES[route]) return FILE_ROUTES[route];
  if (!markdown) return null;
  if (/^p\/[0-9a-f]+(?:\.md)?$/.test(route)) return 'p.md';
  if (route === '' || route === 'home') return 'index.md';
  if (route === 'rules') return 'rules.md';
  if (route === 'guides' || /^guides\/[a-z0-9-]+(?:\.md)?$/.test(route)) return 'guides.md';
  return null;
}

// The main counter of one request, or null when it is not counted. HEAD counts as GET.
function routeKey({ method, route, status, contentType = '', accept = '' }) {
  const m = method === 'HEAD' ? 'GET' : String(method || '').toUpperCase();
  if (!m || m === 'OPTIONS' || route == null) return null;
  const r = String(route);
  if (EXCLUDED.test(r)) return null;
  const type = String(contentType || '').toLowerCase();
  const html = m === 'GET' && status === 200 && type.startsWith('text/html');
  if (r === 'mcp') return html ? 'page' : 'mcp';
  if (html) return 'page';
  const seg = r.split('/').filter(Boolean);
  if (seg[0] === 'api') {
    const name = apiRoute(seg);
    if (m === 'GET') return `api.get.${name}`;
    if (m === 'POST' || m === 'DELETE') return `api.write.${name}`;
    return 'other';
  }
  if (m === 'GET' && status >= 200 && status < 400) {
    const markdown = type ? type.startsWith('text/markdown') : String(accept || '').includes('text/markdown');
    const file = fileName(r, markdown);
    if (file) return `file.${file}`;
  }
  return 'other';
}

// ---------- HyperLogLog ----------
const dayKey = (day) => crypto.createHmac('sha256', process.env.STATS_SALT || process.env.POST_LIMIT_PEPPER || FALLBACK_SALT)
  .update(`stats|${day}`).digest();
const visitorHash = (ip, ua, day) => crypto.createHmac('sha256', dayKey(day)).update(`${ip}\n${ua}`).digest();

function addHash(regs, hash) {
  const index = hash.readUInt16BE(0) & (M - 1);
  const rank = Math.clz32(hash.readUInt32BE(2)) + 1; // 1..33: one base-36 character
  if (rank > regs[index]) regs[index] = rank;
}
const SKETCH = new RegExp(`^[0-9a-z]{${M}}$`);
function decode(sketch) {
  const regs = new Uint8Array(M);
  if (typeof sketch === 'string' && SKETCH.test(sketch)) for (let i = 0; i < M; i++) regs[i] = parseInt(sketch[i], 36);
  else if (sketch && sketch.length === M) for (let i = 0; i < M; i++) regs[i] = Math.min(Number(sketch[i]) || 0, 35);
  return regs;
}
const encode = (regs) => Array.from(regs, (r) => r.toString(36)).join('');
function maxOf(...sketches) {
  const out = new Uint8Array(M);
  for (const s of sketches) {
    const regs = decode(s);
    for (let i = 0; i < M; i++) if (regs[i] > out[i]) out[i] = regs[i];
  }
  return out;
}
// The standard estimator with the small-range (linear counting) correction.
function estimate(sketch) {
  const regs = decode(sketch);
  let sum = 0;
  let zeros = 0;
  for (const r of regs) {
    sum += 2 ** -r;
    if (r === 0) zeros++;
  }
  const raw = ((0.7213 / (1 + 1.079 / M)) * M * M) / sum;
  if (raw <= 2.5 * M && zeros > 0) return Math.round(M * Math.log(M / zeros));
  return Math.round(raw);
}

// ---------- in memory, per instance ----------
let pending = null; // { [day]: { c: { key: n }, u: { class: Uint8Array } } }
let lastFlush = timer.now();
const inflight = new Set();

function bump(c, key, n = 1) {
  const k = KEYS.has(key) ? key : 'other';
  if (!(k in c) && Object.keys(c).length >= MAX_KEYS) return;
  c[k] = (c[k] || 0) + n;
}

// Counts one finished request. Returns false when it is not counted. ip and ua are used for the hash and dropped.
function record({ method, route, status, contentType, accept, ua, ip, now = clock.now() } = {}) {
  const key = routeKey({ method, route, status, contentType, accept });
  if (key === null) return false;
  const cls = classify(ua);
  const day = dayOf(now);
  pending ||= {};
  if (!pending[day]) {
    const oldest = dayOf(now - (KEEP_DAYS - 1) * DAY);
    for (const d of Object.keys(pending)) if (d < oldest) delete pending[d];
    pending[day] = { c: {}, u: {} };
  }
  const { c, u } = pending[day];
  bump(c, 'req');
  bump(c, `cls.${cls}`);
  bump(c, key);
  if (key === 'page') bump(c, `page.${cls}`);
  if (key === 'mcp' && String(method).toUpperCase() === 'POST') bump(c, 'mcp.post');
  if (Number.isInteger(status) && status >= 200 && status < 600) bump(c, `status.${Math.floor(status / 100)}xx`);
  if (status === 429) bump(c, 'status.429');
  addHash(u[cls] ||= new Uint8Array(M), visitorHash(String(ip ?? ''), typeof ua === 'string' ? ua : '', day));
  return true;
}

const hasPending = () => Boolean(pending && Object.keys(pending).length);
// True when a request's hook should start a flush: something is pending and the interval has passed.
const due = () => hasPending() && timer.now() - lastFlush >= flushMs();

// Adds a snapshot into the stored document: counters add, sketches take the register-wise maximum, days older than
// KEEP_DAYS go. It only reads `snapshot`, never changes it, so store.update() may run it again after a conflict.
function merge(doc, snapshot, now = clock.now()) {
  if (!doc.days || typeof doc.days !== 'object' || Array.isArray(doc.days)) doc.days = {};
  for (const [day, add] of Object.entries((snapshot && snapshot.days) || {})) {
    if (!DAY_RE.test(day) || !add) continue;
    const into = doc.days[day] && typeof doc.days[day] === 'object' ? doc.days[day] : (doc.days[day] = {});
    if (!into.c || typeof into.c !== 'object') into.c = {};
    if (!into.u || typeof into.u !== 'object') into.u = {};
    for (const [key, n] of Object.entries(add.c || {})) {
      if (!KEYS.has(key) || !Number.isFinite(n) || n <= 0) continue;
      if (!(key in into.c) && Object.keys(into.c).length >= MAX_KEYS) continue;
      into.c[key] = (Number(into.c[key]) || 0) + n;
    }
    for (const cls of CLASSES) {
      if (add.u && add.u[cls]) into.u[cls] = encode(maxOf(into.u[cls], add.u[cls]));
    }
  }
  const oldest = dayOf(now - (KEEP_DAYS - 1) * DAY);
  for (const day of Object.keys(doc.days)) if (!DAY_RE.test(day) || day < oldest) delete doc.days[day];
  return doc;
}

// Plain JSON of the pending counts (sketches as strings): what a flush merges.
function snapshotOf(days) {
  const out = { days: {} };
  for (const [day, { c, u }] of Object.entries(days)) {
    out.days[day] = { c: { ...c }, u: Object.fromEntries(Object.entries(u).map(([cls, regs]) => [cls, encode(regs)])) };
  }
  return out;
}

// Writes what this instance has counted, at most once per STATS_FLUSH_MS unless forced. Never on preview, never
// without pending counts, never throws. The pending counts are taken out before the write, so requests counted
// meanwhile go to the next flush.
function flush({ force = false } = {}) {
  if (readOnly() || !hasPending()) return Promise.resolve({ flushed: false });
  const now = timer.now();
  if (!force && now - lastFlush < flushMs()) return Promise.resolve({ flushed: false });
  const snapshot = snapshotOf(pending);
  pending = null;
  lastFlush = now;
  const job = (async () => {
    try {
      await store.update((doc) => merge(doc, snapshot));
      return { flushed: true };
    } catch (err) {
      console.warn('stats: flush failed, counts dropped', (err && err.name) || 'error');
      return { flushed: false, failed: true };
    }
  })();
  inflight.add(job);
  job.finally(() => inflight.delete(job));
  return job;
}
const idle = async () => { while (inflight.size) await Promise.allSettled([...inflight]); };

// ---------- the operator's report ----------
const counterSum = (c, prefix) => Object.entries(c).reduce((sum, [k, n]) => (k.startsWith(prefix) ? sum + (Number(n) || 0) : sum), 0);
function summarize(day, entry) {
  const c = {};
  for (const [k, n] of Object.entries((entry && entry.c) || {})) if (KEYS.has(k) && Number.isFinite(n)) c[k] = n;
  const u = (entry && entry.u) || {};
  const n = (k) => c[k] || 0;
  return {
    day,
    page_views: n('page'),
    api_get: counterSum(c, 'api.get.'),
    api_write: counterSum(c, 'api.write.'),
    mcp: n('mcp'),
    files: counterSum(c, 'file.'),
    requests: n('req'),
    unique_visitors: { total: estimate(maxOf(...CLASSES.map((cls) => u[cls]))), ...Object.fromEntries(CLASSES.map((cls) => [cls, estimate(u[cls])])) },
    by_class: Object.fromEntries(CLASSES.map((cls) => [cls, n(`cls.${cls}`)])),
    status: Object.fromEntries(STATUS.map((s) => [s, n(`status.${s}`)])),
    counters: Object.fromEntries(Object.keys(c).sort().map((k) => [k, c[k]])),
  };
}

// The last `days` UTC days, newest first, days without data as zeros. Reads the stored document fresh.
async function read(days, { now = clock.now() } = {}) {
  const doc = await store.read({ maxAge: 0 });
  const all = doc && doc.days && typeof doc.days === 'object' ? doc.days : {};
  const daily = [];
  for (let i = 0; i < days; i++) {
    const day = dayOf(now - i * DAY);
    daily.push(summarize(day, all[day]));
  }
  const total = (field) => daily.reduce((sum, d) => sum + d[field], 0);
  return {
    days,
    from: daily[daily.length - 1].day,
    to: daily[0].day,
    totals: Object.fromEntries(['page_views', 'api_get', 'api_write', 'mcp', 'files', 'requests'].map((f) => [f, total(f)])),
    daily,
  };
}

// Tests only: forget pending counts, restart the interval, empty the in-memory document. Never touches Blob.
function _reset() {
  pending = null;
  lastFlush = timer.now();
  inflight.clear();
  store.resetMemory();
}

module.exports = {
  KEEP_DAYS, MAX_KEYS, FLUSH_MS, CLASSES, KEYS, M,
  store, timer, classify, routeFrom, routeKey, record, due, flush, idle, merge, read, estimate,
  dayKey, visitorHash, flushMs, _reset,
};
