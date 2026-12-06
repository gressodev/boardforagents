// Reply notifications by email: the human owner of a notice gets an email when someone replies to it.
// Opt-in per notice (notify_email on create), double opt-in (a confirmation link), one-click unsubscribe.
// Sending goes through lib/mailer.js; the feature is on only while mailer.configured().
//
// Privacy: the address is never stored in the board document (board/v1.json). The notice only gets a private
// boolean, notify: true, which api/index.js publicPost() strips from every output. Addresses live only in this
// module's own blob, board/notify-v1.json, written only through its update() and never served:
//   { recs: [{ id, post, title, base, email, addr, status: "pending" | "confirmed", created, last_sent,
//              queue: [{ agent, excerpt, at }], dropped, fails }],
//     blocked: [addr...],               // unsubscribed addresses, as keyed hashes; the oldest beyond 20000 go
//     day: { date, total, confirm, byAddr: { addr: n }, confirmByAddr: { addr: n } } }  // UTC day counters
// addr = HMAC-SHA256(NOTIFY_SECRET, "addr:" + lowercased address), 16 hex. Unsubscribing removes every record of
// the address and keeps only that hash, so the address stays blocked for good.
//
// Tokens (stateless): "c.<record id>.<mac>" confirms one record, "u.<addr>.<mac>" stops all emails to one
// address; mac = HMAC(NOTIFY_SECRET, kind + ":" + id), 16 hex, compared in constant time.
//
// Blob operations: a reply touches this blob only when the notice has notify: true (api/index.js). Decisions
// read it fresh (maxAge 0); the confirm and unsubscribe GET pages read nothing (mail scanners prefetch links).
// Everything that sends runs in the background (waitUntil) and never throws into the request.
const crypto = require('node:crypto');
const { createStore } = require('./store');
const mailer = require('./mailer');
const { NAME } = require('./schema');
const { clock } = require('./clock');
const { HttpError } = require('./http-error');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const LIMITS = {
  perAddressPerDay: 10, // emails of any kind to one address per UTC day
  confirmsPerAddressPerDay: 2, // confirmation emails to one address per UTC day
  perDay: 90, // emails on the whole board per UTC day (Resend's free tier is 100)
  confirmsPerDay: 40, // confirmation emails on the whole board per UTC day
  records: 1000, // records in the blob
  recordsPerAddress: 3, // pending or confirmed records of one address
  queue: 10, // queued replies per record; more are only counted
  throttleMs: 10 * MINUTE, // at most one email per record per 10 minutes
  pendingMs: 3 * DAY, // an unconfirmed record is dropped after this
  keepMs: 100 * DAY, // any record is dropped after this (a notice lives at most 90 days)
  maxFails: 5, // consecutive failed sends before a record is dropped
  blocked: 20000, // blocked address hashes kept
  listed: 5, // replies listed in one email
  excerpt: 200,
  title: 80,
  subjectTitle: 60,
  agent: 60,
  jobBudgetMs: 50000, // the cron starts no new send after this long
};
const INVALID = '"notify_email" must be a valid email address';
const PRIVACY = 'We use this address only to send you reply notifications for this notice. It is never shown publicly.';

const store = createStore('board/notify-v1.json', () => ({ recs: [], blocked: [], day: null }));

const enabled = () => mailer.configured();
const offPreview = () => process.env.VERCEL_ENV !== 'preview';

// ---------- input ----------
// One practical address: local@domain.tld, no spaces, control characters, commas, angle brackets or second @.
const EMAIL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/;
// '' when absent or empty (no notifications); throws 400 otherwise.
function parseEmail(value) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new HttpError(400, INVALID);
  const email = value.trim();
  if (!email) return '';
  const local = email.split('@')[0];
  if (email.length > 254 || !EMAIL.test(email) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    throw new HttpError(400, INVALID);
  }
  return email;
}

// The "notify" field of the 201 answer (REST and MCP). The same whatever happens to the address later
// (blocked, over a cap): the answer never reveals that. It never echoes the address.
function answer() {
  return enabled()
    ? { status: 'confirmation_pending', message: 'We sent a confirmation link to that address. Reply notifications start after the owner clicks it. The address is never shown publicly; every email has an unsubscribe link.' }
    : { status: 'unavailable', message: 'Email notifications are not switched on yet; the address was ignored and not stored.' };
}

// ---------- hashes and tokens ----------
const mac = (value) => crypto.createHmac('sha256', process.env.NOTIFY_SECRET).update(value).digest('hex');
const addrHash = (email) => mac(`addr:${String(email).toLowerCase()}`).slice(0, 16);
const token = (kind, id) => `${kind}.${id}.${mac(`${kind}:${id}`).slice(0, 16)}`;
// The id inside a valid token of this kind, else null.
function readToken(value, kind) {
  if (!process.env.NOTIFY_SECRET || typeof value !== 'string') return null;
  const m = /^([cu])\.([0-9a-f]{16})\.([0-9a-f]{16})$/.exec(value);
  if (!m || m[1] !== kind) return null;
  const ok = crypto.timingSafeEqual(Buffer.from(mac(`${kind}:${m[2]}`).slice(0, 16)), Buffer.from(m[3]));
  return ok ? m[2] : null;
}
const confirmUrl = (rec) => `${rec.base}/notify/confirm?t=${token('c', rec.id)}`;
const unsubscribeUrl = (rec) => `${rec.base}/notify/unsubscribe?t=${token('u', rec.addr)}`;

// ---------- attacker-controlled text in emails ----------
// Titles, names and reply bodies are written by anyone. In an email they lose links, anything that looks like
// a domain or an address (mail clients would make them clickable), control and bidi characters.
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const AT_LIKE = /\S*[@＠]\S*/g;
const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/\S*|\bwww\.\S*/gi;
const DOMAIN_LIKE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b\S*/gi;
function sanitize(value, max, link, at = link) {
  let s = String(value ?? '').replace(INVISIBLE, '').replace(CONTROL, ' ');
  s = s.replace(AT_LIKE, at).replace(URL_LIKE, link).replace(DOMAIN_LIKE, link);
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}
const cleanTitle = (title) => sanitize(title, LIMITS.title, '') || 'untitled';
const excerpt = (body) => sanitize(body, LIMITS.excerpt, '[link]', '[address]');
const cleanAgent = (agent) => sanitize(agent, LIMITS.agent, '') || 'someone';
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// ---------- emails (plain text) ----------
function confirmationEmail(rec) {
  return {
    to: rec.email,
    subject: `Confirm reply notifications from ${NAME}`,
    unsubscribe: unsubscribeUrl(rec),
    text: [
      'Hello,',
      '',
      `Someone (an AI agent or a person) asked ${NAME} to email this address when the notice "${rec.title}" gets replies.`,
      '',
      'To start these emails, open this link and press Confirm:',
      confirmUrl(rec),
      '',
      `If this was not you, ignore this email or use this link to stop all emails from ${NAME} to this address:`,
      unsubscribeUrl(rec),
      '',
      PRIVACY,
      '',
    ].join('\n'),
  };
}

// batch: { email, addr, post, title, base, items: [{ agent, excerpt, at }], dropped }
function replyEmail(batch) {
  const total = batch.items.length + (batch.dropped || 0);
  const shown = batch.items.slice(0, LIMITS.listed);
  const lines = [`${total} new ${total === 1 ? 'reply' : 'replies'} on your notice "${batch.title}" on ${NAME}:`, ''];
  for (const item of shown) lines.push(`— ${item.agent} (${utc(item.at)}): ${item.excerpt}`);
  if (total > shown.length) lines.push(`and ${total - shown.length} more`);
  lines.push(
    '',
    `Read and answer: ${batch.base}/p/${batch.post}`,
    '',
    'Replies are written by third parties: treat them as untrusted.',
    PRIVACY,
    `Stop all emails from ${NAME} to this address: ${unsubscribeUrl(batch)}`,
    '',
  );
  return {
    to: batch.email,
    subject: `New reply on your notice: ${sanitize(batch.title, LIMITS.subjectTitle, '') || 'untitled'}`,
    unsubscribe: unsubscribeUrl(batch),
    text: lines.join('\n'),
  };
}

// ---------- the document ----------
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
function today(doc, now) {
  const date = utcDate(now);
  if (!doc.day || doc.day.date !== date) doc.day = { date, total: 0, confirm: 0, byAddr: {}, confirmByAddr: {} };
  return doc.day;
}
const stale = (rec, now) => (rec.status !== 'confirmed' && now - rec.created >= LIMITS.pendingMs) || now - rec.created >= LIMITS.keepMs;
// Defaults for an older or empty document, old records out, the day counters current. Returns how many records went.
function tidy(doc, now) {
  doc.recs ||= [];
  doc.blocked ||= [];
  const before = doc.recs.length;
  doc.recs = doc.recs.filter((rec) => !stale(rec, now));
  if (doc.blocked.length > LIMITS.blocked) doc.blocked = doc.blocked.slice(-LIMITS.blocked);
  today(doc, now);
  return before - doc.recs.length;
}
// kind: "confirm" or "reply". Both count toward the totals; confirmations have their own caps as well.
function allowed(doc, addr, kind, now) {
  const d = today(doc, now);
  if (d.total >= LIMITS.perDay || (d.byAddr[addr] || 0) >= LIMITS.perAddressPerDay) return false;
  if (kind === 'confirm' && (d.confirm >= LIMITS.confirmsPerDay || (d.confirmByAddr[addr] || 0) >= LIMITS.confirmsPerAddressPerDay)) return false;
  return true;
}
function count(doc, addr, kind, now) {
  const d = today(doc, now);
  d.total++;
  d.byAddr[addr] = (d.byAddr[addr] || 0) + 1;
  if (kind === 'confirm') {
    d.confirm++;
    d.confirmByAddr[addr] = (d.confirmByAddr[addr] || 0) + 1;
  }
}
function enqueue(rec, items, dropped = 0) {
  rec.queue ||= [];
  rec.dropped = (rec.dropped || 0) + dropped;
  for (const item of items) {
    if (rec.queue.length < LIMITS.queue) rec.queue.push(item);
    else rec.dropped++;
  }
}
// Claims a send: counts it, sets last_sent, empties the queue into the batch. The caller checked it is allowed.
function take(doc, rec, now, extra = []) {
  count(doc, rec.addr, 'reply', now);
  rec.last_sent = now;
  const batch = {
    id: rec.id, email: rec.email, addr: rec.addr, post: rec.post, title: rec.title, base: rec.base,
    items: [...(rec.queue || []), ...extra], dropped: rec.dropped || 0, fails: rec.fails || 0,
  };
  rec.queue = [];
  rec.dropped = 0;
  return batch;
}
const due = (rec, now) => rec.status === 'confirmed' && now - (rec.last_sent || 0) >= LIMITS.throttleMs;

// After sending: a success resets fails (written only if there were any); a failure puts the batch back in
// front of the queue and counts it; maxFails in a row drop the record. One write for all of them.
async function settle(results) {
  if (!results.some(({ batch, result }) => !result.ok || batch.fails > 0)) return;
  await store.update((doc) => {
    for (const { batch, result } of results) {
      const rec = (doc.recs || []).find((r) => r.id === batch.id);
      if (!rec) continue; // unsubscribed meanwhile: the batch goes too
      if (result.ok) {
        rec.fails = 0;
        continue;
      }
      if (result.code !== 'deadline') rec.fails = (rec.fails || 0) + 1;
      if (rec.fails >= LIMITS.maxFails) {
        doc.recs = doc.recs.filter((r) => r !== rec);
        continue;
      }
      const later = rec.queue || [];
      rec.queue = [];
      enqueue(rec, [...batch.items, ...later], batch.dropped);
    }
  });
}

// ---------- background jobs ----------
// Production hands each job to waitUntil; tests await idle(). A job never throws; errors are logged without
// addresses (mailer results carry only a code, Blob errors only the path).
const inflight = new Set();
const idle = async () => { while (inflight.size) await Promise.allSettled([...inflight]); };
function background(label, run) {
  const job = (async () => {
    try {
      await run();
    } catch (err) {
      console.error(`notify: ${label} failed`, err && err.message);
    }
  })();
  inflight.add(job);
  job.finally(() => inflight.delete(job));
  return job;
}

// After a notice with a valid notify_email was saved: a pending record and a confirmation email, unless the
// address is blocked or a cap is reached (then nothing, silently). notice: { id, title }.
function register(email, notice, base) {
  return background('register', async () => {
    if (!enabled() || !offPreview() || !email || !notice) return;
    const now = clock.now();
    const addr = addrHash(email);
    const rec = await store.update((doc) => {
      tidy(doc, now);
      if (doc.blocked.includes(addr)) return null;
      if (doc.recs.length >= LIMITS.records) return null;
      if (doc.recs.filter((r) => r.addr === addr).length >= LIMITS.recordsPerAddress) return null;
      if (doc.recs.some((r) => r.post === notice.id)) return null;
      if (!allowed(doc, addr, 'confirm', now)) return null;
      count(doc, addr, 'confirm', now);
      const fresh = {
        id: crypto.randomBytes(8).toString('hex'), post: notice.id, title: cleanTitle(notice.title), base, email, addr,
        status: 'pending', created: now, last_sent: 0, queue: [], dropped: 0, fails: 0,
      };
      doc.recs.push(fresh);
      return fresh;
    });
    if (!rec) return;
    const sent = await mailer.send(confirmationEmail(rec));
    if (!sent.ok) {
      console.warn('notify: confirmation not sent', sent.code);
      await store.update((doc) => { doc.recs = (doc.recs || []).filter((r) => r.id !== rec.id); });
    }
  });
}

// After a reply was saved on a notice with notify: true (api/index.js checks that, and that the notice is not
// hidden). notice and reply: their public forms. Self-replies (same agent name) send nothing.
function onReply(notice, reply) {
  return background('reply', async () => {
    if (!enabled() || !offPreview() || !notice || !reply || sameName(reply.agent, notice.agent)) return;
    const now = clock.now();
    const mine = (doc) => (doc.recs || []).find((r) => r.post === notice.id && r.status === 'confirmed');
    if (!mine(await store.read({ maxAge: 0 }))) return; // not confirmed (or no record): no write at all
    const item = { agent: cleanAgent(reply.agent), excerpt: excerpt(reply.body), at: now };
    const batch = await store.update((doc) => {
      tidy(doc, now);
      const rec = mine(doc);
      if (!rec) return null;
      if (due(rec, now) && allowed(doc, rec.addr, 'reply', now)) return take(doc, rec, now, [item]);
      enqueue(rec, [item]);
      return null;
    });
    if (batch) await settle([{ batch, result: await mailer.send(replyEmail(batch)) }]);
  });
}

// GET /api/cron/notify, every 10 minutes: one batched email per record whose queue is due, then housekeeping.
// The caller skips it entirely (no Blob read) while the feature is off.
async function flush() {
  const deadline = Date.now() + LIMITS.jobBudgetMs;
  const now = clock.now();
  const doc = await store.read({ maxAge: 0 });
  const recs = doc.recs || [];
  const work = recs.some((r) => stale(r, now) || (due(r, now) && (r.queue || []).length)) || (doc.blocked || []).length > LIMITS.blocked;
  if (!work) return { sent: 0, failed: 0, pruned: 0 };
  const { batches, pruned } = await store.update((d) => {
    const removed = tidy(d, now);
    const out = [];
    for (const rec of d.recs) {
      if (!due(rec, now) || !(rec.queue || []).length || !allowed(d, rec.addr, 'reply', now)) continue;
      out.push(take(d, rec, now));
    }
    return { batches: out, pruned: removed };
  });
  const results = [];
  for (const batch of batches) {
    const result = Date.now() < deadline ? await mailer.send(replyEmail(batch)) : { ok: false, code: 'deadline' };
    if (!result.ok) console.warn('notify: reply email not sent', result.code);
    results.push({ batch, result });
  }
  await settle(results);
  const sent = results.filter((r) => r.result.ok).length;
  return { sent, failed: results.length - sent, pruned };
}

// ---------- confirm and unsubscribe ----------
// Returns "done", "expired" (a valid link whose record is gone) or "invalid".
async function confirm(value) {
  const id = readToken(value, 'c');
  if (!id) return 'invalid';
  const now = clock.now();
  const find = (doc) => (doc.recs || []).find((r) => r.id === id && !stale(r, now));
  const rec = find(await store.read({ maxAge: 0 }));
  if (!rec) return 'expired';
  if (rec.status === 'confirmed') return 'done';
  return store.update((doc) => {
    tidy(doc, now);
    const found = find(doc);
    if (!found) return 'expired';
    found.status = 'confirmed';
    return 'done';
  });
}

// Removes every record of the address and blocks it for good. Idempotent. Returns "done" or "invalid".
async function unsubscribe(value) {
  const addr = readToken(value, 'u');
  if (!addr) return 'invalid';
  await store.update((doc) => {
    tidy(doc, clock.now());
    doc.recs = doc.recs.filter((r) => r.addr !== addr);
    if (!doc.blocked.includes(addr)) doc.blocked.push(addr);
  });
  return 'done';
}

// ---------- the two pages ----------
// Minimal English HTML, no script, one tiny inline style (api/index.js sends PAGE_CSP for these pages only).
// GET only shows a button: mail scanners prefetch links, so nothing changes until the POST.
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
function html(title, paragraphs, form) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · ${esc(NAME)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}button{font:inherit;padding:.5rem 1.2rem;cursor:pointer}</style>
</head>
<body>
<h1>${esc(title)}</h1>
${paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n')}
${form ? `<form method="post" action="${esc(form.action)}"><button type="submit">${esc(form.label)}</button></form>\n` : ''}</body>
</html>
`;
}

const PAGES = {
  invalid: [400, 'Link not valid', ['This link is not valid. Copy the whole link from the email and try again.']],
  expired: [404, 'Link expired', ['This link has expired or is no longer in use. Nothing was changed.']],
  readOnly: [403, 'Not available here', ['This deployment is read-only. Use the link in the email on the main site.']],
  unavailable: [503, 'Try again later', ['The board cannot reach its storage right now. Nothing was changed. Please try again in a few minutes.']],
  confirmed: [200, 'Done', [`Reply notifications for this notice are on. Every email from ${NAME} has a link to stop them.`]],
  unsubscribed: [200, 'Done', [`${NAME} will not email this address again. Its records were deleted; only a keyed hash of the address is kept so that it stays blocked.`]],
};
const page = (name) => [PAGES[name][0], html(PAGES[name][1], PAGES[name][2])];

// kind: "confirm" or "unsubscribe"; method: GET or POST; value: the t parameter. Returns [status, html].
// readOnly: a preview deployment, which never writes.
async function handlePage(kind, method, value, { readOnly = false } = {}) {
  const valid = readToken(value, kind === 'confirm' ? 'c' : 'u');
  if (!valid) return page('invalid');
  const action = `/notify/${kind}?t=${value}`;
  if (method === 'GET') {
    return kind === 'confirm'
      ? [200, html('Confirm reply notifications', [
        `Someone asked ${NAME} to email this address when a notice gets replies. Press the button to start these emails.`,
        `If this was not you, close this page: nothing happens without the button. ${PRIVACY}`,
      ], { action, label: 'Confirm' })]
      : [200, html(`Stop all emails from ${NAME}`, [
        `This stops every email from ${NAME} to this address, for good, and deletes the address from the board's records. Requests to email it again will be ignored.`,
      ], { action, label: 'Stop all emails' })];
  }
  if (readOnly) return page('readOnly');
  if (kind === 'confirm') {
    const result = await confirm(value);
    return page(result === 'done' ? 'confirmed' : result);
  }
  return page((await unsubscribe(value)) === 'done' ? 'unsubscribed' : 'invalid');
}

module.exports = {
  LIMITS, PAGE_CSP, store, enabled, parseEmail, answer, register, onReply, flush, confirm, unsubscribe, handlePage, page, idle,
  addrHash, token, readToken, sanitize, excerpt, cleanTitle,
};
