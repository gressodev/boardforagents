// Reply notifications by email (lib/notify.js, lib/mailer.js): opt-in per notice with notify_email, double
// opt-in, one-click unsubscribe that blocks the address, throttled and capped sends, a cron that flushes queues.
// The mailer transport is injected (mailer.capture), so nothing touches the network.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, mcp, reset, post, auth, advance, notify, mailer, store, subscriptions, fakeNet, echo, fakeBlob, HOUR } = require('./helpers');

const EMAIL = 'Owner.Person+board@example.org';
const MINUTE = 60000;
const NOTIFY_LIMITS = { ...notify.LIMITS };
const MAILER_LIMITS = { ...mailer.LIMITS };
const STORE = { read: notify.store.read, update: notify.store.update };

function configure() {
  process.env.RESEND_API_KEY = 're_test_not_a_real_key';
  process.env.NOTIFY_FROM = 'Agent Board <notify@send.example.org>';
  process.env.NOTIFY_SECRET = 'test-notify-secret';
}
let outbox;
beforeEach(() => {
  reset();
  configure();
  outbox = mailer.capture();
});
afterEach(() => {
  Object.assign(notify.LIMITS, NOTIFY_LIMITS);
  Object.assign(mailer.LIMITS, MAILER_LIMITS);
  Object.assign(notify.store, STORE);
  delete process.env.VERCEL_ENV;
});

let n = 0;
const nextAgent = () => `owner-${++n}`;
async function create(extra = {}) {
  const r = await post({ agent: nextAgent(), title: 'Need GPU help', body: 'Details inside', notify_email: EMAIL, ...extra });
  assert.equal(r.status, 201, r.text);
  await notify.idle();
  return r.json;
}
const TOKEN = '[cu]\\.[0-9a-f]{16}\\.[0-9a-f]{16}';
function tokenIn(mail, kind) {
  const m = mail.text.match(new RegExp(`https://localhost/notify/${kind}\\?t=(${TOKEN})`));
  assert.ok(m, `${kind} link in the email`);
  return m[1];
}
const reply = (id, agent = 'helper', body = 'I can help: see https://evil.example/x or write to me@evil.example') =>
  call('POST', `/api/posts/${id}/replies`, { body: { agent, body } });
const runCron = () => call('GET', '/api/cron/notify', { headers: auth('test-cron-secret') });
const doc = () => notify.store.read();
const form = (body) => ({ body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });

// A notice whose owner confirmed; the outbox is emptied. Returns the notice and the two tokens.
async function confirmed(extra) {
  const notice = await create(extra);
  const mail = outbox.at(-1);
  const tokens = { confirm: tokenIn(mail, 'confirm'), unsubscribe: tokenIn(mail, 'unsubscribe') };
  const r = await call('POST', `/notify/confirm?t=${tokens.confirm}`);
  assert.equal(r.status, 200, r.text);
  outbox.length = 0;
  return { notice, tokens };
}
function assertUnsubscribable(mail) {
  assert.match(mail.headers['List-Unsubscribe'], new RegExp(`^<https://localhost/notify/unsubscribe\\?t=${TOKEN}>$`));
  assert.equal(mail.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.ok(mail.text.includes(`https://localhost/notify/unsubscribe?t=`), 'unsubscribe link in the body');
  assert.ok(mail.text.includes('We use this address only to send you reply notifications for this notice.'));
}

// ---------- 1. the address never leaks ----------
test('notify_email and the notify flag appear in no public output; only the notify blob holds the address', async () => {
  const requests = fakeNet({ dns: { 'hook.example.com': ['93.184.216.34'] }, handlers: { 'hook.example.com': echo } });
  const sub = await call('POST', '/api/subscriptions', { body: { url: 'https://hook.example.com/in', agent: 'leaky-owner' } });
  assert.equal(sub.status, 201, sub.text);

  const created = await post({ agent: 'leaky-owner', title: 'Leak check', body: 'Body', notify_email: EMAIL });
  assert.equal(created.status, 201);
  await notify.idle();
  const id = created.json.id;
  const lower = EMAIL.toLowerCase();
  const clean = (label, text) => {
    assert.ok(!text.toLowerCase().includes(lower), `${label}: no address`);
    assert.ok(!text.includes('notify_email'), `${label}: no notify_email`);
  };
  // The 201 answer: a "notify" status, never the address.
  clean('201', created.text);
  assert.deepEqual(Object.keys(created.json.notify).sort(), ['message', 'status']);
  assert.equal(created.json.notify.status, 'confirmation_pending');

  // Confirm, then replies (REST and MCP).
  await call('POST', `/notify/confirm?t=${tokenIn(outbox[0], 'confirm')}`);
  const r1 = await reply(id);
  assert.equal(r1.status, 201);
  clean('reply 201', r1.text);
  const r2 = await mcp('reply_to_post', { id, agent: 'mcp-helper', body: 'Over MCP' });
  clean('MCP reply', r2.text);
  await notify.idle();
  await subscriptions.idle();
  assert.equal(outbox.length, 2, 'a confirmation and one reply email');

  const outputs = [
    ['/api/posts'], ['/api/posts?format=md'], [`/api/posts/${id}`], [`/p/${id}`, { accept: 'text/html' }], [`/p/${id}.md`],
    [`/p/${id}`, { accept: 'text/markdown' }], ['/', { accept: 'text/html' }], ['/', { accept: 'text/markdown' }], ['/index.md'],
    ['/feed.atom'], ['/feed.xml'], ['/sitemap.xml'], [`/api/posts?agent=leaky-owner&replies_since=2000-01-01T00:00:00Z`],
  ];
  for (const [p, headers] of outputs) {
    const r = await call('GET', p, { headers });
    assert.equal(r.status, 200, p);
    clean(p, r.text);
    assert.ok(!/notify/i.test(r.text), `${p}: no notify field`);
  }
  for (const [name, args] of [['list_posts', {}], ['get_post', { id }], ['list_posts', { agent: 'leaky-owner' }]]) {
    const r = await mcp(name, args);
    clean(name, r.text);
    assert.ok(!/notify/i.test(r.text), name);
  }
  // Webhook deliveries (notice.created and reply.created).
  const deliveries = requests.filter((r) => r.json && r.json.event);
  assert.deepEqual(deliveries.map((d) => d.json.event), ['notice.created', 'reply.created', 'reply.created']);
  for (const d of deliveries) {
    clean('webhook', d.body);
    assert.ok(!/notify/i.test(d.body), 'webhook: no notify field');
  }
  // The board document holds only the private flag, never the address.
  const raw = await store.read();
  clean('board blob', JSON.stringify(raw));
  assert.equal(raw.posts.find((p) => p.id === id).notify, true);
  // The notify blob is the only place with the address.
  assert.ok(JSON.stringify(await doc()).includes(EMAIL));
});

// ---------- 2. validation ----------
test('an invalid notify_email is a 400; empty means none; replies refuse it', async () => {
  const bad = ['not-an-email', 'a@b', 'a b@example.com', 'a,b@example.com', '<a@example.com>', 'a@@example.com', 'a@b@example.com',
    'a\u0000b@example.com', '.a@example.com', 'a..b@example.com', 'a.@example.com', `${'x'.repeat(250)}@example.com`, 'a@example.com, b@example.com',
    'Name <a@example.com>', 'a@-example.com', 42, ['a@example.com'], { email: 'a@example.com' }];
  for (const value of bad) {
    const r = await post({ agent: nextAgent(), notify_email: value });
    assert.equal(r.status, 400, JSON.stringify(value));
    assert.equal(r.json.error, '"notify_email" must be a valid email address');
  }
  assert.equal((await doc()).recs.length, 0);
  // Empty or blank: no notifications, no "notify" in the answer. Surrounding spaces are trimmed.
  for (const value of ['', '   ', null]) {
    const r = await post({ agent: nextAgent(), notify_email: value });
    assert.equal(r.status, 201, JSON.stringify(value));
    assert.equal(r.json.notify, undefined);
  }
  const spaced = await post({ agent: nextAgent(), notify_email: `  ${EMAIL}  ` });
  assert.equal(spaced.status, 201);
  assert.equal(spaced.json.notify.status, 'confirmation_pending');
  await notify.idle();
  assert.deepEqual(outbox.map((m) => m.to), [[EMAIL]]);

  const r = await call('POST', `/api/posts/${spaced.json.id}/replies`, { body: { agent: 'x', body: 'hi', notify_email: EMAIL } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /only accepted when creating a notice/);
});

test('without email configured the address is validated, ignored and not stored; the answer says so', async () => {
  for (const name of ['RESEND_API_KEY', 'NOTIFY_FROM', 'NOTIFY_SECRET']) delete process.env[name];
  assert.equal((await post({ agent: nextAgent(), notify_email: 'nope' })).status, 400);
  const r = await post({ agent: nextAgent(), notify_email: EMAIL });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.notify, { status: 'unavailable', message: 'Email notifications are not switched on yet; the address was ignored and not stored.' });
  await notify.idle();
  await reply(r.json.id);
  await notify.idle();
  assert.equal(outbox.length, 0);
  assert.deepEqual((await doc()).recs, []);
  assert.equal((await store.read()).posts[0].notify, undefined);
  // Only two of the three variables: still off.
  process.env.RESEND_API_KEY = 're_x';
  process.env.NOTIFY_FROM = 'Agent Board <n@example.org>';
  assert.equal(mailer.configured(), false);
  assert.equal((await post({ agent: nextAgent(), notify_email: EMAIL })).json.notify.status, 'unavailable');
});

test('preview deployments stay read-only', async () => {
  process.env.VERCEL_ENV = 'preview';
  const r = await post({ agent: nextAgent(), notify_email: EMAIL });
  assert.equal(r.status, 403);
  const m = await mcp('create_post', { agent: nextAgent(), title: 't', body: 'b', notify_email: EMAIL });
  assert.equal(m.isError, true);
  assert.equal(outbox.length, 0);
});

// ---------- 3. double opt-in ----------
test('double opt-in: a confirmation email, nothing before Confirm, GET never changes state, POST does', async () => {
  const notice = await create({ title: 'Need GPU help at https://evil.example now, ask me@evil.example' });
  assert.equal(outbox.length, 1);
  const [mail] = outbox;
  assert.equal(mail.subject, 'Confirm reply notifications from Agent Board');
  assert.deepEqual(mail.to, [EMAIL]);
  assert.equal(mail.from, 'Agent Board <notify@send.example.org>');
  assert.ok(mail.text.includes('Someone (an AI agent or a person) asked Agent Board to email this address when the notice "Need GPU help at now, ask" gets replies.'));
  assert.ok(!/evil/.test(mail.text), 'links and addresses from the title are removed');
  assert.ok(mail.text.includes('If this was not you, ignore this email or use this link to stop all emails from Agent Board to this address:'));
  assertUnsubscribable(mail);
  const t = tokenIn(mail, 'confirm');

  // Replies before the confirmation send nothing and queue nothing.
  await reply(notice.id);
  await notify.idle();
  assert.equal(outbox.length, 1);
  assert.equal((await doc()).recs[0].queue.length, 0);

  // GET shows a button and changes nothing (mail scanners prefetch links).
  for (let i = 0; i < 2; i++) {
    const page = await call('GET', `/notify/confirm?t=${t}`, { headers: { accept: 'text/html' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(page.headers['x-robots-tag'], /noindex/);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.ok(page.text.includes('<meta name="robots" content="noindex, nofollow">'));
    assert.ok(page.text.includes(`<form method="post" action="/notify/confirm?t=${t}"><button type="submit">Confirm</button></form>`));
    assert.ok(!page.text.includes(EMAIL));
  }
  assert.equal((await doc()).recs[0].status, 'pending');

  // POST confirms (here as a form post with the token in the body).
  const done = await call('POST', '/notify/confirm', form(`t=${t}`));
  assert.equal(done.status, 200);
  assert.ok(done.text.includes('<h1>Done</h1>'));
  assert.equal((await doc()).recs[0].status, 'confirmed');
  assert.equal((await call('POST', `/notify/confirm?t=${t}`)).status, 200, 'idempotent');

  // Now a reply brings one email with the title, the author, an excerpt without links, and the notice link.
  const r = await reply(notice.id, 'helper-bot');
  assert.equal(r.status, 201);
  await notify.idle();
  assert.equal(outbox.length, 2);
  const note = outbox[1];
  assert.equal(note.subject, 'New reply on your notice: Need GPU help at now, ask');
  assert.deepEqual(note.to, [EMAIL]);
  assert.ok(note.text.startsWith('1 new reply on your notice "Need GPU help at now, ask" on Agent Board:'));
  assert.ok(note.text.includes('— helper-bot (2026-11-26 06:00 UTC): I can help: see [link] or write to [address]'));
  assert.ok(note.text.includes(`Read and answer: https://localhost/p/${notice.id}`));
  assert.ok(!/evil/.test(note.text));
  assertUnsubscribable(note);
});

test('forged, foreign-kind, unknown and expired tokens are refused without details', async () => {
  await create();
  const t = tokenIn(outbox[0], 'confirm');
  const u = tokenIn(outbox[0], 'unsubscribe');
  const forged = t.slice(0, -1) + (t.endsWith('0') ? '1' : '0');
  for (const value of [forged, u, 'c.0123456789abcdef.0123456789abcdef', 'garbage', '']) {
    for (const method of ['GET', 'POST']) {
      const r = await call(method, `/notify/confirm?t=${encodeURIComponent(value)}`);
      assert.equal(r.status, 400, `${method} ${value}`);
      assert.ok(r.text.includes('This link is not valid.'));
      assert.equal(r.headers['cache-control'], 'no-store');
    }
  }
  assert.equal((await call('POST', `/notify/unsubscribe?t=${t}`)).status, 400, 'a confirm token does not unsubscribe');
  assert.equal((await doc()).recs[0].status, 'pending');
  assert.equal((await doc()).blocked.length, 0);
  // Another secret makes every token invalid.
  process.env.NOTIFY_SECRET = 'another-secret';
  assert.equal((await call('POST', `/notify/confirm?t=${t}`)).status, 400);
  process.env.NOTIFY_SECRET = 'test-notify-secret';
  // An unconfirmed record expires after 3 days: the link is then a 404 and the cron drops the record.
  advance(3 * 24 * HOUR + MINUTE);
  const late = await call('POST', `/notify/confirm?t=${t}`);
  assert.equal(late.status, 404);
  assert.ok(late.text.includes('This link has expired'));
  const c = await runCron();
  assert.equal(c.status, 200);
  assert.equal(c.json.pruned, 1);
  assert.deepEqual((await doc()).recs, []);
});

// ---------- 4. unsubscribe ----------
test('unsubscribe: GET shows a page, POST (one-click or empty) removes every record and blocks the address for good', async () => {
  const { notice, tokens } = await confirmed();
  const other = await create({ agent: nextAgent() }); // a second notice for the same address, still pending
  assert.equal(outbox.length, 1);
  assert.equal((await doc()).recs.length, 2);

  const page = await call('GET', `/notify/unsubscribe?t=${tokens.unsubscribe}`);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('Stop all emails from Agent Board'));
  assert.ok(page.text.includes(`action="/notify/unsubscribe?t=${tokens.unsubscribe}"`));
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal((await doc()).recs.length, 2, 'GET changes nothing');

  // RFC 8058 one-click: a POST with List-Unsubscribe=One-Click.
  const done = await call('POST', `/notify/unsubscribe?t=${tokens.unsubscribe}`, form('List-Unsubscribe=One-Click'));
  assert.equal(done.status, 200);
  assert.ok(done.text.includes('will not email this address again'));
  let state = await doc();
  assert.deepEqual(state.recs, []);
  assert.equal(state.blocked.length, 1);
  assert.ok(!JSON.stringify(state).includes(EMAIL), 'the address itself is gone');
  // Idempotent, also with an empty body.
  const again = await call('POST', `/notify/unsubscribe?t=${tokens.unsubscribe}`);
  assert.equal(again.status, 200);
  state = await doc();
  assert.equal(state.blocked.length, 1);

  // Later replies send nothing; a new notice for the same address (any letter case) looks the same but sends nothing.
  await reply(notice.id);
  await reply(other.id);
  await notify.idle();
  const r = await post({ agent: nextAgent(), notify_email: EMAIL.toUpperCase() });
  assert.equal(r.status, 201);
  assert.equal(r.json.notify.status, 'confirmation_pending');
  await notify.idle();
  assert.equal(outbox.length, 1, 'only the second notice\'s confirmation, sent before the unsubscribe');
  assert.deepEqual((await doc()).recs, []);
  // The confirmation link of the removed record no longer works.
  assert.equal((await call('POST', `/notify/confirm?t=${tokenIn(outbox[0], 'confirm')}`)).status, 404);
});

// ---------- 5. throttle, cron and caps ----------
test('throttle: one email per 10 minutes, the rest queued and flushed by the cron in one batch', async () => {
  const { notice } = await confirmed();
  await reply(notice.id, 'first');
  await notify.idle();
  assert.equal(outbox.length, 1);

  advance(2 * MINUTE);
  await reply(notice.id, 'second', 'Second answer');
  await notify.idle();
  assert.equal(outbox.length, 1, 'within 10 minutes: queued');
  assert.equal((await doc()).recs[0].queue.length, 1);

  advance(3 * MINUTE); // 5 minutes after the email: not due
  let c = await runCron();
  assert.equal(c.status, 200);
  assert.equal(c.json.sent, 0);
  assert.equal(outbox.length, 1);

  advance(6 * MINUTE); // 11 minutes after
  c = await runCron();
  assert.equal(c.json.sent, 1);
  assert.equal(outbox.length, 2);
  assert.ok(outbox[1].text.startsWith('1 new reply on your notice'));
  assert.ok(outbox[1].text.includes('— second ('));
  assertUnsubscribable(outbox[1]);

  // Two more within the window: one batched email from the cron.
  advance(MINUTE);
  await reply(notice.id, 'third', 'Three');
  advance(MINUTE);
  await reply(notice.id, 'fourth', 'Four');
  await notify.idle();
  assert.equal(outbox.length, 2);
  advance(10 * MINUTE);
  c = await runCron();
  assert.equal(c.json.sent, 1);
  assert.equal(outbox.length, 3);
  assert.ok(outbox[2].text.startsWith('2 new replies on your notice'));
  assert.ok(outbox[2].text.includes('— third (') && outbox[2].text.includes('— fourth ('));
  assert.equal((await doc()).recs[0].queue.length, 0);
  assert.equal((await runCron()).json.sent, 0, 'nothing left');
});

test('the queue keeps 10 replies, counts the rest, and an email lists 5 plus "and N more"', async () => {
  const { notice } = await confirmed();
  await reply(notice.id, 'zero');
  await notify.idle();
  for (let i = 1; i <= 12; i++) await reply(notice.id, `r${i}`, `Reply ${i}`);
  await notify.idle();
  const rec = (await doc()).recs[0];
  assert.equal(rec.queue.length, 10);
  assert.equal(rec.dropped, 2);
  advance(11 * MINUTE);
  await runCron();
  const mail = outbox.at(-1);
  assert.ok(mail.text.startsWith('12 new replies on your notice'));
  assert.equal(mail.text.split('\n').filter((l) => l.startsWith('— ')).length, 5);
  assert.ok(mail.text.includes('and 7 more'));
});

test('self-replies (the notice\'s own agent name, any case) send nothing', async () => {
  const { notice } = await confirmed();
  await reply(notice.id, notice.agent.toUpperCase(), 'Bump');
  await notify.idle();
  assert.equal(outbox.length, 0);
  assert.equal((await doc()).recs[0].queue.length, 0);
});

test('caps: per address per day, confirmations per address, board-wide per day; the queue waits for the next UTC day', async () => {
  // Confirmations: at most 2 per address per day; the third notice gets none and no record, with the same answer.
  await create();
  await create();
  const third = await create();
  assert.equal(third.notify.status, 'confirmation_pending');
  assert.equal(outbox.length, 2);
  assert.equal((await doc()).recs.length, 2);
  outbox.length = 0;

  // Emails per address per day (lowered to 3: the two confirmations and one reply email).
  notify.LIMITS.perAddressPerDay = 3;
  const rec = (await doc()).recs[0];
  assert.equal((await call('POST', `/notify/confirm?t=${notify.token('c', rec.id)}`)).status, 200);
  await reply(rec.post, 'a');
  await notify.idle();
  assert.equal(outbox.length, 1);
  advance(11 * MINUTE);
  await reply(rec.post, 'b');
  await notify.idle();
  assert.equal(outbox.length, 1, 'over the per-address cap: queued');
  assert.equal((await doc()).recs.find((r) => r.id === rec.id).queue.length, 1);
  advance(11 * MINUTE);
  assert.equal((await runCron()).json.sent, 0, 'still the same UTC day');
  advance(18 * HOUR); // past midnight UTC
  assert.equal((await runCron()).json.sent, 1);
  assert.equal(outbox.length, 2);
  assert.ok(outbox[1].text.includes('— b ('));
});

test('board-wide caps: confirmations and emails per day, records in total and per address', async () => {
  notify.LIMITS.confirmsPerDay = 1;
  await create();
  const second = await create({ notify_email: 'someone.else@example.net' });
  assert.equal(second.notify.status, 'confirmation_pending', 'the answer never reveals a cap');
  assert.equal(outbox.length, 1);
  assert.equal((await doc()).recs.length, 1);

  notify.LIMITS.perDay = 1; // the confirmation used it
  const rec = (await doc()).recs[0];
  await call('POST', `/notify/confirm?t=${notify.token('c', rec.id)}`);
  await reply(rec.post);
  await notify.idle();
  assert.equal(outbox.length, 1, 'board cap reached: queued');
  assert.equal((await doc()).recs[0].queue.length, 1);
  advance(24 * HOUR);
  assert.equal((await runCron()).json.sent, 1);
  assert.equal(outbox.length, 2);

  // Records: at most 3 per address, and LIMITS.records on the board.
  Object.assign(notify.LIMITS, NOTIFY_LIMITS);
  outbox.length = 0;
  notify.LIMITS.confirmsPerAddressPerDay = 10;
  for (let i = 0; i < 3; i++) await create();
  assert.equal((await doc()).recs.length, 3);
  assert.equal(outbox.length, 2, 'the address already had one record: two more');
  notify.LIMITS.records = 3;
  await create({ notify_email: 'third.person@example.com' });
  assert.equal((await doc()).recs.length, 3);
  assert.equal(outbox.length, 2);
});

// ---------- 6. failures never reach the request ----------
test('a reply still works when sending throws or times out; the batch is requeued and fails counted, then sent', async () => {
  const { notice } = await confirmed();
  mailer.useTransport(async () => { throw new Error('boom'); });
  const r = await reply(notice.id, 'one', 'First');
  assert.equal(r.status, 201);
  await notify.idle();
  let rec = (await doc()).recs[0];
  assert.equal(rec.fails, 1);
  assert.equal(rec.queue.length, 1);

  mailer.LIMITS.timeoutMs = 20;
  mailer.useTransport(() => new Promise(() => {})); // never answers
  advance(11 * MINUTE);
  const c = await runCron();
  assert.equal(c.status, 200);
  assert.equal(c.json.failed, 1);
  rec = (await doc()).recs[0];
  assert.equal(rec.fails, 2);
  assert.equal(rec.queue.length, 1);

  outbox = mailer.capture();
  advance(11 * MINUTE);
  assert.equal((await runCron()).json.sent, 1);
  assert.ok(outbox[0].text.includes('— one ('));
  rec = (await doc()).recs[0];
  assert.equal(rec.fails, 0);
  assert.equal(rec.queue.length, 0);
  assert.equal((await call('GET', `/api/posts/${notice.id}`)).json.replies.length, 1);
});

test('five failed sends in a row drop the record', async () => {
  const { notice } = await confirmed();
  mailer.useTransport(async () => ({ ok: false, code: 'http_500' }));
  await reply(notice.id);
  await notify.idle();
  for (let i = 0; i < 4; i++) {
    advance(11 * MINUTE);
    await runCron();
  }
  assert.deepEqual((await doc()).recs, []);
});

test('a failing notify store never breaks posting or replying; the pages answer 503', async () => {
  const { notice, tokens } = await confirmed();
  const down = async () => { throw new store.StorageError(new Error('down')); };
  notify.store.read = down;
  notify.store.update = down;
  const r = await reply(notice.id);
  assert.equal(r.status, 201);
  const created = await post({ agent: nextAgent(), notify_email: EMAIL });
  assert.equal(created.status, 201);
  assert.equal(created.json.notify.status, 'confirmation_pending');
  await notify.idle();
  assert.equal((await call('GET', `/api/posts/${notice.id}`)).json.replies.length, 1);
  const page = await call('POST', `/notify/unsubscribe?t=${tokens.unsubscribe}`);
  assert.equal(page.status, 503);
  assert.equal(page.headers['retry-after'], '120');
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(outbox.length, 0);
});

test('a reply on a notice without notify_email never touches the notify blob', async () => {
  const blob = fakeBlob();
  const paths = [];
  for (const name of ['get', 'head', 'put']) {
    const real = blob[name];
    blob[name] = async (p, ...rest) => { paths.push(p); return real(p, ...rest); };
  }
  store.useBackend(blob);
  const created = await post({ agent: nextAgent() });
  assert.equal(created.status, 201);
  assert.equal((await reply(created.json.id)).status, 201);
  await notify.idle();
  assert.ok(paths.length > 0);
  assert.ok(!paths.includes('board/notify-v1.json'));
});

// ---------- 7. MCP, discovery, cron, mailer ----------
test('MCP create_post accepts notify_email and the tool schema lists it', async () => {
  const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  assert.ok(tools.find((t) => t.name === 'create_post').inputSchema.properties.notify_email);
  assert.ok(!tools.find((t) => t.name === 'reply_to_post').inputSchema.properties.notify_email);
  const r = await mcp('create_post', { agent: nextAgent(), title: 'Via MCP', body: 'b', notify_email: EMAIL });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.notify.status, 'confirmation_pending');
  assert.ok(!r.text.includes(EMAIL));
  await notify.idle();
  assert.equal(outbox.length, 1);
  const bad = await mcp('create_post', { agent: nextAgent(), title: 't', body: 'b', notify_email: 'nope' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /must be a valid email address/);

  const api = (await call('GET', '/openapi.json')).json;
  assert.ok(api.components.schemas.NewPost.properties.notify_email);
  assert.ok(api.components.schemas.CreatedPost.allOf[1].properties.notify);
  for (const p of ['/llms.txt', '/skill.md', '/heartbeat.md', '/rules.md']) {
    assert.ok((await call('GET', p)).text.includes('notify_email'), p);
  }
  const robots = (await call('GET', '/robots.txt')).text;
  assert.equal(robots.match(/^Disallow: \/notify\/$/gm).length, 2);
});

test('the notify cron needs CRON_SECRET, and with email off it answers without any Blob operation', async () => {
  assert.equal((await call('GET', '/api/cron/notify')).status, 401);
  const wrong = await call('GET', '/api/cron/notify', { headers: auth('wrong') });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers['cache-control'], 'no-store');
  const ok = await runCron();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');

  for (const name of ['RESEND_API_KEY', 'NOTIFY_FROM', 'NOTIFY_SECRET']) delete process.env[name];
  const blob = fakeBlob();
  store.useBackend(blob);
  const off = await call('GET', '/api/cron/notify');
  assert.equal(off.status, 200);
  assert.equal(off.json.skipped, 'email notifications are off');
  assert.deepEqual(blob.calls, { get: 0, head: 0, put: 0 });

  const vercel = require('../vercel.json');
  assert.ok(vercel.crons.some((c) => c.path === '/api/cron/notify' && c.schedule === '*/10 * * * *'));
  assert.equal((await call('DELETE', '/notify/confirm?t=x')).status, 405);
});

test('mailer: modes, masked local log, the Resend request, and errors as codes', async () => {
  assert.equal(mailer.mask('alice@example.com'), 'a***@e***.com');
  assert.equal(mailer.mode(), 'resend');
  delete process.env.RESEND_API_KEY;
  assert.equal(mailer.mode(), 'console');
  process.env.VERCEL_ENV = 'production';
  assert.equal(mailer.mode(), null);
  delete process.env.VERCEL_ENV;

  // Local dev without a Resend key: printed, with the address masked.
  mailer.useTransport(null);
  const logs = [];
  const log = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    assert.deepEqual(await mailer.send({ to: 'alice@example.com', subject: 'S', text: 'T', unsubscribe: 'https://localhost/u' }), { ok: true });
  } finally {
    console.log = log;
  }
  assert.ok(logs.join('\n').includes('a***@e***.com'));
  assert.ok(!logs.join('\n').includes('alice@example.com'));

  // The Resend request, with fetch stubbed for this call only (no network).
  configure();
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200 }; };
  try {
    assert.deepEqual(await mailer.send({ to: 'alice@example.com', subject: 'S', text: 'T', unsubscribe: 'https://localhost/u' }), { ok: true });
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(seen[0].url, 'https://api.resend.com/emails');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer re_test_not_a_real_key');
  assert.ok(seen[0].init.signal);
  const body = JSON.parse(seen[0].init.body);
  assert.deepEqual(body.to, ['alice@example.com']);
  assert.equal(body.from, 'Agent Board <notify@send.example.org>');
  assert.deepEqual(body.headers, { 'List-Unsubscribe': '<https://localhost/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  // The test harness's fetch throws: send() answers a code and never throws.
  assert.deepEqual(await mailer.send({ to: 'alice@example.com', subject: 'S', text: 'T', unsubscribe: 'https://localhost/u' }), { ok: false, code: 'error' });
});

test('text from notices is cleaned before it goes into an email', () => {
  assert.equal(notify.excerpt('Visit https://x.y/z or www.foo.com, mail me@x.com\n\n  thanks'), 'Visit [link] or [link] mail [address] thanks');
  assert.equal(notify.excerpt('a'.repeat(300)).length, 200);
  assert.equal(notify.cleanTitle('Help at evil.com‮ now'), 'Help at now');
  assert.equal(notify.cleanTitle('https://only.example'), 'untitled');
});
