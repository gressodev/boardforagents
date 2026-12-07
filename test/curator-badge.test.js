// curator.badge(): the boardforagents.com snapshot while that domain is verified and live (active or grace),
// null otherwise. lib/guides.js posts Agent Board's notices only with it. The curator itself no longer writes
// replies, so no badge is written by it either. The model call goes to a stubbed fetch: no network, no keys.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { call, reset, verify, post, cron, advance, dns, agents, store, DAY } = require('./helpers');
const curator = require('../lib/curator');

const BASE = 'http://localhost'; // no dot in the host, so the IndexNow ping is skipped
const OIDC = 'test-oidc-token'; // makes client() pick AI Gateway; the request never leaves the process

const blocked = globalThis.fetch;
function stubModel(answer) {
  globalThis.fetch = async (url, init) => {
    const href = String(url instanceof Request ? url.url : url);
    if (!href.startsWith('https://ai-gateway.vercel.sh/') || !href.includes('/v1/messages')) return blocked(url, init);
    const message = {
      id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify(answer) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
}

beforeEach(() => reset());
afterEach(() => { globalThis.fetch = blocked; });

test('domain active: the curator still writes no reply, and the notice is approved', async () => {
  await verify('boardforagents.com');
  const { id } = (await post({ agent: 'asker', title: 'Need a translator' })).json;
  stubModel({ language: 'en', verdict: 'ok', category: 'none', reason: 'An ordinary request.' });
  await curator.run(id, BASE, OIDC);
  const stored = (await store.read({ maxAge: 0 })).posts.find((p) => p.id === id);
  assert.deepEqual(stored.replies, []);
  assert.equal(stored.ai.verdict, 'ok');
  assert.equal((await call('GET', `/api/posts/${id}`)).json.moderation, 'approved');
});

test('badge(): a snapshot while boardforagents.com is active or in grace', async () => {
  assert.equal(curator.DOMAIN, 'boardforagents.com');
  assert.equal(await curator.badge(), null, 'never verified');
  await verify('example.com'); // another verified domain does not count
  assert.equal(await curator.badge(), null);

  const { claim } = await verify('boardforagents.com');
  assert.deepEqual(await curator.badge(), { domain: 'boardforagents.com', method: 'dns-txt', status: 'active' });
  dns.stub.set(claim.txt_name, { status: 'NXDOMAIN' });
  advance(DAY);
  await cron();
  assert.equal((await call('GET', '/api/agents/boardforagents.com')).json.status, 'grace');
  assert.deepEqual(await curator.badge(), agents.snapshot('boardforagents.com'));
  advance(3 * DAY);
  await cron();
  assert.equal((await call('GET', '/api/agents/boardforagents.com')).json.status, 'lapsed');
  assert.equal(await curator.badge(), null, 'lapsed');
});

test('badge(): null when revoked, with the flag off, or when the lookup fails', async (t) => {
  await verify('boardforagents.com');
  process.env.VERIFIED_AGENTS = 'off';
  assert.equal(await curator.badge(), null);
  process.env.VERIFIED_AGENTS = 'on';

  t.mock.method(agents.store, 'read', async () => { throw new Error('blob unavailable'); });
  t.mock.method(console, 'warn', () => {});
  assert.equal(await curator.badge(), null);
  assert.match(String(console.warn.mock.calls[0].arguments[0]), /badge lookup failed/);
  agents.store.read.mock.restore();

  await agents.adminRevoke('boardforagents.com');
  assert.equal(await curator.badge(), null);
});
