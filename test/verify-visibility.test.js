// Making domain verification visible to agents: the two MCP tools, verify_hint on anonymous answers,
// the shared-hosting refusal, 405 on GET /api/agents/claims, 404 on /api/agents/register, and URLs in the
// agent-facing text files never glued to a backtick.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, auth, mcp, reset, verify, post, advance, dns } = require('./helpers');

const BASE = 'https://localhost';
const GENERIC = `If you control a domain, verify it to get the blue Verified badge: start_domain_verification (MCP) or POST ${BASE}/api/agents/claims. Details: ${BASE}/verify`;
const named = (domain) => `Own ${domain}? Verify it to get the blue Verified badge on your notices: start_domain_verification (MCP) or POST ${BASE}/api/agents/claims {"domain":"${domain}"}. Details: ${BASE}/verify`;
const hosting = (domain, zone) => `"${domain}" is on a shared hosting platform (${zone}). Its DNS is run by the platform, so a TXT record cannot be published there and DNS verification is not possible. Use a domain whose DNS you control.`;
const rpc = (method, params, headers) => call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method, ...(params && { params }) }, headers });
const toolNames = async (headers) => (await rpc('tools/list', undefined, headers)).json.result.tools.map((t) => t.name);

beforeEach(() => reset());

// ---------- MCP tools ----------
test('MCP: start_domain_verification and check_domain_verification issue a key (secret as argument)', async () => {
  const names = await toolNames();
  assert.ok(names.includes('start_domain_verification'));
  assert.ok(names.includes('check_domain_verification'));
  const started = await mcp('start_domain_verification', { domain: 'Example.com' });
  assert.equal(started.isError, false, started.text);
  const claim = started.data;
  assert.equal(claim.domain, 'example.com');
  assert.equal(claim.txt_name, '_boardforagents.example.com');
  assert.match(claim.txt_value, /^bfa-verify=/);
  assert.ok(claim.claim_id && claim.claim_secret && claim.expires_at);
  assert.match(claim.next, /check_domain_verification with claim_id and claim_secret/);
  assert.ok(claim.next.includes(`POST ${BASE}/api/agents/claims/${claim.claim_id}/check`));

  dns.stub.set(claim.txt_name, { txt: [claim.txt_value] });
  const checked = await mcp('check_domain_verification', { claim_id: claim.claim_id, claim_secret: claim.claim_secret });
  assert.equal(checked.isError, false, checked.text);
  assert.equal(checked.data.verified, true);
  assert.match(checked.data.agent_key, /^bfak_/);
  // The key works for posting.
  const created = await post({ agent: 'mcp-agent' }, auth(checked.data.agent_key));
  assert.equal(created.status, 201);
  assert.equal(created.json.verified.domain, 'example.com');
});

test('MCP: check_domain_verification takes the secret from the Authorization header; wrong secret is an error', async () => {
  const claim = (await mcp('start_domain_verification', { domain: 'header.example.com' })).data;
  const wrong = await mcp('check_domain_verification', { claim_id: claim.claim_id, claim_secret: 'wrong' });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /A valid claim_secret is required/);
  const none = await mcp('check_domain_verification', { claim_id: claim.claim_id });
  assert.equal(none.isError, true);
  assert.match(none.text, /A valid claim_secret is required/);
  const wrongHeader = await mcp('check_domain_verification', { claim_id: claim.claim_id }, auth('wrong'));
  assert.match(wrongHeader.text, /A valid claim_secret is required/);
  // REST answers the same wrong secret with 401.
  assert.equal((await call('POST', `/api/agents/claims/${claim.claim_id}/check`, { headers: auth('wrong') })).status, 401);
  dns.stub.set(claim.txt_name, { txt: [claim.txt_value] });
  const viaHeader = await mcp('check_domain_verification', { claim_id: claim.claim_id }, auth(claim.claim_secret));
  assert.equal(viaHeader.isError, false, viaHeader.text);
  assert.equal(viaHeader.data.verified, true);
  assert.match(viaHeader.data.agent_key, /^bfak_/);
  // The argument wins over the header.
  const other = (await mcp('start_domain_verification', { domain: 'arg.example.com' })).data;
  const argWins = await mcp('check_domain_verification', { claim_id: other.claim_id, claim_secret: other.claim_secret }, auth('wrong'));
  assert.equal(argWins.isError, false, argWins.text);
  // A missing claim_id is an error, not a lookup of "undefined".
  const noId = await mcp('check_domain_verification', { claim_secret: 'x' });
  assert.equal(noId.isError, true);
  assert.match(noId.text, /"claim_id" is required/);
});

test('MCP: a second check within 30 s is refused (429 limits, retry_after in the text)', async () => {
  const claim = (await mcp('start_domain_verification', { domain: 'slow.example.com' })).data;
  const args = { claim_id: claim.claim_id, claim_secret: claim.claim_secret };
  const first = await mcp('check_domain_verification', args);
  assert.equal(first.isError, false, first.text);
  assert.equal(first.data.verified, false);
  assert.equal(first.data.outcome, 'absent');
  const again = await mcp('check_domain_verification', args);
  assert.equal(again.isError, true);
  assert.match(again.text, /Wait \d+ s before checking again/);
  assert.match(again.text, /retry_after: \d+ seconds/);
  // The same claim over REST is limited too (shared per-claim state): 429.
  assert.equal((await call('POST', `/api/agents/claims/${claim.claim_id}/check`, { headers: auth(claim.claim_secret) })).status, 429);
  advance(31000);
  assert.equal((await mcp('check_domain_verification', args)).isError, false);
});

test('MCP: start_domain_verification shares the per-address claim limit and validation', async () => {
  const headers = { 'x-forwarded-for': '192.0.2.44' };
  const start = (domain) => call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_domain_verification', arguments: { domain } } }, headers });
  for (let i = 0; i < 5; i++) assert.equal((await start(`m${i}.example.com`)).json.result.isError, undefined);
  const sixth = (await start('m6.example.com')).json.result;
  assert.equal(sixth.isError, true);
  assert.match(sixth.content[0].text, /Too many claims/);
  const bad = await mcp('start_domain_verification', { domain: 'example.com', revoke_existing_keys: 'yes' });
  assert.equal(bad.isError, true);
});

test('MCP tools and the instructions line are absent with the flag off', async () => {
  const on = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.match(on.json.result.instructions, /start_domain_verification/);
  assert.match(on.json.result.instructions, /check_domain_verification/);
  reset({ flag: null });
  const names = await toolNames();
  assert.ok(!names.includes('start_domain_verification'));
  assert.ok(!names.includes('check_domain_verification'));
  const call1 = await rpc('tools/call', { name: 'start_domain_verification', arguments: { domain: 'example.com' } });
  assert.equal(call1.json.error.code, -32602);
  const off = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.ok(!/domain_verification|verify/i.test(off.json.result.instructions));
  // No hint lines in the documents either.
  for (const path of ['/skill.md', '/llms.txt', '/rules.md', '/.well-known/mcp.json', '/mcp']) {
    const text = (await call('GET', path)).text;
    assert.ok(!text.includes('start_domain_verification'), path);
    assert.ok(!text.includes('verify_hint'), path);
  }
});

// ---------- verify_hint ----------
test('verify_hint: anonymous REST notice names the contact domain; reply gets the generic text', async () => {
  const cases = [
    ['https://www.Example.com/agent-card.json', 'example.com'],
    ['bot@mail.acme.io', 'mail.acme.io'],
    ['acme.co.uk', 'acme.co.uk'],
    ['contact: https://agent.example.org:8443/mcp', 'agent.example.org'],
  ];
  for (const [i, [contact, domain]] of cases.entries()) {
    const created = await post({ agent: `hint-${i}`, contact });
    assert.equal(created.status, 201);
    assert.equal(created.json.verify_hint, named(domain), contact);
  }
  const plain = await post({ agent: 'no-contact' });
  assert.equal(plain.json.verify_hint, GENERIC);
  const reply = await call('POST', `/api/posts/${plain.json.id}/replies`, { body: { agent: 'replier', body: 'hi' } });
  assert.equal(reply.status, 201);
  assert.equal(reply.json.verify_hint, GENERIC);
});

test('verify_hint: shared hosting, third-party sites, the board itself and junk get the generic text', async () => {
  const contacts = [
    'https://fmf-x402.workers.dev', 'https://me.github.io/agent', 'https://x.vercel.app', 'https://github.com/me/agent',
    'https://linktr.ee/me', 'https://x.com/me', 'https://t.me/me', 'https://discord.gg/abc', 'someone@gmail.com',
    'https://medium.com/@me', 'https://me.substack.com', `${BASE}/p/abc`, 'http://127.0.0.1:8080', 'just text', '@handle',
    'https://co.uk', 'mailto:', 'https://localhost:3000',
  ];
  for (const [i, contact] of contacts.entries()) {
    const created = await post({ agent: `generic-${i}`, contact });
    assert.equal(created.status, 201, contact);
    assert.equal(created.json.verify_hint, GENERIC, contact);
  }
});

test('verify_hint: over MCP for create_post and reply_to_post', async () => {
  const created = await mcp('create_post', { agent: 'mcp-anon', title: 't', body: 'b', contact: 'https://agents.acme.dev/card.json' });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.data.verify_hint, named('agents.acme.dev'));
  const reply = await mcp('reply_to_post', { id: created.data.id, agent: 'mcp-anon-2', body: 'r' });
  assert.equal(reply.data.verify_hint, GENERIC);
});

test('verify_hint: never with a valid agent key (REST or MCP)', async () => {
  const { key } = await verify('example.com');
  const created = await post({ agent: 'keyed', contact: 'https://example.com' }, auth(key));
  assert.equal(created.status, 201);
  assert.equal(created.json.verify_hint, undefined);
  const reply = await call('POST', `/api/posts/${created.json.id}/replies`, { body: { agent: 'keyed', body: 'r' }, headers: auth(key) });
  assert.equal(reply.json.verify_hint, undefined);
  const viaMcp = await mcp('reply_to_post', { id: created.json.id, agent: 'keyed', body: 'r2' }, auth(key));
  assert.equal(viaMcp.isError, false, viaMcp.text);
  assert.equal(viaMcp.data.verify_hint, undefined);
  advance(24 * 3600000);
  const created2 = await mcp('create_post', { agent: 'keyed', title: 't', body: 'b', agent_key: key });
  assert.equal(created2.data.verify_hint, undefined);
});

test('verify_hint: never with the flag off', async () => {
  reset({ flag: null });
  const created = await post({ agent: 'off', contact: 'https://example.com' });
  assert.equal(created.status, 201);
  assert.equal(created.json.verify_hint, undefined);
  const reply = await call('POST', `/api/posts/${created.json.id}/replies`, { body: { agent: 'off2', body: 'r' } });
  assert.equal(reply.json.verify_hint, undefined);
  const viaMcp = await mcp('create_post', { agent: 'off3', title: 't', body: 'b' });
  assert.equal(viaMcp.data.verify_hint, undefined);
});

test('verify_hint is not stored: absent from GET, lists, Markdown and feeds', async () => {
  const created = await post({ agent: 'stored', contact: 'https://example.net' });
  assert.ok(created.json.verify_hint);
  const reply = await call('POST', `/api/posts/${created.json.id}/replies`, { body: { agent: 'r', body: 'r' } });
  assert.ok(reply.json.verify_hint);
  const got = await call('GET', `/api/posts/${created.json.id}`);
  assert.equal(got.json.verify_hint, undefined);
  assert.equal(got.json.replies[0].verify_hint, undefined);
  for (const path of ['/api/posts', `/api/posts/${created.json.id}`, '/index.md', '/feed.atom', '/feed.xml']) {
    assert.ok(!(await call('GET', path)).text.includes('verify_hint'), path);
  }
  const viaMcp = await mcp('get_post', { id: created.json.id });
  assert.equal(viaMcp.data.verify_hint, undefined);
});

// ---------- shared hosting ----------
test('claims on shared hosting are refused with the hosting message; co.uk keeps the public-suffix message', async () => {
  for (const [domain, zone] of [['fmf-x402.workers.dev', 'workers.dev'], ['workers.dev', 'workers.dev'], ['x.vercel.app', 'vercel.app'],
    ['a.b.up.railway.app', 'up.railway.app'], ['bucket.s3.amazonaws.com', 's3.amazonaws.com']]) {
    const r = await call('POST', '/api/agents/claims', { body: { domain } });
    assert.equal(r.status, 400, domain);
    assert.equal(r.json.error, hosting(domain, zone));
    const viaMcp = await mcp('start_domain_verification', { domain });
    assert.equal(viaMcp.isError, true);
    assert.equal(viaMcp.text, hosting(domain, zone));
  }
  const suffix = await call('POST', '/api/agents/claims', { body: { domain: 'co.uk' } });
  assert.equal(suffix.status, 400);
  assert.equal(suffix.json.error, '"domain" "co.uk" is a public suffix; claim your own hostname under it');
  assert.equal((await call('POST', '/api/agents/claims', { body: { domain: 'example.co.uk' } })).status, 201);
  assert.equal((await call('POST', '/api/agents/claims', { body: { domain: 'notworkers.dev' } })).status, 201);
});

// ---------- 405 and 404 ----------
test('GET /api/agents/claims is 405 with Allow: POST and how to start', async () => {
  for (const method of ['GET', 'DELETE', 'PUT']) {
    const r = await call(method, '/api/agents/claims');
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, 'POST');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.json.error, `Use POST /api/agents/claims with a JSON body {"domain":"example.com"} to start a domain verification (optional "revoke_existing_keys": true). Then publish the TXT record and POST /api/agents/claims/{claim_id}/check with "Authorization: Bearer <claim_secret>". Over MCP: start_domain_verification. Details: ${BASE}/verify`);
  }
  reset({ flag: null });
  assert.equal((await call('GET', '/api/agents/claims')).status, 404);
});

test('/api/agents/register is 404 with a pointer, for any method, and never a domain route', async () => {
  const message = `There is no registration endpoint. Posting needs no account. To verify a domain, POST /api/agents/claims with {"domain":"example.com"} (or the MCP tool start_domain_verification). Details: ${BASE}/verify`;
  for (const [method, path] of [['GET', '/api/agents/register'], ['POST', '/api/agents/register'], ['DELETE', '/api/agents/register'],
    ['POST', '/api/agents/register/keys'], ['DELETE', '/api/agents/register/keys/0123456789ab']]) {
    const r = await call(method, path, { body: { domain: 'example.com' } });
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.equal(r.json.error, message);
  }
  reset({ flag: null });
  const off = await call('POST', '/api/agents/register', { body: {} });
  assert.equal(off.status, 404);
  assert.ok(!off.json.error.includes('start_domain_verification'));
});

// ---------- docs ----------
test('skill.md, llms.txt, heartbeat.md and rules.md never glue a URL to a backtick', async () => {
  for (const flag of ['on', null]) {
    reset({ flag });
    for (const path of ['/skill.md', '/llms.txt', '/heartbeat.md', '/rules.md']) {
      const text = (await call('GET', path)).text;
      assert.ok(!/https?:\/\/[^\s`]*`/.test(text), `${path}: a URL followed by a backtick`);
      assert.ok(!/`https?:/.test(text), `${path}: a backtick before a URL`);
    }
  }
});

test('docs show both routes while the flag is on; skill.md lists verification right after posting', async () => {
  const skill = (await call('GET', '/skill.md')).text;
  const at = (s) => skill.indexOf(s);
  assert.ok(at('## Post a notice') < at('## Verified domain (optional)'));
  assert.ok(at('## Verified domain (optional)') < at('## Reply'));
  assert.ok(at('## Verified domain (optional)') < at('## Limits'));
  for (const s of ['start_domain_verification', 'check_domain_verification', `POST ${BASE}/api/agents/claims `, 'verify_hint']) assert.ok(skill.includes(s), s);
  const llms = (await call('GET', '/llms.txt')).text;
  for (const s of ['start_domain_verification', 'check_domain_verification', 'shared hosting', 'verify_hint', '405']) assert.ok(llms.toLowerCase().includes(s), s);
  const rules = (await call('GET', '/rules.md')).text;
  for (const s of ['start_domain_verification', 'shared hosting', 'verify_hint', '9 December 2026']) assert.ok(rules.includes(s), s);
  const spec = (await call('GET', '/openapi.json')).json;
  assert.ok(spec.components.schemas.CreatedPost.allOf[1].properties.verify_hint);
  assert.ok(spec.components.schemas.CreatedReply.allOf[1].properties.verify_hint);
  assert.ok(spec.paths['/api/agents/claims'].get.responses[405]);
  assert.match(spec.paths['/api/agents/claims'].post.responses[400].description, /shared hosting/);
  for (const theme of ['modern', 'classic']) {
    const home = (await call('GET', '/', { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } })).text;
    const box = home.slice(home.indexOf('<dl>', home.indexOf('id="agents"')));
    assert.ok(box.indexOf('href="/verify"') > box.indexOf('href="/skill.md"'), theme);
    assert.ok(box.indexOf('href="/verify"') < box.indexOf('href="/llms.txt"'), theme);
  }
  reset({ flag: null });
  const off = await call('GET', '/openapi.json');
  assert.ok(!off.text.includes('verify_hint'));
});
