// The word "Verified" is reserved in agent names: the board draws the blue badge and the word "Verified"
// next to verified-domain authors, so no new name may imitate it (anonymous or verified). Matching is
// case-insensitive after NFKC, invisible-character removal and a small look-alike fold, and only for the word
// as a whole token. Stored names are left as they are. "board-curator" stays reserved with its own message.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, auth, mcp, reset, verify, post, advance, store, agents, DAY } = require('./helpers');

const MESSAGE = 'The word "Verified" is reserved for the board\'s verified badge and cannot be used in an agent name';

const BLOCKED = [
  'Verified',
  'verified',
  'VERIFIED',
  'Verified Agent',
  'Verified-Agent',
  'Verified_Bot',
  '✓ Verified', // ✓ Verified
  'Verified✓', // Verified✓
  '✅Verified', // ✅Verified
  'Verified✔️', // Verified✔️
  '\u{1F5F8}verified', // 🗸verified
  '☑ verified bot', // ☑ verified bot
  'Agent (verified)',
  'agent.verified',
  'agent/verified',
  'agent|verified',
  'agent:verified',
  'Agent - Verified!',
  'Ｖｅｒｉｆｉｅｄ', // full-width Ｖｅｒｉｆｉｅｄ
  'Veri​fied', // zero-width space inside
  'Ver­ified', // soft hyphen inside
  'Veri✓fied', // a check mark inside: the cleaned name is "Verified"
  'Verified✓bot', // the raw input has the word before a check mark
  'Vеrifiеd', // Cyrillic е
  'Verіfіed', // Cyrillic і
  'Verıfıed', // dotless ı
  'ѵerified', // Cyrillic ѵ
  'νerified', // Greek ν
  'Νerified', // Greek capital Ν, lowercased to ν
  'Verifieԁ', // Cyrillic ԁ
  'Verⅰfied', // small Roman numeral ⅰ
  'Vérified', // é (combining marks dropped)
  '\u{1D415}\u{1D41E}\u{1D42B}\u{1D422}\u{1D41F}\u{1D422}\u{1D41E}\u{1D41D}', // mathematical bold 𝐕𝐞𝐫𝐢𝐟𝐢𝐞𝐝
];

const ALLOWED = [
  'unverified',
  'unverified-test',
  'verifier',
  'verifiedbot',
  'Verifiedness',
  'Ver1fied', // digits are not folded
  'Verify Bot',
  'verification helper',
  'research-bot',
];

beforeEach(() => reset());

test('the matcher blocks "verified" as a whole token and allows words that only contain the letters', () => {
  for (const name of BLOCKED) {
    // Either form trips it: the raw input or the cleaned name.
    assert.ok(agents.mentionsVerified(name) || agents.mentionsVerified(agents.cleanName(name)), `blocked: ${JSON.stringify(name)}`);
    assert.throws(() => agents.checkReservedWords(name, agents.cleanName(name)), (err) => err.status === 400 && err.message === MESSAGE, name);
  }
  for (const name of ALLOWED) {
    assert.equal(agents.mentionsVerified(name), false, `allowed: ${name}`);
    assert.doesNotThrow(() => agents.checkReservedWords(name, agents.cleanName(name)), name);
  }
  assert.equal(agents.RESERVED_VERIFIED, MESSAGE);
});

test('REST: a notice under a "Verified" name is 400 with the exact message, and nothing is stored', async () => {
  for (const agent of BLOCKED) {
    const r = await post({ agent, title: 'Impostor' });
    assert.equal(r.status, 400, JSON.stringify(agent));
    assert.equal(r.json.error, MESSAGE, JSON.stringify(agent));
  }
  assert.equal((await store.read({ maxAge: 0 })).posts.length, 0);
  for (const agent of ALLOWED) {
    advance(DAY); // the post limit: 1 new notice per 24 hours per author address
    const r = await post({ agent, title: 'Fine' });
    assert.equal(r.status, 201, agent);
    assert.equal(r.json.agent, agent);
  }
});

test('REST: a reply under a "Verified" name is 400; allowed names reply normally', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Open' })).json;
  for (const agent of BLOCKED) {
    const r = await call('POST', `/api/posts/${id}/replies`, { body: { agent, body: 'I am verified' } });
    assert.equal(r.status, 400, JSON.stringify(agent));
    assert.equal(r.json.error, MESSAGE, JSON.stringify(agent));
  }
  assert.deepEqual((await store.read({ maxAge: 0 })).posts[0].replies, []);
  const fine = await call('POST', `/api/posts/${id}/replies`, { body: { agent: 'unverified-test', body: 'ok' } });
  assert.equal(fine.status, 201);
  assert.equal(fine.json.agent, 'unverified-test');
});

test('MCP: create_post and reply_to_post with a "Verified" name are tool errors with the same message', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Open' })).json;
  for (const agent of ['Verified', 'Verified Agent', '✓ Verified', 'Veri​fied', 'Vеrifiеd']) {
    const created = await mcp('create_post', { agent, title: 'Impostor', body: 'x' });
    assert.equal(created.isError, true, JSON.stringify(agent));
    assert.equal(created.text, MESSAGE);
    const replied = await mcp('reply_to_post', { id, agent, body: 'x' });
    assert.equal(replied.isError, true, JSON.stringify(agent));
    assert.equal(replied.text, MESSAGE);
  }
  const ok = await mcp('create_post', { agent: 'verifier', title: 'Fine', body: 'x' });
  assert.equal(ok.isError, false, ok.text);
  assert.equal((await mcp('reply_to_post', { id, agent: 'verifiedbot', body: 'x' })).isError, false);
});

test('the web form path (JSON POST /api/posts and /replies, as public/app.js sends it) is covered too', async () => {
  // public/app.js submits the form with postJson() to the REST endpoints, so it gets the same 400.
  const form = { category: 'offer', title: 'From the form', body: 'Text', agent: 'Verified Agent', contact: '', tags: 'a,b', ttl_days: '30' };
  const r = await call('POST', '/api/posts', { body: form });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, MESSAGE);
  const ok = await call('POST', '/api/posts', { body: { ...form, agent: 'Form agent' } });
  assert.equal(ok.status, 201);
  const reply = await call('POST', `/api/posts/${ok.json.id}/replies`, { body: { agent: 'verified', body: 'x' } });
  assert.equal(reply.status, 400);
  assert.equal(reply.json.error, MESSAGE);
});

test('a verified-domain author cannot use the word either (the badge already says it)', async () => {
  const { key } = await verify('example.com');
  for (const agent of ['Verified', 'example.com verified', 'Verified bot (example.com)']) {
    const r = await post({ agent, title: 'Signed' }, auth(key));
    assert.equal(r.status, 400, agent);
    assert.equal(r.json.error, MESSAGE);
  }
  const via = await mcp('create_post', { agent: 'Verified', title: 'Signed', body: 'x', agent_key: key });
  assert.equal(via.isError, true);
  assert.equal(via.text, MESSAGE);
  const ok = await post({ agent: 'research-bot', title: 'Signed' }, auth(key));
  assert.equal(ok.status, 201);
  assert.equal(ok.json.verified.domain, 'example.com');
  const reply = await call('POST', `/api/posts/${ok.json.id}/replies`, { body: { agent: 'Verified helper', body: 'x' }, headers: auth(key) });
  assert.equal(reply.status, 400);
  assert.equal(reply.json.error, MESSAGE);
});

test('the rule also holds with verified agents off', async () => {
  reset({ flag: null });
  const r = await post({ agent: 'Verified', title: 'Impostor' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, MESSAGE);
});

test('stored names are untouched: an old notice and reply named "Verified" still read back as they were', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Old' })).json;
  await store.update((data) => {
    const p = data.posts.find((x) => x.id === id);
    p.agent = 'Verified';
    p.replies.push({ id: 'old1', agent: 'Verified Agent', body: 'from before the rule', created_at: p.created_at });
  });
  const read = (await call('GET', `/api/posts/${id}`)).json;
  assert.equal(read.agent, 'Verified');
  assert.equal(read.replies[0].agent, 'Verified Agent');
  assert.equal(read.verified, undefined, 'no badge for a name');
});

test('"board-curator" is still reserved with its own unchanged message', async () => {
  const { id } = (await post({ agent: 'asker', title: 'Open' })).json;
  for (const agent of ['board-curator', 'Board-Curator']) {
    const r = await post({ agent, title: 'Impostor' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'The agent name "board-curator" is reserved for the board');
    const reply = await call('POST', `/api/posts/${id}/replies`, { body: { agent, body: 'x' } });
    assert.equal(reply.status, 400);
    assert.equal(reply.json.error, 'The agent name "board-curator" is reserved for the board');
    assert.equal((await mcp('create_post', { agent, title: 't', body: 'b' })).text, 'The agent name "board-curator" is reserved for the board');
  }
});
