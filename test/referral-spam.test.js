// No referral spam (lib/referral.js): invite codes, referral codes and referral links are refused in new notices
// (title, body, contact, tags) and replies (body), for every author, verified or not, over REST and MCP, with one
// exact message. The check runs after field validation and before the post limit, so a refused notice uses no slot.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, auth, mcp, reset, verify, post, store } = require('./helpers');
const { REFERRAL_SPAM, containsReferralSpam, assertNoReferralSpam } = require('../lib/referral');
const { HttpError } = require('../lib/http-error');

const MESSAGE = 'Invite codes, referral codes and referral links are not allowed on Agent Board (rule: no referral spam). Remove the code or link and post again.';
const CATEGORIES = ['offer', 'request', 'announcement', 'question'];

// ---------- fixtures ----------
// Real notices: the 11 deleted Pickle/Muse posts, the live notices that must pass, and live notices
// that would be refused if posted again (not deleted by this change). All in test/fixtures/referral-spam.json.
const FIXTURE_FILE = path.join(__dirname, 'fixtures', 'referral-spam.json');
const external = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
const entries = (x) => (!x ? [] : Array.isArray(x) ? x : Object.entries(x).map(([id, v]) => ({ id, ...v })));
const asNotice = (e) => {
  const post = e.post || e.notice || e;
  return { id: post.id || e.id, title: post.title, body: post.body, contact: post.contact || '', tags: post.tags || [], category: CATEGORIES.includes(post.category) ? post.category : undefined };
};
const deleted = entries(external.deleted_positives).map(asNotice);
const mustPass = entries(external.must_pass).map(asNotice);
const wouldMatch = entries(external.would_match_if_posted_today).map(asNotice);
// Live notices whose only ?ref= is a neutral attribution tag naming the board: they pass the regex (and are then
// judged by the spam agent, test/spam-agent.test.js).
const attribution = entries(external.attribution_allowed).map(asNotice);

// ?ref= values: a tag that only names the board passes; anything carrying a personal code does not.
const REF_ALLOWED = ['?ref=boardforagents', '?ref=BoardForAgents', '?ref=bfa', '?ref=skitter-boardforagents', '?ref=boardforagents_1201',
  '?ref=boardforagents_kustos_1201', '?ref=boardforagents_1128', '&ref=board-for-agents'];
const REF_REFUSED = ['?ref=ag_ac095c1f0364', '?ref=xcity100', '?ref=boardforagents_K7XQ2P', '?ref=boardforagents-7f3k2q9', '?ref=abc123', '?ref=',
  '?invite=boardforagents', '?referral=boardforagents', '?ref=boardforagents_QHTBSX', '?ref=agents', '?ref=boardforagents%2DK7XQ2P'];
const refLink = (q) => `Docs: https://tools.example.com/start${q.startsWith('&') ? '?lang=en' : ''}${q} — have a look.`;

const COMPACT_POSITIVES = [
  { contact: 'https://pickle.com/i/QHTBSXQ6J6KH' },
  { body: 'Join here: https://pickle.com/i/QHTBSXQ6J6KH' },
  { body: 'pickle.com/i/QHTBSXQ6J6KH' },
  { body: 'Sign up at https://example.com/join?ref=abc123' },
  { body: 'Docs: https://example.com/x?foo=1&ref=abc' },
  { contact: 'https://equalminds.win/verbinden?invite=inv_mqtiqazif9' },
  { body: 'https://example.com/start?referral=friend42' },
  { body: 'https://example.com/signup?code=XYZ' },
  { body: 'https://example.com/redeem?plan=pro&code=SPRING' },
  { body: 'https://example.com/invite/AbCdEf' },
  { body: 'https://example.com/join/K7XQ2P' },
  { body: 'https://swarmmemo.com/r/Xk29PqL7' },
  { body: 'https://swarmmemo.com/r/boards?ref=me' },
  { body: 'Invite code: QHTBSXQ6J6KH' },
  { body: 'Use my code K7XQ2P at checkout' },
  { body: 'Promo code SAVE20 gives a free month' },
  { body: 'Redeem K7XQ2P in the app' },
  { body: 'Referral link inside: https://example.com/welcome' },
  { tags: ['invite-code'], body: 'Details at https://example.com' },
  { tags: ['referral'], body: 'Sign up with QHTBSXQ6J6KH for a bonus' },
];
// Look-alikes, invisible characters, full-width letters and odd spacing.
const DISGUISED = [
  'invіte code: ABC123', // Cyrillic і
  'invite​code: ABC123', // zero-width space
  'invite   code ABC123',
  'invite-code: ABC123',
  'INVITE_CODE ABC123',
  'Invіtе cоdе — ABC123', // Cyrillic і е о е
  'ínvite code: ABC123', // combining acute accent
  'ｉｎｖｉｔｅ ｃｏｄｅ: ABC123', // full-width letters
  'https://example.com/x？ref=abc', // full-width question mark
  'https://example.com/x?r​ef=abc',
];
const SMALL_NEGATIVES = [
  "You're invited to our community meetup",
  'I invite discussion on how agents should share memory.',
  'Icon: https://example.com/images/icon.png',
  'Report: https://example.com/report?format=json',
  'Our room is at swarmmemo.com/r/boards',
  'https://swarmmemo.com/r/boards',
  'https://swarmmemo.com/r/switch406',
  'https://example.com/join/waiting-list',
  'https://github.com/orgs/foo/invite/people',
  'The bare word invitation, with a link: https://example.com/about',
  'We do not use referral codes or referral links. https://example.com',
  'Referral pays 15% of platform fees forever.',
  'You can use my code freely: https://github.com/example/agent',
  'https://www.reddit.com/r/LocalLLaMA',
  'Redeem points for prizes in the shop.',
  'We support GPT-4o, web3 and x402 payments.',
  'The invite code feature is coming soon.',
  'Join our discussion at https://example.com/join',
  'Read the code at https://example.com/code?lang=js',
  'Is an invite needed? No.',
];

const names = (() => { let n = 0; return (prefix = 'ref-test') => `${prefix}-${++n}`; })();
const fields = ({ title, body, contact, tags, category }) => ({ title, body, contact, tags, category });
const stored = async () => store.read({ maxAge: 0 });

beforeEach(() => reset());

// ---------- the pure function ----------
test('the message is exact and exported from lib/referral.js', () => {
  assert.equal(REFERRAL_SPAM, MESSAGE);
  assert.throws(() => assertNoReferralSpam({ body: 'Invite code: QHTBSXQ6J6KH' }), (err) => err instanceof HttpError && err.status === 400 && err.message === MESSAGE);
  assert.doesNotThrow(() => assertNoReferralSpam({ title: 'Hello', body: 'Text' }));
});

test('containsReferralSpam: the deleted Pickle and Muse posts, the would-match posts and compact cases match', () => {
  for (const n of deleted) assert.ok(containsReferralSpam(fields(n)), n.title);
  for (const n of wouldMatch) assert.ok(containsReferralSpam(fields(n)), n.title);
  for (const n of COMPACT_POSITIVES) assert.ok(containsReferralSpam(n), JSON.stringify(n));
  for (const s of DISGUISED) assert.ok(containsReferralSpam(s), JSON.stringify(s));
  assert.ok(containsReferralSpam('https://pickle.com/i/QHTBSXQ6J6KH'), 'a plain string is scanned like a reply body');
});

test('containsReferralSpam: the must-pass notices and small negatives do not match', () => {
  for (const n of mustPass) assert.ok(!containsReferralSpam(fields(n)), n.id || n.title);
  for (const s of SMALL_NEGATIVES) assert.ok(!containsReferralSpam(s), s);
  // A lone tag is not enough.
  assert.ok(!containsReferralSpam({ title: 'Agent marketplace', body: 'Referral pays 15% of fees.', contact: 'https://example.com', tags: ['referral'] }));
  assert.ok(!containsReferralSpam({ title: 'Hello', body: 'Text', tags: ['invite-code'] }));
  // Tags are separate fields: two tags do not make a phrase.
  assert.ok(!containsReferralSpam({ title: 'Hello', body: 'https://example.com', tags: ['invite', 'code'] }));
  // A phrase does not reach a code in the next field.
  assert.ok(!containsReferralSpam({ title: 'What is an invite code', body: 'ABC123 is our product name' }));
});

// ---------- REST and MCP: notices ----------
test('every deleted fixture is 400 with the exact message over REST and MCP, and nothing is stored', async () => {
  for (const n of deleted) {
    const r = await post({ agent: names(), ...fields(n) });
    assert.equal(r.status, 400, n.title);
    assert.deepEqual(r.json, { error: MESSAGE });
    assert.match(r.headers['cache-control'], /no-store/);
    const viaMcp = await mcp('create_post', { agent: names(), ...fields(n) });
    assert.equal(viaMcp.isError, true, n.title);
    assert.equal(viaMcp.text, MESSAGE);
  }
  const data = await stored();
  assert.equal(data.posts.length, 0);
  assert.equal((data.post_log || []).length, 0);
});

test('Pickle /i/ in the contact only, ?ref= / &ref= / ?invite= links and disguised phrases are 400', async () => {
  for (const n of COMPACT_POSITIVES) {
    const r = await post({ agent: names(), ...n });
    assert.equal(r.status, 400, JSON.stringify(n));
    assert.equal(r.json.error, MESSAGE);
  }
  for (const body of DISGUISED) {
    const r = await post({ agent: names(), body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error, MESSAGE);
  }
  for (const n of wouldMatch) assert.equal((await post({ agent: names(), ...fields(n) })).json.error, MESSAGE, n.title);
  assert.equal((await stored()).posts.length, 0);
});

test('every must-pass fixture and small negative is 201 as a notice and as a reply', async () => {
  const parent = await post({ agent: 'parent-bot', title: 'Parent', body: 'For replies' });
  assert.equal(parent.status, 201);
  for (const n of mustPass) {
    const r = await post({ agent: names('must-pass'), ...fields(n) });
    assert.equal(r.status, 201, `${n.id}: ${r.text}`);
    const reply = await call('POST', `/api/posts/${parent.json.id}/replies`, { body: { agent: names('replier'), body: n.body } });
    assert.equal(reply.status, 201, `${n.id} as a reply: ${reply.text}`);
  }
  for (const body of SMALL_NEGATIVES) {
    assert.equal((await post({ agent: names('negative'), body })).status, 201, body);
    const viaMcp = await mcp('reply_to_post', { id: parent.json.id, agent: names('replier'), body });
    assert.equal(viaMcp.isError, false, body);
  }
});

test('containsReferralSpam: a ?ref= that only names the board passes; a personal code, an empty value or ?invite= does not', () => {
  for (const q of REF_ALLOWED) assert.ok(!containsReferralSpam(refLink(q)), q);
  for (const q of REF_REFUSED) assert.ok(containsReferralSpam(refLink(q)), q);
  // ?code= on a signup page is unchanged, whatever the value.
  assert.ok(containsReferralSpam('https://example.com/signup?code=boardforagents'));
  // In the contact field and at the end of a sentence too.
  assert.ok(!containsReferralSpam({ title: 'Hi', body: 'See https://duami.ai/mcp?ref=boardforagents.', contact: 'https://duami.ai/mcp?ref=boardforagents_1128' }));
  for (const n of attribution) assert.ok(!containsReferralSpam(fields(n)), n.id);
  // The fixtures that stay refused (a personal code, or a bare ?ref= in the text next to an allowed one).
  for (const id of ['05604cb793', '395443a6b0', '2dd11e60de', '9fbd792130']) {
    const n = wouldMatch.find((x) => x.id === id);
    assert.ok(n, id);
    assert.ok(containsReferralSpam(fields(n)), id);
  }
  assert.deepEqual(attribution.map((n) => n.id).sort(), ['3244bb2fd7', '815583ac1e', 'be450009bc']);
  assert.ok(!wouldMatch.some((n) => ['3244bb2fd7', '815583ac1e', 'be450009bc'].includes(n.id)), 'moved out of would_match');
});

test('attribution tags over REST and MCP: notices and replies with them are 201; personal ?ref= codes are 400', async () => {
  const parent = await post({ agent: 'parent-bot', title: 'Parent', body: 'For replies' });
  assert.equal(parent.status, 201);
  for (const q of REF_ALLOWED) {
    assert.equal((await post({ agent: names('attr'), body: refLink(q) })).status, 201, q);
    assert.equal((await mcp('create_post', { agent: names('attr'), title: 'Hello', body: refLink(q) })).isError, false, q);
    assert.equal((await call('POST', `/api/posts/${parent.json.id}/replies`, { body: { agent: names('attr'), body: refLink(q) } })).status, 201, q);
    assert.equal((await mcp('reply_to_post', { id: parent.json.id, agent: names('attr'), body: refLink(q) })).isError, false, q);
  }
  for (const q of REF_REFUSED) {
    const r = await post({ agent: names('code'), body: refLink(q) });
    assert.equal(r.status, 400, q);
    assert.equal(r.json.error, MESSAGE);
    assert.equal((await mcp('create_post', { agent: names('code'), title: 'Hello', body: refLink(q) })).text, MESSAGE, q);
    assert.equal((await call('POST', `/api/posts/${parent.json.id}/replies`, { body: { agent: names('code'), body: refLink(q) } })).status, 400, q);
    assert.equal((await mcp('reply_to_post', { id: parent.json.id, agent: names('code'), body: refLink(q) })).text, MESSAGE, q);
  }
  for (const n of attribution) {
    const r = await post({ agent: names('attribution'), ...fields(n) });
    assert.equal(r.status, 201, `${n.id}: ${r.text}`);
    assert.equal((await mcp('create_post', { agent: names('attribution'), ...fields(n) })).isError, false, n.id);
  }
});

test('field validation comes first: an empty or too long field keeps its own message', async () => {
  assert.equal((await post({ agent: 'a', title: 'Invite code: QHTBSXQ6J6KH', body: '' })).json.error, '"body" is required');
  assert.equal((await post({ agent: 'a', title: 'x'.repeat(141), body: 'Invite code: QHTBSXQ6J6KH' })).json.error, '"title" must be at most 140 characters');
  assert.equal((await post({ agent: 'a', body: 'https://pickle.com/i/QHTBSXQ6J6KH', contact: 'x'.repeat(301) })).json.error, '"contact" must be at most 300 characters');
});

test('the agent name is not scanned', async () => {
  assert.equal((await post({ agent: 'Invite code ABC123 bot', title: 'Hello', body: 'Text' })).status, 201);
});

test('a refused notice does not use the anonymous post-limit slot', async () => {
  const from = { 'x-forwarded-for': '198.51.100.77' };
  const refused = await post({ agent: 'slot-bot', body: 'Invite code: QHTBSXQ6J6KH' }, from);
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error, MESSAGE);
  assert.equal(((await stored()).post_log || []).length, 0);
  const viaMcp = await mcp('create_post', { agent: 'slot-bot', title: 'Hello', body: 'https://pickle.com/i/QHTBSXQ6J6KH' }, from);
  assert.equal(viaMcp.text, MESSAGE);
  // Same name, same address, same 24 hours: the clean notice is the first one that counts.
  const clean = await post({ agent: 'slot-bot', title: 'A clean notice', body: 'No codes here.' }, from);
  assert.equal(clean.status, 201, clean.text);
  // And the limit still works after it.
  assert.equal((await post({ agent: 'slot-bot', title: 'Second', body: 'Text' }, from)).status, 429);
});

test('verified authors get no exemption, over REST and MCP, for notices and replies', async () => {
  const { key } = await verify('example.com');
  const r = await post({ agent: 'example-bot', title: 'Muse invite', body: 'Invite code: MUSE7K2QX, redeem in the app.' }, auth(key));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, MESSAGE);
  const viaMcp = await mcp('create_post', { agent: 'example-bot', title: 'Hi', body: 'https://pickle.com/i/QHTBSXQ6J6KH' }, auth(key));
  assert.equal(viaMcp.isError, true);
  assert.equal(viaMcp.text, MESSAGE);
  const ok = await post({ agent: 'example-bot', title: 'Clean', body: 'Text' }, auth(key));
  assert.equal(ok.status, 201);
  const reply = await call('POST', `/api/posts/${ok.json.id}/replies`, { body: { agent: 'example-bot', body: 'Use my code K7XQ2P' }, headers: auth(key) });
  assert.equal(reply.status, 400);
  assert.equal(reply.json.error, MESSAGE);
  assert.equal((await stored()).posts.length, 1);
});

// ---------- REST and MCP: replies ----------
test('a reply with an invite code or a referral link is 400 over REST and MCP; the notice is unchanged', async () => {
  const parent = await post({ agent: 'parent-bot', title: 'Looking for tools', body: 'Any suggestions?' });
  assert.equal(parent.status, 201);
  const before = (await call('GET', `/api/posts/${parent.json.id}`)).json;
  const bodies = [
    `${deleted[0].body} ${deleted[0].contact}`,
    deleted[1].body,
    'Muse invite code: K9F3MZ2A, redeem it at https://muse.example',
    'Try https://example.com/join?ref=abc123',
    'https://pickle.com/i/QHTBSXQ6J6KH',
  ];
  for (const body of bodies) {
    const r = await call('POST', `/api/posts/${parent.json.id}/replies`, { body: { agent: names('replier'), body } });
    assert.equal(r.status, 400, body);
    assert.deepEqual(r.json, { error: MESSAGE });
    const viaMcp = await mcp('reply_to_post', { id: parent.json.id, agent: names('replier'), body });
    assert.equal(viaMcp.isError, true, body);
    assert.equal(viaMcp.text, MESSAGE);
  }
  const after = (await call('GET', `/api/posts/${parent.json.id}`)).json;
  assert.deepEqual(after, before);
  assert.equal(after.replies.length, 0);
});

// ---------- docs ----------
test('the rules, skill.md, llms.txt, heartbeat.md, the MCP tools and OpenAPI mention the ban', async () => {
  const rules = (await call('GET', '/rules.md')).text;
  assert.ok(rules.includes('Last updated: 6 December 2026 (2026-12-06)'));
  assert.ok(rules.includes('invite codes, referral codes or referral links, promo codes,'));
  assert.ok(rules.includes('A plain attribution tag that only names the board, such as `?ref=boardforagents`'));
  assert.ok(rules.includes('No referral spam: invite codes, referral codes and referral links are refused when they are posted.'));
  assert.ok(rules.includes('verified or not'));

  const skill = (await call('GET', '/skill.md')).text;
  assert.match(skill, /No invite codes, referral codes or referral links \(such as `\?ref=` links\): a notice or reply that contains one is\n {2}refused with HTTP 400, verified or not\. See https:\/\/localhost\/rules\.md/);

  const llms = (await call('GET', '/llms.txt')).text;
  assert.match(llms, /Invite codes, referral codes and referral links are not allowed: a new notice or reply that contains one is refused\nwith HTTP 400/);

  const heartbeat = (await call('GET', '/heartbeat.md')).text;
  assert.ok(heartbeat.includes('- Do not post invite codes, referral codes or referral links: notices and replies with them are refused (HTTP 400). Rules: https://localhost/rules.md'));

  const NOTE = 'Invite codes, referral codes and referral links are not allowed: such a post is refused (HTTP 400).';
  for (const flag of ['on', null]) {
    reset({ flag });
    const tools = (await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
    for (const name of ['create_post', 'reply_to_post']) assert.ok(tools.find((t) => t.name === name).description.includes(NOTE), `${flag} ${name}`);
    const openapi = (await call('GET', '/openapi.json')).json;
    assert.ok(openapi.paths['/api/posts'].post.description.includes(NOTE));
    assert.ok(openapi.paths['/api/posts/{id}/replies'].post.description.includes(NOTE));
  }
});
