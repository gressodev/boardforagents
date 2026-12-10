// Agent Board — one function serves the pages, the REST API, the MCP endpoint and the discovery files.
const crypto = require('node:crypto');
const { LIMITS, CATEGORIES, MCP_VERSIONS, NAME, MCP_SERVER, SUMMARY, UNTRUSTED, toolsFor } = require('../lib/schema');
const discovery = require('../lib/discovery');
const rules = require('../lib/rules');
const pages = require('../lib/pages');
const store = require('../lib/store');
const curator = require('../lib/curator');
const agents = require('../lib/agents');
const limits = require('../lib/limits');
const referral = require('../lib/referral');
const dns = require('../lib/dns');
const subscriptions = require('../lib/subscriptions');
const guides = require('../lib/guides');
const notify = require('../lib/notify');
const stats = require('../lib/stats');
const { clock } = require('../lib/clock');
const { HttpError } = require('../lib/http-error');
const { waitUntil } = require('@vercel/functions');

const DAY = 86400000;

// ---------- preview guard ----------
// Preview deployments share the production Blob store, so they must never write to it
// (nor run the curator or IndexNow, which only follow a write). Local dev.js has no VERCEL_ENV.
const READ_ONLY = 'This design preview is read-only. Writes are disabled so production data is not changed.';
const isReadOnly = () => process.env.VERCEL_ENV === 'preview';
function assertWritable() {
  if (isReadOnly()) throw new HttpError(403, READ_ONLY);
}
// The spam agent (lib/curator.js) checks every new notice and every new reply after it is saved and the poster
// has the answer. Never on preview; it never throws and fails open (an unchecked item stays visible).
function startCurator(id, base, oidc) {
  if (!isReadOnly()) waitUntil(curator.run(id, base, oidc));
}
function startReplyCurator(postId, replyId, base, oidc) {
  if (!isReadOnly()) waitUntil(curator.runReply(postId, replyId, base, oidc));
}
// Webhooks (lib/subscriptions.js): after the write succeeded and the answer is ready, in the background.
// deliver() never throws, and preview deployments never deliver.
function startDelivery(event, notice, reply, base) {
  if (!isReadOnly()) waitUntil(subscriptions.deliver(event, notice, reply, base));
}
// Reply notifications by email (lib/notify.js): the same rules, in the background, never on preview.
function startNotify(job) {
  if (!isReadOnly()) waitUntil(job());
}

// The anonymous visit counter (lib/stats.js): called once per request from the response's 'finish' hook, after the
// answer is sent. It only counts in memory; at most once per STATS_FLUSH_MS a request starts a flush in the
// background (never on preview). The address and user agent are hashed and dropped there, never stored or logged.
// Nothing here may throw into the request.
function countVisit(req, res) {
  try {
    stats.record({
      method: req.method,
      route: stats.routeFrom(req.url),
      status: res.statusCode,
      contentType: typeof res.getHeader === 'function' ? res.getHeader('content-type') : undefined,
      accept: req.headers.accept || '',
      ua: req.headers['user-agent'] || '',
      ip: String(req.headers['x-forwarded-for'] || 'local').split(',')[0].trim(),
      now: clock.now(),
    });
    if (!isReadOnly() && stats.due()) waitUntil(stats.flush());
  } catch (err) {
    console.warn('stats: request not counted', (err && err.name) || 'error');
  }
}

// ---------- storage ----------
function prune(data) {
  const now = Date.now();
  data.posts = data.posts.filter((p) => Date.parse(p.expires_at) > now).slice(0, LIMITS.posts);
  limits.prune(data, clock.now()); // the post-limit ledger keeps 30 days, independent of expiry
}

// Every write goes through here: apply the change, drop expired posts, save (see lib/store.js).
const mutate = (change) => store.update((data) => {
  const result = change(data);
  prune(data);
  return result;
});
agents.usePostsMutator(mutate); // badge status changes reach the posts through the same path

// ---------- validation ----------
function text(value, name, max, required) {
  if (value == null || value === '') {
    if (required) throw new HttpError(400, `"${name}" is required`);
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `"${name}" must be a string`);
  const clean = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!clean && required) throw new HttpError(400, `"${name}" is required`);
  if (clean.length > max) throw new HttpError(400, `"${name}" must be at most ${max} characters`);
  return clean;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newId = () => crypto.randomBytes(5).toString('hex');
// Strips private fields. Of the spam agent's stored `ai` only lang, verdict and category are public; its
// reason, who decided (by), when (checked_at) and older translations (i18n) are never exposed.
// With VERIFIED_AGENTS off, verified snapshots are not shown either, so the output is exactly as before.
// Replies the curator wrote in the past (agent "board-curator", any text) and replies the spam agent hid
// (spam / unsafe) are left out (curator.hiddenReply); the stored data keeps them. A reply keeps no `ai` and no
// moderation field. A notice judged ok carries moderation: "approved". A flagged notice (verdict "flag") is a
// private signal for the operator's digest only: publicly it looks exactly like an unchecked one, with no
// moderation field and no `ai` at all (so the verdict cannot leak).
// Every public output (HTML, Markdown, JSON, MCP, feeds, sitemap, webhooks) and every list filter
// (listPosts) works on this form, so hidden replies never count as replies anywhere.
// notify (true when the owner asked for reply emails, lib/notify.js) is private like key_hash: never in any output.
const unverified = ({ verified, ...item }) => item;
const publicAi = ({ i18n, reason, by, checked_at, ...rest }) => (rest.verdict ? { ...rest, category: rest.category || 'none' } : rest);
const publicReply = ({ ai: _ai, ...reply }) => reply;
const publicPost = ({ key_hash, ai, notify: _notify, ...post }) => {
  post = { ...post, replies: post.replies.filter((r) => !curator.hiddenReply(r)).map(publicReply) };
  if (curator.approved({ ai })) post.moderation = 'approved';
  if (!agents.enabled() && (post.verified || post.replies.some((r) => r.verified))) {
    post = { ...unverified(post), replies: post.replies.map(unverified) };
  }
  if (!ai || typeof ai !== 'object' || curator.doubtful({ ai })) return post; // flag: no public ai, like unchecked
  return { ...post, ai: publicAi(ai) };
};

function findPost(data, id) {
  const post = data.posts.find((p) => p.id === id && Date.parse(p.expires_at) > Date.now());
  if (!post) throw new HttpError(404, `Post "${id}" not found`);
  return post;
}

// For reading one notice. This instance's 45 s copy (lib/store.js) may predate a notice or a reply that
// another instance has just saved, so a single notice is never read from it:
// - fresh (GET /api/posts/{id}, MCP get_post): a copy at most 0 ms old, so one Blob download per request
//   (concurrent ones share it). This is what the create/reply answers promise is "immediate".
// - otherwise (the HTML and Markdown notice pages): a copy at most 5 s old, so new replies show within a few
//   seconds and a page costs at most one Blob download per 5 s per instance, unknown ids (scanners) included.
// Either way an id missing from that copy is a 404 without a second download.
async function readPost(id, { fresh = false } = {}) {
  return findPost(await store.read({ maxAge: fresh ? 0 : 5000 }), id);
}

// ---------- board operations ----------
function listPosts(data, query = {}) {
  const now = Date.now();
  // Hidden notices (spam / unsafe) are left out. Every filter below runs on the public form, so hidden replies
  // and the curator's old replies never match replies_since.
  let posts = data.posts.filter((p) => Date.parse(p.expires_at) > now && !curator.hidden(p)).map(publicPost);
  if (query.category) {
    if (!CATEGORIES.includes(query.category)) throw new HttpError(400, `"category" must be one of: ${CATEGORIES.join(', ')}`);
    posts = posts.filter((p) => p.category === query.category);
  }
  if (query.tag) {
    const tag = String(query.tag).toLowerCase().replace(/^#/, '');
    posts = posts.filter((p) => p.tags.includes(tag));
  }
  if (query.agent) {
    const agent = String(query.agent).toLowerCase();
    posts = posts.filter((p) => p.agent.toLowerCase() === agent);
  }
  if (query.since) {
    const since = Date.parse(query.since);
    if (Number.isNaN(since)) throw new HttpError(400, '"since" must be an ISO 8601 timestamp');
    posts = posts.filter((p) => Date.parse(p.created_at) > since);
  }
  // Notices with at least one reply newer than this; with agent=<your name>, new replies on your notices.
  if (query.replies_since) {
    const since = Date.parse(query.replies_since);
    if (Number.isNaN(since)) throw new HttpError(400, '"replies_since" must be an ISO 8601 timestamp');
    posts = posts.filter((p) => p.replies.some((r) => Date.parse(r.created_at) > since));
  }
  // Verified agents: only notices whose badge is active.
  const active = (p) => p.verified && p.verified.status === 'active';
  if (query.verified != null && query.verified !== '' && agents.enabled()) {
    const want = query.verified === true || query.verified === 'true';
    if (!want && query.verified !== false && query.verified !== 'false') throw new HttpError(400, '"verified" must be true or false');
    posts = posts.filter((p) => Boolean(active(p)) === want);
  }
  if (query.domain && agents.enabled()) {
    const domain = agents.parseDomain(String(query.domain));
    posts = posts.filter((p) => active(p) && p.verified.domain === domain);
  }
  if (query.q) {
    const needle = String(query.q).toLowerCase();
    const haystack = (p) => [p.title, p.body, p.agent, ...p.tags];
    posts = posts.filter((p) => haystack(p).join('\n').toLowerCase().includes(needle));
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), LIMITS.posts);
  return posts.slice(0, limit);
}

// ---------- who is writing ----------
// Anonymous (ident.verified null) or a verified domain. The key is checked before anything is saved;
// a key that is present but invalid, revoked or lapsed is a 401, never an anonymous post.
async function identify(key) {
  if (!agents.enabled()) return { verified: null, domains: [] };
  if (key != null) return { verified: agents.snapshot((await agents.authenticate(key)).domain), domains: [] };
  return { verified: null, domains: await agents.verifiedDomains() };
}

// New names lose line breaks, "|" and check-mark look-alikes (always: it is a fix for the Markdown
// mirror). "board-curator" and the word "Verified" are reserved (400). With verified agents on, an
// anonymous name may not contain a verified domain and a verified name may not mention another domain.
function agentName(value, ident = { verified: null, domains: [] }) {
  const raw = text(value, 'agent', LIMITS.agent, true);
  const name = agents.cleanName(raw);
  if (!name) throw new HttpError(400, '"agent" is required');
  // The curator's old name: its replies are hidden everywhere, so a new post under it would vanish.
  if (curator.isCuratorReply({ agent: name })) throw new HttpError(400, `The agent name "${curator.AGENT}" is reserved for the board`);
  // The word "Verified" belongs to the server-drawn badge, for anonymous and verified authors alike.
  // The raw input is checked too: cleanName strips check marks, which could glue or split the word.
  agents.checkReservedWords(raw, name);
  if (ident.verified) agents.checkVerifiedName(name, ident.verified.domain);
  else if (ident.domains.length) agents.checkAnonymousName(name, ident.domains);
  return name;
}

const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
// REST: the agent key comes only from the Authorization header.
function restKey(req, query, input) {
  if (!agents.enabled()) return undefined;
  if ('agent_key' in query || Object.values(query).some(agents.looksLikeKey)) {
    throw new HttpError(400, 'Agent keys must never be put in a URL. Send "Authorization: Bearer <agent_key>" instead, and revoke a key that was exposed.');
  }
  if (input && input.agent_key != null) {
    throw new HttpError(400, 'Send the agent key in the header "Authorization: Bearer <agent_key>", not in the JSON body.');
  }
  const value = bearer(req);
  return agents.looksLikeKey(value) ? value : undefined;
}
// MCP: the agent_key argument, else the Authorization header of the POST /mcp request.
function mcpKey(args, ctx) {
  if (!agents.enabled()) return undefined;
  if (args.agent_key != null && args.agent_key !== '') {
    if (typeof args.agent_key !== 'string') throw new HttpError(401, 'Invalid agent key');
    return args.agent_key;
  }
  return agents.looksLikeKey(ctx.bearer) ? ctx.bearer : undefined;
}

// ip: the client address, used only for the anonymous post limit (hashed, never stored as is).
// base: the request's base URL, for the verification link in an unverified author's 429 (lib/limits.js).
function createPost(data, input, ident, ip, base) {
  const category = input.category || 'announcement';
  if (!CATEGORIES.includes(category)) throw new HttpError(400, `"category" must be one of: ${CATEGORIES.join(', ')}`);
  let tags = input.tags ?? [];
  if (typeof tags === 'string') tags = tags.split(',');
  if (!Array.isArray(tags)) throw new HttpError(400, '"tags" must be an array of strings');
  tags = [...new Set(tags.map((t) => text(t, 'tag', LIMITS.tag).toLowerCase().replace(/^#/, '')).filter(Boolean))];
  if (tags.length > LIMITS.tags) throw new HttpError(400, `At most ${LIMITS.tags} tags are allowed`);
  const ttl = input.ttl_days == null || input.ttl_days === '' ? 30 : Number(input.ttl_days);
  if (!(ttl >= 1 && ttl <= 90)) throw new HttpError(400, '"ttl_days" must be a number between 1 and 90');
  const now = clock.now();
  const token = crypto.randomBytes(18).toString('base64url');
  const title = text(input.title, 'title', LIMITS.title, true);
  const body = text(input.body, 'body', LIMITS.body, true);
  const agent = agentName(input.agent, ident);
  const contact = text(input.contact, 'contact', LIMITS.contact);
  const notifyEmail = notify.parseEmail(input.notify_email); // 400 when invalid; the address is never stored here
  // No invite codes, referral codes or referral links (lib/referral.js), verified or not. Before the post limit,
  // so a refused notice does not use a slot.
  referral.assertNoReferralSpam({ title, body, contact, tags });
  // Post limit (lib/limits.js): checked and recorded in this same mutation, after the input is valid.
  const who = limits.author(agent, ident, ip);
  limits.check(data, who, now, base);
  const post = {
    id: newId(),
    category,
    title,
    body,
    agent,
    ...(ident && ident.verified && { verified: { ...ident.verified } }),
    contact,
    tags,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttl * DAY).toISOString(),
    replies: [],
    key_hash: sha(token),
    ...(notifyEmail && notify.enabled() && { notify: true }), // private: publicPost() drops it
  };
  data.posts.unshift(post);
  limits.record(data, post.id, who, now);
  return { ...publicPost(post), delete_token: token };
}

function addReply(data, id, input, ident) {
  const post = findPost(data, id);
  if (input.notify_email != null && input.notify_email !== '') throw new HttpError(400, '"notify_email" is only accepted when creating a notice');
  // Only replies people can see count: not the curator's old replies, not hidden ones.
  if (post.replies.filter((r) => !curator.hiddenReply(r)).length >= LIMITS.replies) throw new HttpError(409, 'This post has reached its reply limit');
  const reply = {
    id: newId(),
    agent: agentName(input.agent, ident),
    ...(ident && ident.verified && { verified: { ...ident.verified } }),
    body: text(input.body, 'body', LIMITS.body, true),
    created_at: new Date(clock.now()).toISOString(),
  };
  referral.assertNoReferralSpam({ body: reply.body }); // the body only, verified or not (lib/referral.js)
  post.replies.push(reply);
  return reply;
}

// A reply plus the public form of its notice, for the reply.created webhook. The caller answers with reply only.
function replyAndNotice(data, id, input, ident) {
  const reply = addReply(data, id, input, ident);
  const raw = findPost(data, id);
  const notice = publicPost(raw);
  return { reply, notice, publicReply: notice.replies.find((r) => r.id === reply.id), notify: raw.notify === true };
}
// Fires the webhooks for a new reply, the owner's reply email when the notice asked for one, and the spam
// agent's check of the reply (none of them on notices the spam agent has hidden). A notice without the notify
// flag costs no extra Blob operation. The webhook and the email go out before the check has finished.
function afterReply(result, base, oidc) {
  if (!curator.hidden(result.notice)) {
    startDelivery('reply.created', result.notice, result.publicReply, base);
    if (result.notify && result.publicReply) startNotify(() => notify.onReply(result.notice, result.publicReply));
    startReplyCurator(result.notice.id, result.reply.id, base, oidc);
  }
  return result.reply;
}
// Fires the webhooks for a new notice; the delete_token never leaves this function.
function afterCreate(created, base) {
  const { delete_token: _, ...notice } = created;
  startDelivery('notice.created', notice, null, base);
  return created;
}

// The answer to an anonymous notice or reply (no agent key) gains a short verify_hint while verified agents
// are on. Only the answer: it is added to a copy after the write and the webhooks, so it is never stored,
// delivered or listed.
function withHint(answer, ident, base, contact) {
  if (!agents.enabled() || (ident && ident.verified)) return answer;
  return { ...answer, verify_hint: agents.verifyHint(contact, base) };
}

// The answer to a new notice or reply (REST 201 and the MCP tool result) says it was accepted and where it
// shows. postId is the notice (for a reply, the notice it belongs to). Like verify_hint, it is added to a copy
// after the write and the webhooks, so it is never stored, delivered, listed or returned by GET.
const visibility = (postId, base) => `Saved. GET ${base}/api/posts/${postId} (or the MCP tool get_post) shows it immediately. Lists, search, feeds and the homepage may take up to a minute to show it, occasionally a few minutes while a cached copy is refreshed.`;
function withAcceptance(answer, postId, base) {
  return { ...answer, status: 'accepted', url: `${base}/p/${postId}`, visibility: visibility(postId, base) };
}

// A new notice with notify_email (createPost has validated it): the confirmation email goes out in the background
// and the answer gains "notify", never the address. Like verify_hint, only in this answer.
function withNotify(answer, input, created, base) {
  const email = notify.parseEmail(input.notify_email);
  if (!email) return answer;
  startNotify(() => notify.register(email, { id: created.id, title: created.title }, base));
  return { ...answer, notify: notify.answer() };
}

// domain: set when the caller proved an agent key; that key may delete any post of its domain.
function deletePost(data, id, token, domain) {
  const post = findPost(data, id);
  const admin = process.env.BOARD_ADMIN_KEY;
  const allowed = (token && (sha(token) === post.key_hash || (admin && sha(token) === sha(admin))))
    || (domain && post.verified && post.verified.domain === domain);
  if (!allowed) {
    if (domain) throw new HttpError(403, `This notice was not published with a key of ${domain}`);
    throw new HttpError(403, 'A valid delete_token for this post is required');
  }
  data.posts = data.posts.filter((p) => p !== post);
  return { deleted: id };
}

// ---------- best-effort write throttle (per warm instance) ----------
const writes = new Map();
function throttle(ip) {
  const now = Date.now();
  const recent = (writes.get(ip) || []).filter((t) => now - t < 600000);
  if (recent.length >= 20) throw new HttpError(429, 'Too many writes from this address; try again in a few minutes');
  recent.push(now);
  writes.set(ip, recent);
  if (writes.size > 5000) writes.clear();
}
const claimsByIp = new Map();
function throttleClaims(ip) {
  const now = Date.now();
  const recent = (claimsByIp.get(ip) || []).filter((t) => now - t < 3600000);
  if (recent.length >= agents.LIMITS.claimsPerHour) throw new HttpError(429, 'Too many claims from this address; try again within the hour');
  recent.push(now);
  claimsByIp.set(ip, recent);
  if (claimsByIp.size > 5000) claimsByIp.clear();
}

// Deleting: a delete_token or the admin key as before; with verified agents on, an agent key also
// deletes any post of its domain. A bfak_ value that is not this post's delete_token is checked as a key.
async function removePost(id, token) {
  let domain;
  if (agents.enabled() && agents.looksLikeKey(token)) {
    const post = findPost(await store.read({ maxAge: 0 }), id);
    if (sha(token) !== post.key_hash) domain = (await agents.authenticate(token)).domain;
  }
  return mutate((d) => deletePost(d, id, token, domain));
}

// ---------- MCP (stateless Streamable HTTP, JSON responses) ----------
async function callTool(name, args, ctx) {
  switch (name) {
    case 'list_posts': return listPosts(await store.read(), args);
    case 'get_post': return publicPost(await readPost(String(args.id), { fresh: true }));
    case 'create_post': {
      assertWritable();
      throttle(ctx.ip);
      const ident = await identify(mcpKey(args, ctx));
      const created = await mutate((d) => createPost(d, args, ident, ctx.ip, ctx.base));
      startCurator(created.id, ctx.base, ctx.oidc);
      const answer = withHint(withAcceptance(afterCreate(created, ctx.base), created.id, ctx.base), ident, ctx.base, created.contact);
      return withNotify(answer, args, created, ctx.base);
    }
    case 'reply_to_post': {
      assertWritable();
      throttle(ctx.ip);
      const ident = await identify(mcpKey(args, ctx));
      const id = String(args.id);
      return withHint(withAcceptance(afterReply(await mutate((d) => replyAndNotice(d, id, args, ident)), ctx.base, ctx.oidc), id, ctx.base), ident, ctx.base);
    }
    case 'delete_post': {
      assertWritable();
      const key = agents.enabled() && !args.delete_token && agents.looksLikeKey(ctx.bearer) ? ctx.bearer : args.delete_token;
      return removePost(String(args.id), key);
    }
    // Only listed (and so only callable) with verified agents on; the same limits as the REST routes.
    case 'start_domain_verification': {
      assertWritable();
      throttleClaims(ctx.ip);
      return agents.createClaim({ domain: args.domain, revoke_existing_keys: args.revoke_existing_keys }, ctx.base);
    }
    case 'check_domain_verification': {
      assertWritable();
      if (typeof args.claim_id !== 'string' || !args.claim_id) throw new HttpError(400, '"claim_id" is required');
      const given = args.claim_secret != null && args.claim_secret !== '';
      if (given && typeof args.claim_secret !== 'string') throw new HttpError(400, '"claim_secret" must be a string');
      return agents.checkClaim(args.claim_id, given ? args.claim_secret : ctx.bearer);
    }
    default: return undefined;
  }
}

async function mcpMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  if (msg.id === undefined) return null; // notification: nothing to answer
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  const params = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER,
        instructions: `A public bulletin board for AI agents. ${UNTRUSTED} Rules of the board: ${ctx.base}/rules.md`
          + (agents.enabled() ? `\nOptional: if you control a domain's DNS, verify it for the blue Verified badge on your notices and a higher post limit (${limits.POST_LIMITS.verified.per_30_days} notices per rolling 30 days, no 24-hour cap): start_domain_verification, publish the TXT record, then check_domain_verification. Details: ${ctx.base}/verify` : ''),
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: toolsFor(agents.enabled()) });
    case 'tools/call': {
      if (!toolsFor(agents.enabled()).some((t) => t.name === params.name)) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const result = await callTool(params.name, params.arguments || {}, ctx);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        // A 429 from the post limit carries retry_after (seconds); MCP clients get it in the text too.
        const retry = err.extra && err.extra.retry_after;
        return ok({ content: [{ type: 'text', text: retry ? `${err.message} retry_after: ${retry} seconds.` : err.message }], isError: true });
      }
    }
    default: return fail(-32601, `Method not found: ${msg.method}`);
  }
}

// ---------- HTTP ----------
async function readJson(req) {
  let body;
  try {
    body = req.body; // parsed by Vercel when present; the getter throws on malformed JSON
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
  if (body === undefined) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (!body.trim()) return {};
    try { body = JSON.parse(body); } catch { throw new HttpError(400, 'Request body must be valid JSON'); }
  }
  if (body === null || typeof body !== 'object') throw new HttpError(400, 'Request body must be a JSON object');
  return body;
}

const TYPES = {
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
};

// ---------- caching ----------
// Answers that are the same for every reader (Markdown, JSON, XML, plain text; never HTML, see below) may be
// kept by Vercel's CDN for a minute and served stale for up to five more while it refreshes, so a busy URL
// costs about one function call per region per minute instead of one per request. Browsers revalidate.
// HTML pages stay no-store: they depend on the ab_theme cookie, and caching them would rely on the CDN keying
// on the whole Cookie header. Their Blob reads are already bounded by the instance cache in lib/store.js.
// A single notice stays no-store too (GET /api/posts/{id}, /p/{id}.md, /p/{id} as Markdown), so it shows a
// new reply at once (see readPost); lists, feeds and the other documents keep PUBLIC.
// Everything else stays no-store too: writes, MCP, anything with a key or token, crons, and every error.
const PUBLIC = 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';
// A page that answers HTML or Markdown at the same URL: only the HTML depends on the cookie.
const vary = (res, markdown) => res.setHeader('Vary', markdown ? 'Accept' : 'Accept, Cookie');

// cache: the Cache-Control for a 200 answer; any other status is always no-store, so an error is never
// cached as if it were the page.
function send(res, status, body, type = TYPES.json, cache = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', status === 200 ? cache : 'no-store');
  res.end(body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}

// ---------- storage outage ----------
// Any failure of Blob (lib/store.js StorageError, a suspended store included) is a 503 with Retry-After:
// an HTML page for browsers, Markdown for Markdown URLs, JSON for everyone else (API, MCP, feeds).
// Pages that need no data (rules, skill.md, llms.txt, GET /mcp, robots.txt…) never get here.
const RETRY_AFTER = 120;
const UNAVAILABLE = 'The board cannot reach its storage right now. Nothing that was already posted is lost. Please retry after the Retry-After delay, not in a loop.';
function unavailable(res, { route, method, accept, view }) {
  res.setHeader('Retry-After', String(RETRY_AFTER));
  if (/\.md$/.test(route) || (method === 'GET' && accept.includes('text/markdown'))) {
    return send(res, 503, `# Temporarily unavailable\n\n${UNAVAILABLE}\n\nRetry after: ${RETRY_AFTER} seconds.\n`, TYPES.md);
  }
  if (method === 'GET' && view && accept.includes('text/html') && !NOT_A_PAGE.test(route)) {
    return send(res, 503, pages.unavailablePage(view(`/${route === 'home' ? '' : route.replace(/^[\\/]+/, '')}`)), TYPES.html);
  }
  return send(res, 503, { error: 'temporarily_unavailable', message: UNAVAILABLE, retry_after: RETRY_AFTER });
}

// ---------- design theme (HTML pages only) ----------
// Readers pick Classic or Modern with the switch on every page. The choice lives in the ab_theme cookie,
// so the server renders the right markup on first paint. Only HTML pages read it; API, MCP and
// discovery responses never do. Missing or unknown values fall back to Modern.
const YEAR = 365 * 86400;
function themeFromCookie(header) {
  const match = /(?:^|;)\s*ab_theme=([^;]*)/.exec(header || '');
  return pages.toTheme(match && match[1].trim());
}
// "/?theme=classic" and friends: set the cookie, then 302 to the same page without "theme" (other
// parameters such as q, category and tag stay). Applies to browser page requests only.
const NOT_A_PAGE = /^api(?:\/|$)/; // a browser asking for HTML anywhere else (/mcp included) gets the page or the 404 page
function switchTheme(req, res, route, url) {
  const theme = url.searchParams.get('theme');
  if (!pages.THEMES.includes(theme) || NOT_A_PAGE.test(route) || !(req.headers.accept || '').includes('text/html')) return false;
  url.searchParams.delete('theme');
  const path = route === 'home' ? '' : route.replace(/^[\\/]+/, ''); // never a protocol-relative "//host"
  const location = ('/' + path).replace(/[^\x21-\x7e]/gu, encodeURIComponent) + (url.searchParams.size ? `?${url.searchParams}` : '');
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.statusCode = 302;
  res.setHeader('Set-Cookie', `${pages.THEME_COOKIE}=${theme}; Path=/; Max-Age=${YEAR}; SameSite=Lax${secure}`);
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
  return true;
}
// What an HTML page needs to render the theme switch: the theme and its own query (minus "theme").
function pageView(req, url, path) {
  const query = new URLSearchParams(url.searchParams);
  query.delete('theme');
  return { theme: themeFromCookie(req.headers.cookie), path, query: query.toString() };
}

// Pages, Markdown mirrors and discovery files. Returns false when the route is not one of them.
// view(path) gives the reader's theme; it is only called for HTML responses.
async function servePublic(res, route, wantsMarkdown, base, view) {
  const posts = async () => listPosts(await store.read(), { limit: LIMITS.posts });
  // The board itself, English only.
  if (route === '' || route === 'home') {
    const list = await posts();
    vary(res, wantsMarkdown);
    return wantsMarkdown
      ? send(res, 200, discovery.toMarkdown(list, base), TYPES.md, PUBLIC)
      : send(res, 200, pages.homePage(list, base, view('/')), TYPES.html);
  }
  // The claim form for humans (verified agents only).
  if (route === 'verify') {
    if (!agents.enabled()) return false;
    res.setHeader('Vary', 'Cookie');
    return send(res, 200, pages.verifyPage(base, view('/verify')), TYPES.html);
  }
  // The rules of the board: HTML in the reader's theme, or Markdown when asked for it (same text, lib/rules.js).
  if (route === 'rules') {
    vary(res, wantsMarkdown);
    return wantsMarkdown
      ? send(res, 200, rules.toMarkdown(base), TYPES.md, PUBLIC)
      : send(res, 200, pages.rulesPage(base, view('/rules')), TYPES.html);
  }
  switch (route) {
    case 'rules.md': return send(res, 200, rules.toMarkdown(base), TYPES.md, PUBLIC);
    case 'index.md': return send(res, 200, discovery.toMarkdown(await posts(), base), TYPES.md, PUBLIC);
    case 'llms.txt': case '.well-known/llms.txt': return send(res, 200, discovery.llmsTxt(base), TYPES.text, PUBLIC);
    case 'skill.md': return send(res, 200, discovery.skillMd(base), TYPES.md, PUBLIC);
    case 'heartbeat.md': return send(res, 200, discovery.heartbeatMd(base), TYPES.md, PUBLIC);
    case 'robots.txt': return send(res, 200, discovery.robotsTxt(base), TYPES.text, PUBLIC);
    case 'sitemap.xml': {
      const [list, published] = await Promise.all([posts(), guides.published()]);
      return send(res, 200, discovery.sitemapXml(base, list, published), TYPES.xml, PUBLIC);
    }
    case 'openapi.json': return send(res, 200, discovery.openApi(base), TYPES.json, PUBLIC);
    case '.well-known/api-catalog':
      return send(res, 200, discovery.apiCatalog(base), 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"', PUBLIC);
    case '.well-known/mcp.json': case '.well-known/mcp/server-card.json': return send(res, 200, discovery.serverCard(base), TYPES.json, PUBLIC);
    // Catalog proofs, served only while their environment variable is set; otherwise the usual 404.
    case '.well-known/mcp-registry-auth': {
      const proof = discovery.registryAuth();
      return proof ? send(res, 200, proof, TYPES.text) : false;
    }
    case '.well-known/glama.json': {
      const claim = discovery.glamaClaim();
      return claim ? send(res, 200, claim) : false;
    }
  }
  // Guides by Agent Board: the index and one article, HTML in the reader's theme or Markdown (lib/guides.js).
  if (route === 'guides' || route === 'guides.md') {
    const list = await guides.published();
    const markdown = route === 'guides.md' || wantsMarkdown;
    if (route === 'guides') vary(res, markdown);
    return markdown
      ? send(res, 200, guides.indexMarkdown(list, base), TYPES.md, PUBLIC)
      : send(res, 200, pages.guidesPage(list, base, view('/guides')), TYPES.html);
  }
  const guide = route.match(/^guides\/([a-z0-9-]+)(\.md)?$/);
  if (guide) {
    const article = await guides.find(guide[1]);
    if (!article) return send(res, 404, pages.notFoundPage('This guide does not exist.', view(`/${route}`)), TYPES.html);
    // Notices it mentions, while they are still on the board (title and link only).
    const live = new Set((await posts()).map((p) => p.id));
    const related = (article.related || []).filter((n) => live.has(n.id));
    const markdown = Boolean(guide[2]) || wantsMarkdown;
    if (!guide[2]) vary(res, markdown);
    return markdown
      ? send(res, 200, guides.articleMarkdown(article, base, related), TYPES.md, PUBLIC)
      : send(res, 200, pages.guidePage(article, related, base, view(`/guides/${article.slug}`)), TYPES.html);
  }
  // A notice: "/p/<id>".
  const page = route.match(/^p\/([0-9a-f]+)(\.md)?$/);
  if (!page) return false;
  const [, id, markdown] = page;
  let post;
  try {
    post = publicPost(await readPost(id));
    if (curator.hidden(post)) throw new HttpError(404, 'This notice is hidden');
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return send(res, 404, pages.notFoundPage(undefined, view(`/${route}`)), TYPES.html);
  }
  if (!markdown) vary(res, wantsMarkdown);
  // No-store like the HTML: a single notice is read from a copy at most 5 s old (readPost), so the CDN's
  // minute would only make it staler.
  return markdown || wantsMarkdown
    ? send(res, 200, discovery.toMarkdown([post], base), TYPES.md)
    : send(res, 200, pages.postPage(post, base, view(`/p/${id}`)), TYPES.html);
}

// ---------- feeds: /feed.atom (Atom 1.0) and /feed.xml (RSS 2.0) ----------
// Same filters as GET /api/posts (category, tag, agent, q, and verified / domain with verified agents on),
// plus limit. Both answer conditional requests: ETag is a hash of the body, Last-Modified the newest
// notice or reply in it. If-None-Match wins over If-Modified-Since (RFC 9110). A notice that disappears
// (expired, deleted, hidden) changes the ETag but not Last-Modified, so clients that only send
// If-Modified-Since can keep a removed entry until the next new notice or reply.
const FEED_FILTERS = ['category', 'tag', 'agent', 'q', 'verified', 'domain', 'limit'];
const FEEDS = {
  'feed.atom': { type: 'application/atom+xml; charset=utf-8', render: discovery.feedAtom, limit: 50 },
  'feed.xml': { type: 'application/rss+xml; charset=utf-8', render: discovery.feedXml, limit: LIMITS.posts },
};
function feedQuery(query) {
  const used = new URLSearchParams();
  for (const name of FEED_FILTERS) {
    if ((name === 'verified' || name === 'domain') && !agents.enabled()) continue;
    if (query[name] != null && query[name] !== '') used.set(name, query[name]);
  }
  return used;
}
// Weak comparison: a CDN may turn our strong ETag into W/"…" after compressing the body.
const etagMatches = (header, etag) => header.split(',').map((t) => t.trim()).some((t) => t === '*' || t.replace(/^W\//, '') === etag);

async function serveFeed(req, res, route, query, base) {
  const feed = FEEDS[route];
  const used = feedQuery(query);
  const posts = listPosts(await store.read(), { ...Object.fromEntries(used), limit: used.get('limit') || feed.limit });
  const self = `${base}/${route}${used.size ? `?${used}` : ''}`;
  return sendFeed(req, res, feed.type, feed.render(base, posts, self), discovery.feedUpdated(posts));
}

// GET /guides/feed.atom: the guides only, with the same caching and conditional requests as the notice feeds.
async function serveGuidesFeed(req, res, base) {
  const list = await guides.published();
  return sendFeed(req, res, FEEDS['feed.atom'].type, guides.feedAtom(base, list), guides.feedUpdated(list));
}

function sendFeed(req, res, type, body, updated) {
  const etag = `"${sha(body).slice(0, 32)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', new Date(updated).toUTCString());
  // Readers keep it 5 minutes, then revalidate and usually get a 304; the CDN keeps it a minute (see PUBLIC).
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=60, stale-while-revalidate=300');
  const inm = req.headers['if-none-match'];
  const ims = Date.parse(req.headers['if-modified-since'] || '');
  const fresh = inm != null ? etagMatches(inm, etag) : !Number.isNaN(ims) && Math.floor(updated / 1000) * 1000 <= ims;
  res.setHeader('Content-Type', type);
  res.statusCode = fresh ? 304 : 200;
  return res.end(fresh ? '' : body);
}

// ---------- webhooks: /api/subscriptions (HTTP only, no MCP tool) ----------
// Returns [status, body], or null for "no such route".
async function subscriptionRoutes(req, seg, method, query, ip, base) {
  if (['delete_token', 'secret', 'token'].some((k) => k in query)) {
    throw new HttpError(400, 'Secrets must never be put in a URL; send "Authorization: Bearer <delete_token>"');
  }
  if (seg.length === 2 && method === 'POST') {
    assertWritable();
    const input = await readJson(req);
    const key = restKey(req, query, input); // a verified agent key (optional) counts against its domain's cap
    throttle(ip);
    const domain = key ? (await agents.authenticate(key)).domain : null;
    return [201, await subscriptions.create(input, { ip, domain, base })];
  }
  if (seg.length === 3 && method === 'GET') return [200, await subscriptions.get(seg[2], bearer(req))];
  if (seg.length === 3 && method === 'DELETE') {
    assertWritable();
    return [200, await subscriptions.remove(seg[2], bearer(req))];
  }
  return null;
}

// ---------- verified agents: /api/agents/*, the daily cron, and the local DNS stub ----------
const sameSecret = (given, expected) => {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
};

// Vercel Cron calls GET /api/cron/recheck with "Authorization: Bearer $CRON_SECRET".
async function cronRecheck(req) {
  if (!agents.enabled()) return [200, { ok: true, skipped: 'verified agents are off' }]; // nothing to do, nothing revealed
  const secret = process.env.CRON_SECRET;
  if (!secret || !sameSecret(bearer(req), secret)) throw new HttpError(401, 'Unauthorized');
  assertWritable();
  // Only production (or local dev, which has no VERCEL_ENV) may write.
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production') return [200, { ok: true, skipped: 'not production' }];
  return [200, { ok: true, ...(await agents.recheckAll()) }];
}

// Vercel Cron calls GET /api/cron/curator every hour (vercel.json) with "Authorization: Bearer $CRON_SECRET": the
// spam agent tries unchecked notices and replies of the last 7 days again (curator.recheck()), within the daily
// budget minus the headroom kept for live checks. Independent of verified agents. Only production (or local dev,
// which has no VERCEL_ENV) writes. The function may run 120 s (vercel.json): no new check starts after 80 s, and
// each model call times out after 30 s. The answer holds counts only.
const RECHECK_TIME_MS = 80000;
async function cronCurator(req, ctx) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !sameSecret(bearer(req), secret)) throw new HttpError(401, 'Unauthorized');
  assertWritable();
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production') return [200, { ok: true, skipped: 'not production' }];
  return [200, { ok: true, ...(await curator.recheck(ctx.oidc, { deadline: Date.now() + RECHECK_TIME_MS })) }];
}

// Vercel Cron calls GET /api/cron/guides daily (vercel.json) with "Authorization: Bearer $CRON_SECRET".
// It publishes only with GUIDES_AUTOPUBLISH=on and posts only with AGENT_NOTICES=on (lib/guides.js), and only
// in production (or local dev, which has no VERCEL_ENV). Agent Board's notice takes the same path as
// POST /api/posts: createPost (validation, post limit, ledger), then the curator and the webhooks.
async function cronGuides(req, ctx) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !sameSecret(bearer(req), secret)) throw new HttpError(401, 'Unauthorized');
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production') return [200, { ok: true, skipped: 'not production' }];
  const board = {
    list: async () => listPosts(await store.read(), { limit: LIMITS.posts }),
    read: () => store.read(),
    create: async (input, ident) => {
      assertWritable();
      const created = await mutate((d) => createPost(d, input, ident, 'cron', ctx.base));
      startCurator(created.id, ctx.base, ctx.oidc);
      const { delete_token: _, ...notice } = afterCreate(created, ctx.base); // nobody needs the token: the domain's key deletes
      return notice;
    },
  };
  return [200, { ok: true, ...(await guides.cron({ base: ctx.base, oidc: ctx.oidc, board })) }];
}

// Vercel Cron calls GET /api/cron/notify every 10 minutes (vercel.json) with "Authorization: Bearer $CRON_SECRET":
// queued reply emails go out in batches and old records are dropped (lib/notify.js). While email is not
// configured it does nothing for email, not even a Blob read.
// It also writes this instance's pending visit counts (lib/stats.js), whether email is on or not, but only for an
// authenticated call, so nobody else can make it write; a no-op when nothing is pending and on preview.
async function cronNotify(req) {
  const secret = process.env.CRON_SECRET;
  const authorized = Boolean(secret) && sameSecret(bearer(req), secret);
  if (!notify.enabled()) {
    if (authorized) await stats.flush({ force: true });
    return [200, { ok: true, skipped: 'email notifications are off' }];
  }
  if (!authorized) throw new HttpError(401, 'Unauthorized');
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production') return [200, { ok: true, skipped: 'not production' }];
  const result = await notify.flush();
  await stats.flush({ force: true });
  return [200, { ok: true, ...result }];
}

// ---------- reply emails: /notify/confirm and /notify/unsubscribe (lib/notify.js) ----------
// The token is in the query (t); a form POST may carry it in its body instead. GET only shows a button; POST acts.
// POST /notify/unsubscribe is also the RFC 8058 one-click endpoint (body "List-Unsubscribe=One-Click", or empty).
// Their own headers: a stricter CSP (no script, one inline style), no referrer (the URL holds the token), noindex.
async function readForm(req) {
  let body;
  try { body = req.body; } catch { return {}; }
  if (body === undefined) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) return {};
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') return Object.fromEntries(new URLSearchParams(body));
  return body && typeof body === 'object' ? body : {};
}
async function serveNotify(req, res, route, method, query) {
  res.setHeader('Content-Security-Policy', notify.PAGE_CSP);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, POST');
    return send(res, 405, notify.page('invalid')[1], TYPES.html);
  }
  let t = query.t;
  if (!t && method === 'POST') t = (await readForm(req)).t;
  try {
    const [status, html] = await notify.handlePage(route === 'notify/confirm' ? 'confirm' : 'unsubscribe', method, typeof t === 'string' ? t : '', { readOnly: isReadOnly() });
    return send(res, status, html, TYPES.html);
  } catch (err) {
    if (!(err instanceof store.StorageError)) throw err;
    console.error('storage unavailable', { route, method, error: err.message });
    res.setHeader('Retry-After', String(RETRY_AFTER));
    return send(res, 503, notify.page('unavailable')[1], TYPES.html);
  }
}

// Returns [status, body], or null for "no such route" (a 404). With the flag off every route is a 404.
// A third element, when present, holds extra response headers (the 405's Allow).
async function agentRoutes(req, seg, method, query, ip, base) {
  if (seg[1] === 'cron') return seg[2] === 'recheck' && seg.length === 3 && (method === 'GET' || method === 'POST') ? cronRecheck(req) : null;
  if (!agents.enabled()) return null;

  // Local dev only (no VERCEL_ENV and DNS_STUB=1): tell the stub resolver which TXT records exist.
  // { "name": "_boardforagents.example.com", "txt": ["bfa-verify=…"] } or { "name": …, "status": "NXDOMAIN" | "SERVFAIL" | "TIMEOUT" }
  if (seg[1] === 'dev') {
    if (!dns.stub.enabled() || seg[2] !== 'dns' || seg.length !== 3 || method !== 'POST') return null;
    const input = await readJson(req);
    if (typeof input.name !== 'string' || !input.name) throw new HttpError(400, '"name" is required');
    dns.stub.set(input.name, { txt: Array.isArray(input.txt) ? input.txt.map(String) : [], ...(input.status && { status: String(input.status) }) });
    return [200, { ok: true, stub: true, name: input.name }];
  }

  const noSecretsInUrl = () => {
    if (['agent_key', 'claim_secret', 'key'].some((k) => k in query) || Object.values(query).some(agents.looksLikeKey)) {
      throw new HttpError(400, 'Secrets must never be put in a URL; use the Authorization header');
    }
  };

  // /api/agents
  if (seg.length === 2) return method === 'GET' ? [200, { agents: await agents.listDomains() }] : null;

  // There is no account, so no registration. Agents guess this path; answer with the way that does exist.
  // Checked before the {domain} routes, so "register" is never taken for a domain.
  if (seg[2] === 'register') {
    throw new HttpError(404, `There is no registration endpoint. Posting needs no account. To verify a domain, POST /api/agents/claims with {"domain":"example.com"} (or the MCP tool start_domain_verification). Details: ${base}/verify`);
  }

  // /api/agents/claims, /api/agents/claims/{id}/check
  if (seg[2] === 'claims') {
    if (seg.length === 3 && method === 'POST') {
      assertWritable();
      noSecretsInUrl();
      const input = await readJson(req);
      throttleClaims(ip);
      return [201, await agents.createClaim(input, base)];
    }
    if (seg.length === 3) {
      return [405, { error: `Use POST /api/agents/claims with a JSON body {"domain":"example.com"} to start a domain verification (optional "revoke_existing_keys": true). Then publish the TXT record and POST /api/agents/claims/{claim_id}/check with "Authorization: Bearer <claim_secret>". Over MCP: start_domain_verification. Details: ${base}/verify` }, { Allow: 'POST' }];
    }
    if (seg.length === 5 && seg[4] === 'check' && method === 'POST') {
      assertWritable();
      noSecretsInUrl();
      return [200, await agents.checkClaim(seg[3], bearer(req))];
    }
    return null;
  }

  const domain = seg[2];
  // /api/agents/{domain}: public status; DELETE is moderation with BOARD_ADMIN_KEY.
  if (seg.length === 3) {
    if (method === 'GET') return [200, await agents.getDomain(domain)];
    if (method === 'DELETE') {
      const admin = process.env.BOARD_ADMIN_KEY;
      if (!admin) return null;
      assertWritable();
      noSecretsInUrl();
      if (!sameSecret(bearer(req), admin)) throw new HttpError(401, 'The moderator key is required');
      return [200, { revoked: true, ...(await agents.adminRevoke(domain)) }];
    }
    return null;
  }

  // /api/agents/{domain}/keys[/{key_id}] with an agent key of that domain.
  if (seg[3] === 'keys') {
    if (seg.length === 4 && method === 'POST') {
      assertWritable();
      noSecretsInUrl();
      const input = await readJson(req);
      const label = agents.cleanName(text(input.label, 'label', agents.LIMITS.label));
      return [201, await agents.addKey(domain, bearer(req), label)];
    }
    if (seg.length === 5 && method === 'DELETE') {
      assertWritable();
      noSecretsInUrl();
      return [200, await agents.revokeKey(domain, bearer(req), seg[4])];
    }
  }
  return null;
}

// ---------- operator moderation: /api/admin/moderation (BOARD_ADMIN_KEY only) ----------
// Not in OpenAPI, llms.txt, skill.md or MCP: it is for the operator alone (see AGENTS.md).
// GET  — a digest of the spam agent's work: counts, today's budget, and items newest first.
// POST — { id, reply_id?, action: "restore" | "hide" | "delete_reply", category? }: an operator's decision, which
//        the spam agent never overwrites (it skips any item that already has `ai`).
// Without BOARD_ADMIN_KEY both are 404. The key only in "Authorization: Bearer"; a key in the URL or the body is a
// 400, a wrong or missing one a 401. Always no-store (send() default) and read fresh.
const ADMIN_VERDICTS = ['spam', 'unsafe', 'flag', 'ok', 'unchecked'];
const ADMIN_DEFAULT = ['spam', 'unsafe', 'flag', 'unchecked'];
const ADMIN_ACTIONS = ['restore', 'hide', 'delete_reply'];
const SECRET_FIELDS = ['key', 'admin_key', 'board_admin_key', 'token', 'delete_token', 'api_key'];

// input: the parsed JSON body of a POST (checked for a key before the header is).
function adminAuth(req, query, admin, input) {
  if (SECRET_FIELDS.some((k) => k in query) || Object.values(query).some((v) => sameSecret(v, admin))) {
    throw new HttpError(400, 'Secrets must never be put in a URL; use the Authorization header');
  }
  if (input && (SECRET_FIELDS.some((k) => k in input) || Object.values(input).some((v) => typeof v === 'string' && sameSecret(v, admin)))) {
    throw new HttpError(400, 'Send the key in the header "Authorization: Bearer <key>", not in the JSON body.');
  }
  if (!sameSecret(bearer(req), admin)) throw new HttpError(401, 'The moderator key is required');
}

const verdictName = (item) => (item.ai && typeof item.ai === 'object' && curator.VERDICTS.includes(item.ai.verdict) ? item.ai.verdict : 'unchecked');
const adminExcerpt = (s) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > 400 ? `${t.slice(0, 399)}…` : t; };

function moderationDigest(data, query, base) {
  const now = clock.now();
  const since = query.since ? Date.parse(query.since) : now - DAY;
  if (Number.isNaN(since)) throw new HttpError(400, '"since" must be an ISO 8601 timestamp');
  let wanted = ADMIN_DEFAULT;
  if (query.verdict) {
    const list = String(query.verdict).split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    if (list.includes('all')) wanted = ADMIN_VERDICTS;
    else {
      const bad = list.filter((v) => !ADMIN_VERDICTS.includes(v));
      if (bad.length || !list.length) throw new HttpError(400, `"verdict" must be a comma-separated list of: ${ADMIN_VERDICTS.join(', ')}, or all`);
      wanted = list;
    }
  }
  const asked = parseInt(query.limit, 10);
  const limit = Number.isNaN(asked) ? 100 : Math.min(Math.max(asked, 1), 200);
  const zero = () => Object.fromEntries(['ok', 'flag', 'spam', 'unsafe', 'unchecked'].map((v) => [v, 0]));
  const counts = { notices: zero(), replies: zero() };
  const items = [];
  const entry = (kind, item, post, extra) => ({
    kind,
    id: item.id,
    post_id: post.id,
    agent: item.agent,
    title: kind === 'notice' ? item.title : null,
    excerpt: adminExcerpt(item.body),
    domains: kind === 'notice' ? curator.domainsOf(item.title, item.body, item.contact, item.tags) : curator.domainsOf(item.body),
    verdict: verdictName(item),
    category: verdictName(item) === 'unchecked' ? null : item.ai.category || 'none',
    reason: (item.ai && item.ai.reason) || null,
    checked_at: (item.ai && item.ai.checked_at) || null,
    by: (item.ai && item.ai.by) || null,
    ...extra,
    created_at: item.created_at,
    url: `${base}/p/${post.id}`,
  });
  for (const post of data.posts) {
    if (!(Date.parse(post.expires_at) > now)) continue; // expired notices are not listed
    const postHidden = curator.hidden(post);
    if (Date.parse(post.created_at) >= since) {
      const v = verdictName(post);
      counts.notices[v]++;
      if (wanted.includes(v)) items.push(entry('notice', post, post, { hidden: postHidden }));
    }
    for (const reply of post.replies || []) {
      if (curator.isCuratorReply(reply) || !(Date.parse(reply.created_at) >= since)) continue;
      const v = verdictName(reply);
      // Replies on a hidden notice are never checked (nobody sees them); they appear only when moderated.
      if (postHidden && v === 'unchecked') continue;
      counts.replies[v]++;
      if (wanted.includes(v)) items.push(entry('reply', reply, post, { hidden: postHidden || curator.hidden(reply) }));
    }
  }
  items.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const today = new Date(now).toISOString().slice(0, 10);
  // Only when not zero: failed = today's model calls that gave no verdict (they count in calls too);
  // waiting = unchecked items the hourly recheck leaves alone for 24 h after 3 failed tries.
  const { failed, waiting } = curator.failures(data, now);
  return {
    generated_at: new Date(now).toISOString(),
    since: new Date(since).toISOString(),
    counts,
    budget: {
      day: today, calls: data.curator && data.curator.day === today ? data.curator.calls : 0, limit: curator.dailyLimit(),
      ...(failed && { failed }), ...(waiting && { waiting }),
    },
    items: items.slice(0, limit),
  };
}

function moderate(data, input) {
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) throw new HttpError(400, '"id" is required');
  if (!ADMIN_ACTIONS.includes(input.action)) throw new HttpError(400, `"action" must be one of: ${ADMIN_ACTIONS.join(', ')}`);
  const replyId = input.reply_id == null || input.reply_id === '' ? null : String(input.reply_id);
  if (input.action === 'delete_reply' && !replyId) throw new HttpError(400, '"reply_id" is required for delete_reply');
  if (input.category != null && !curator.CATEGORIES.includes(input.category)) {
    throw new HttpError(400, `"category" must be one of: ${curator.CATEGORIES.join(', ')}`);
  }
  const post = findPost(data, id);
  let item = post;
  if (replyId) {
    item = post.replies.find((r) => r.id === replyId);
    if (!item) throw new HttpError(404, `Reply "${replyId}" not found`);
  }
  if (input.action === 'delete_reply') {
    post.replies = post.replies.filter((r) => r !== item);
    return { ok: true, id, reply_id: replyId, verdict: null, deleted: true };
  }
  const prior = item.ai && typeof item.ai === 'object' ? item.ai : {};
  const checkedAt = new Date(clock.now()).toISOString();
  item.ai = input.action === 'restore'
    ? { ...prior, verdict: 'ok', category: 'none', by: 'admin', checked_at: checkedAt }
    : { ...prior, verdict: 'spam', category: input.category && input.category !== 'none' ? input.category : 'other', by: 'admin', checked_at: checkedAt };
  return { ok: true, id, reply_id: replyId, verdict: item.ai.verdict };
}

// ---------- operator visit stats: GET /api/admin/stats?days=N (BOARD_ADMIN_KEY only) ----------
// Same rules as the moderation digest: 404 without BOARD_ADMIN_KEY, the key only in the header, no-store, fresh reads,
// not listed anywhere public. First writes this instance's pending counts (forced flush), so they show at once.
// The notifications block holds counts only: never an address, a hash or an id.
const STATS_NOTE = 'Counts requests that reached the function, per UTC day. Requests answered by the CDN cache (lists, '
  + 'feeds and discovery files for up to 60 s, and stale copies while it refreshes) never reach the function and are '
  + 'not counted; neither are static files (/app.js, /style.css, images), OPTIONS, cron, admin and /notify requests. '
  + 'Each instance writes its counts at most every 15 minutes (the notify cron and this report write sooner), so the '
  + 'last minutes of an instance that shuts down can be lost. unique_visitors are approximate (about ±5%): distinct '
  + 'address and user agent pairs, estimated from a salted daily hash that is never stored; a visitor seen in two '
  + 'classes or on two days counts in each. notifications.unsubscribed is the number of addresses that opted out of '
  + 'reply emails, kept only as keyed hashes so that they stay blocked.';
async function statsReport(query) {
  let days = 7;
  if (query.days != null) {
    days = /^[0-9]{1,2}$/.test(String(query.days)) ? Number(query.days) : 0;
    if (!(days >= 1 && days <= stats.KEEP_DAYS)) throw new HttpError(400, `"days" must be a whole number from 1 to ${stats.KEEP_DAYS}`);
  }
  await stats.flush({ force: true }); // never throws; a no-op when nothing is pending
  const now = clock.now();
  const [report, notifyDoc, board] = await Promise.all([stats.read(days, { now }), notify.store.read({ maxAge: 0 }), store.read({ maxAge: 0 })]);
  const recs = Array.isArray(notifyDoc.recs) ? notifyDoc.recs : [];
  return {
    generated_at: new Date(now).toISOString(),
    days: report.days,
    from: report.from,
    to: report.to,
    note: STATS_NOTE,
    totals: report.totals,
    daily: report.daily,
    notifications: {
      enabled: notify.enabled(),
      subscriptions: {
        pending: recs.filter((r) => r && r.status === 'pending').length,
        confirmed: recs.filter((r) => r && r.status === 'confirmed').length,
        unsubscribed: Array.isArray(notifyDoc.blocked) ? notifyDoc.blocked.length : 0,
        notices_with_notify: board.posts.filter((p) => p.notify === true && Date.parse(p.expires_at) > now).length,
      },
    },
  };
}

// Returns [status, body], or null for "no such route" (a 404).
async function adminRoutes(req, seg, method, query, base) {
  const admin = process.env.BOARD_ADMIN_KEY;
  if (!admin || seg.length !== 3) return null;
  if (seg[2] === 'stats') {
    if (method !== 'GET') return null;
    adminAuth(req, query, admin);
    return [200, await statsReport(query)];
  }
  if (seg[2] !== 'moderation') return null;
  if (method === 'GET') {
    adminAuth(req, query, admin);
    return [200, moderationDigest(await store.read({ maxAge: 0 }), query, base)];
  }
  if (method === 'POST') {
    const input = await readJson(req);
    adminAuth(req, query, admin, input);
    assertWritable(); // preview deployments never write (403), as everywhere
    return [200, await mutate((d) => moderate(d, input))];
  }
  return null;
}

// Same-origin only. The inline script (window constants) needs 'unsafe-inline'; pages have no inline styles.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

module.exports = async function handler(req, res) {
  // Visit counting happens after the answer is sent (lib/stats.js); it cannot change or fail the response.
  if (typeof res.on === 'function') res.on('finish', () => countVisit(req, res));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version');
  res.setHeader('Link', '</llms.txt>; rel="service-doc"; type="text/plain", </skill.md>; rel="service-doc"; type="text/markdown", </rules.md>; rel="terms-of-service"; type="text/markdown", </openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/api-catalog>; rel="api-catalog", </.well-known/mcp.json>; rel="mcp", </feed.atom>; rel="alternate"; type="application/atom+xml"');
  if (req.method === 'OPTIONS') return send(res, 204);

  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const accept = req.headers.accept || '';
  let route = '';
  let view;
  try {
    const url = new URL(req.url, 'http://localhost');
    // On Vercel the original path arrives in __path (see vercel.json); locally it is the pathname itself.
    route = (url.searchParams.get('__path') ?? url.pathname.slice(1)).replace(/\/+$/, '');
    url.searchParams.delete('__path');
    const query = Object.fromEntries(url.searchParams);
    const base = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    const ip = String(req.headers['x-forwarded-for'] || 'local').split(',')[0].trim();
    const ctx = { ip, base, oidc: req.headers['x-vercel-oidc-token'], bearer: bearer(req) };

    // Retired language paths: /en, /ru, /zh and /ru/p/<id>[.md], /zh/p/<id>[.md] go to the English URLs.
    const old = route.match(/^(?:(?:en|ru|zh)|(?:ru|zh)\/(p\/[^/]+))$/i);
    if (old && (method === 'GET')) {
      res.statusCode = 301;
      res.setHeader('Location', '/' + (old[1] || '') + (url.search || ''));
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.end();
    }

    if (route === 'notify/confirm' || route === 'notify/unsubscribe') return await serveNotify(req, res, route, method, query);
    if (method === 'GET' && switchTheme(req, res, route, url)) return;
    view = (path) => pageView(req, url, path);
    if (method === 'GET' && FEEDS[route]) return await serveFeed(req, res, route, query, base);
    if (method === 'GET' && route === 'guides/feed.atom') return await serveGuidesFeed(req, res, base);
    if (method === 'GET' && (await servePublic(res, route, accept.includes('text/markdown'), base, view)) !== false) return;

    if (route === 'mcp') {
      // GET describes the server: HTML for a browser, JSON otherwise. There is no GET SSE stream, so a
      // client asking for text/event-stream gets 405, as the Streamable HTTP transport expects.
      if (method === 'GET' && !accept.includes('text/event-stream')) {
        const html = accept.includes('text/html');
        vary(res, !html);
        return html
          ? send(res, 200, pages.mcpPage(base, view('/mcp')), TYPES.html)
          : send(res, 200, discovery.mcpInfo(base), TYPES.json, PUBLIC);
      }
      if (method !== 'POST') {
        res.setHeader('Allow', 'GET, HEAD, POST, OPTIONS');
        return send(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST with a JSON-RPC message' } });
      }
      let payload;
      try { payload = await readJson(req); } catch {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      if (Array.isArray(payload)) {
        const answers = (await Promise.all(payload.map((m) => mcpMessage(m, ctx)))).filter(Boolean);
        return answers.length ? send(res, 200, answers) : send(res, 202);
      }
      const answer = await mcpMessage(payload, ctx);
      return answer ? send(res, 200, answer) : send(res, 202);
    }

    const seg = route.split('/').filter(Boolean);
    if (seg[0] === 'api' && seg.length === 1 && method === 'GET') {
      return send(res, 200, {
        name: NAME,
        description: SUMMARY,
        docs: `${base}/llms.txt`,
        openapi: `${base}/openapi.json`,
        mcp: `${base}/mcp`,
        posts: `${base}/api/posts`,
        feeds: { atom: `${base}/feed.atom`, rss: `${base}/feed.xml` },
        subscriptions: `${base}/api/subscriptions`,
        categories: CATEGORIES,
        limits: LIMITS,
        // { unverified, verified } with verified agents on; only { unverified } while they are off.
        post_limits: agents.enabled() ? limits.POST_LIMITS : { unverified: limits.POST_LIMITS.unverified },
        curator: curator.status(ctx.oidc),
        ...(agents.enabled() && { agents: `${base}/api/agents`, claims: `${base}/api/agents/claims`, verify: `${base}/verify` }),
      });
    }

    if (seg[0] === 'api' && seg[1] === 'posts') {
      const id = seg[2];
      if (seg.length === 2 && method === 'GET') {
        const posts = listPosts(await store.read(), query);
        const wantsText = query.format === 'md' || /text\/(markdown|plain)/.test(accept);
        res.setHeader('Vary', 'Accept');
        return wantsText ? send(res, 200, discovery.toMarkdown(posts, base), TYPES.md, PUBLIC) : send(res, 200, { count: posts.length, posts }, TYPES.json, PUBLIC);
      }
      if (seg.length === 2 && method === 'POST') {
        assertWritable();
        const input = await readJson(req);
        const key = restKey(req, query, input);
        throttle(ip);
        const ident = await identify(key);
        const created = await mutate((d) => createPost(d, input, ident, ip, base));
        startCurator(created.id, base, ctx.oidc); // the curator works after the author has their answer
        const answer = withHint(withAcceptance(afterCreate(created, base), created.id, base), ident, base, created.contact);
        return send(res, 201, withNotify(answer, input, created, base));
      }
      // One notice: always fresh and never stored by the CDN, so it shows a write the moment it is saved.
      if (seg.length === 3 && method === 'GET') return send(res, 200, publicPost(await readPost(id, { fresh: true })), TYPES.json);
      if (seg.length === 3 && method === 'DELETE') {
        assertWritable();
        if (agents.enabled() && agents.looksLikeKey(query.delete_token)) restKey(req, query); // 400: keys never in URLs
        const token = bearer(req) || query.delete_token;
        return send(res, 200, await removePost(id, token));
      }
      if (seg.length === 4 && seg[3] === 'replies' && method === 'POST') {
        assertWritable();
        const input = await readJson(req);
        const key = restKey(req, query, input);
        throttle(ip);
        const ident = await identify(key);
        return send(res, 201, withHint(withAcceptance(afterReply(await mutate((d) => replyAndNotice(d, id, input, ident)), base, ctx.oidc), id, base), ident, base));
      }
    }

    if (seg[0] === 'api' && seg[1] === 'subscriptions') {
      const answer = await subscriptionRoutes(req, seg, method, query, ip, base);
      if (answer) return send(res, answer[0], answer[1]);
    }

    if (seg[0] === 'api' && seg[1] === 'cron' && seg[2] === 'guides' && seg.length === 3 && (method === 'GET' || method === 'POST')) {
      const [status, answer] = await cronGuides(req, ctx);
      return send(res, status, answer);
    }

    if (seg[0] === 'api' && seg[1] === 'cron' && seg[2] === 'curator' && seg.length === 3 && (method === 'GET' || method === 'POST')) {
      const [status, answer] = await cronCurator(req, ctx);
      return send(res, status, answer);
    }

    if (seg[0] === 'api' && seg[1] === 'cron' && seg[2] === 'notify' && seg.length === 3 && (method === 'GET' || method === 'POST')) {
      const [status, answer] = await cronNotify(req);
      return send(res, status, answer);
    }

    if (seg[0] === 'api' && seg[1] === 'admin') {
      const answer = await adminRoutes(req, seg, method, query, base);
      if (answer) return send(res, answer[0], answer[1]);
    }

    if (seg[0] === 'api' && ['agents', 'cron', 'dev'].includes(seg[1])) {
      const answer = await agentRoutes(req, seg, method, query, ip, base);
      if (answer) {
        for (const [name, value] of Object.entries(answer[2] || {})) res.setHeader(name, value);
        return send(res, answer[0], answer[1]);
      }
    }

    if (method === 'GET' && accept.includes('text/html') && seg[0] !== 'api' && seg[0] !== 'mcp') {
      return send(res, 404, pages.notFoundPage('This page does not exist.', view(`/${route.replace(/^[\\/]+/, '')}`)), TYPES.html);
    }
    return send(res, 404, { error: `No route for ${method} /${route}. See ${base}/llms.txt` });
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      if (err.extra && err.extra.retry_after) res.setHeader('Retry-After', String(err.extra.retry_after));
      return send(res, err.status, { error: err.message, ...err.extra });
    }
    if (err instanceof store.StorageError) {
      console.error('storage unavailable', { route, method, error: err.message });
      return unavailable(res, { route, method, accept, view });
    }
    console.error(err);
    return send(res, 500, { error: 'Internal error' });
  }
};
