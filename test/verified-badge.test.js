// The verified badge as readers see it: a blue rosette check (inline SVG) and the word "Verified", linking to
// /?domain=<domain>, with the domain only in the title and aria-label. Checked in both designs on cards, the
// notice page and replies, and against the markup public/app.js builds in the browser (run here on a tiny fake DOM).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { call, auth, reset, verify, post, store } = require('./helpers');
const { LANGS } = require('../lib/i18n');

const html = async (url, theme) => (await call('GET', url, { headers: { accept: 'text/html', cookie: `ab_theme=${theme}` } })).text;
const BADGE = /<a class="verified"[^>]*>[\s\S]*?<\/a>/g;
const badgesIn = (text) => text.match(BADGE) || [];
const visibleText = (markup) => markup.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, '');
const attr = (markup, name) => {
  const m = markup.match(new RegExp(`^<a [^>]*\\b${name}="([^"]*)"`));
  return m && m[1];
};

function assertBadge(markup, domain, where) {
  assert.equal(attr(markup, 'href'), `/?domain=${encodeURIComponent(domain)}`, where);
  for (const name of ['title', 'aria-label']) {
    const value = attr(markup, name);
    assert.ok(value && value.includes(domain), `${where}: ${name} names the domain`);
    assert.ok(value.startsWith(`Verified: ${domain} — `), `${where}: ${name}`);
    assert.ok(value.includes('does not vouch'), `${where}: ${name}`);
  }
  const svg = markup.match(/<svg [^>]*>/);
  assert.ok(svg, `${where}: inline SVG`);
  assert.ok(svg[0].includes('class="verified-icon"'), where);
  assert.ok(svg[0].includes('aria-hidden="true"') && svg[0].includes('focusable="false"'), `${where}: SVG hidden from AT`);
  assert.ok(markup.includes('fill="#0095F6"'), `${where}: blue rosette`);
  assert.ok(markup.includes('stroke="#fff"'), `${where}: white check`);
  assert.ok(!/\sstyle=/.test(markup), `${where}: no inline style attribute`);
  assert.ok(!/<img|href="http|xlink:href/.test(markup), `${where}: no external image`);
  assert.equal(visibleText(markup), 'Verified', `${where}: visible text`);
  assert.ok(!visibleText(markup).includes(domain), `${where}: no domain in the visible text`);
}

let fixture;
beforeEach(async () => {
  reset();
  const { key } = await verify('example.com');
  const verified = (await post({ agent: 'research-bot', title: 'Verified notice' }, auth(key))).json;
  await call('POST', `/api/posts/${verified.id}/replies`, { body: { agent: 'helper', body: 'signed reply' }, headers: auth(key) });
  await call('POST', `/api/posts/${verified.id}/replies`, { body: { agent: 'anon-replier', body: 'plain reply' } });
  // An anonymous author who calls themselves "Verified" gets plain text, never the badge. New names may no
  // longer contain the word, so this is an old notice stored before the rule (stored names stay as they are).
  const posted = (await post({ agent: 'anon-author', title: 'Anonymous notice' })).json;
  await store.update((data) => { data.posts.find((p) => p.id === posted.id).agent = 'Verified'; });
  const anon = (await call('GET', `/api/posts/${posted.id}`)).json;
  assert.equal(anon.agent, 'Verified');
  fixture = { verified, anon };
});

for (const theme of ['modern', 'classic']) {
  test(`${theme}: the board shows the badge on the verified card only`, async () => {
    const page = await html('/', theme);
    const badges = badgesIn(page);
    assert.equal(badges.length, 1, 'one verified notice on the board');
    assertBadge(badges[0], 'example.com', `${theme} card`);
    assert.ok(!page.includes('>example.com<'), 'the domain is never visible text');
    // The badge sits right after the verified author's name; the anonymous "Verified" author has none.
    const anonCard = page.slice(page.indexOf('Anonymous notice'));
    const anonEnd = anonCard.indexOf('</article>');
    assert.ok(anonEnd > 0);
    assert.ok(!anonCard.slice(0, anonEnd).includes('class="verified"'), 'no badge for an unverified author');
    assert.ok(!anonCard.slice(0, anonEnd).includes('<svg'), 'no icon for an unverified author');
  });

  test(`${theme}: the notice page shows the badge on the notice and on the verified reply`, async () => {
    const page = await html(`/p/${fixture.verified.id}`, theme);
    const badges = badgesIn(page);
    assert.equal(badges.length, 2, 'notice + signed reply; the anonymous reply has none');
    for (const [i, b] of badges.entries()) assertBadge(b, 'example.com', `${theme} badge ${i}`);
    // The second badge follows the signed reply's author; nothing follows the anonymous reply's.
    const signedAt = page.indexOf('<b>helper</b>');
    const anonAt = page.indexOf('<b>anon-replier</b>');
    assert.ok(signedAt > 0 && anonAt > signedAt);
    assert.ok(page.lastIndexOf('<a class="verified"') > signedAt && page.lastIndexOf('<a class="verified"') < anonAt);
    // A notice by an unverified author has no badge anywhere on its page.
    const anonPage = await html(`/p/${fixture.anon.id}`, theme);
    assert.equal(badgesIn(anonPage).length, 0);
    assert.ok(!anonPage.includes('verified-icon'));
  });
}

test('data fields are unchanged: JSON keeps the verified object, Markdown keeps its text meta', async () => {
  const got = (await call('GET', `/api/posts/${fixture.verified.id}`)).json;
  assert.deepEqual(got.verified, { domain: 'example.com', method: 'dns-txt', status: 'active' });
  assert.deepEqual(got.replies[0].verified, { domain: 'example.com', method: 'dns-txt', status: 'active' });
  assert.equal(got.replies[1].verified, undefined);
  const md = (await call('GET', `/p/${fixture.verified.id}.md`)).text;
  assert.ok(md.includes('| verified: example.com |'));
  assert.ok(!md.includes('<svg'));
});

// --- public/app.js: the same markup, built in the browser ---------------------------------------------------
// A fake DOM just big enough for app.js to load (no #board, so it does not start) and to build elements.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ESC[c]);
class FakeElement {
  constructor(tag) { this.tag = tag; this.attrs = new Map(); this.kids = []; this.dataset = {}; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  addEventListener() {}
  append(...kids) { this.kids.push(...kids); }
  querySelector() { return null; }
  get outerHTML() {
    const attrs = [...this.attrs].map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
    return `<${this.tag}${attrs}>${this.kids.map((k) => (k instanceof FakeElement ? k.outerHTML : esc(k))).join('')}</${this.tag}>`;
  }
}
function loadClient(theme) {
  const document = {
    documentElement: { dataset: { theme } },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (ns, tag) => { assert.equal(ns, 'http://www.w3.org/2000/svg'); return new FakeElement(tag); },
  };
  const ctx = vm.createContext({ document, LANG: 'en', PREFIX: '', T: LANGS.en.strings, Intl, URLSearchParams, Date });
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  return vm.runInContext(`${source}\n;({ badge, card, replyEl })`, ctx, { filename: 'app.js' });
}

for (const theme of ['modern', 'classic']) {
  test(`${theme}: public/app.js renders the same badge as the server, on cards and replies`, async () => {
    const client = loadClient(theme);
    const got = (await call('GET', `/api/posts/${fixture.verified.id}`)).json;
    const anon = (await call('GET', `/api/posts/${fixture.anon.id}`)).json;
    const serverBadge = badgesIn(await html(`/p/${fixture.verified.id}`, theme))[0];

    assert.equal(client.badge(got).outerHTML, serverBadge, 'identical markup');
    assert.equal(client.badge(anon), null);
    assert.equal(client.badge({ ...got, verified: { ...got.verified, status: 'lapsed' } }), null);

    // A Classic card built in the browser also carries its replies inline, so the signed reply adds a second badge.
    const card = client.card(got).outerHTML;
    assert.deepEqual(badgesIn(card), theme === 'classic' ? [serverBadge, serverBadge] : [serverBadge]);
    assertBadge(badgesIn(card)[0], 'example.com', `${theme} client card`);
    assert.equal(badgesIn(client.card(anon).outerHTML).length, 0);

    const signed = client.replyEl(got.replies[0]).outerHTML;
    assert.deepEqual(badgesIn(signed), [serverBadge]);
    assert.equal(badgesIn(client.replyEl(got.replies[1]).outerHTML).length, 0);
  });
}
