// lib/store.js read cache, against a fake Blob API (no network): TTL hits and expiry, STORE_CACHE_TTL_MS
// (0 turns it off), own writes replacing the cached copy, conditional writes that stay correct with the
// cache, deep clones, one shared download for concurrent readers, and the stale copy after a failed download.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { reset, store, fakeBlob, suspended } = require('./helpers');

const PATH = 'test/cache-v1.json';
const doc = store.createStore(PATH, () => ({ items: [] }));
let blob;
let now;

beforeEach(() => {
  reset();
  blob = fakeBlob();
  store.useBackend(blob);
  now = 1_000_000;
  store.cacheClock.now = () => now;
  blob.write(PATH, { items: ['a'] });
});

test('a second read within the TTL is served from the cache; after it, Blob is asked again', async () => {
  assert.deepEqual(await doc.read(), { items: ['a'] });
  now += 44000;
  assert.deepEqual(await doc.read(), { items: ['a'] });
  assert.equal(blob.calls.get, 1);
  assert.equal(blob.calls.head, 0, 'reads never call head()');
  blob.write(PATH, { items: ['b'] }); // another instance writes
  assert.deepEqual(await doc.read(), { items: ['a'] }, 'still within 45 s');
  now += 2000;
  assert.deepEqual(await doc.read(), { items: ['b'] });
  assert.equal(blob.calls.get, 2);
});

test('STORE_CACHE_TTL_MS sets the TTL; 0 turns the cache off', async () => {
  process.env.STORE_CACHE_TTL_MS = '1000';
  await doc.read();
  now += 999;
  await doc.read();
  assert.equal(blob.calls.get, 1);
  now += 2;
  await doc.read();
  assert.equal(blob.calls.get, 2);

  process.env.STORE_CACHE_TTL_MS = '0';
  await doc.read();
  await doc.read();
  await Promise.all([doc.read(), doc.read()]);
  assert.equal(blob.calls.get, 6, 'every read downloads');
  blob.fail = suspended();
  await assert.rejects(doc.read(), store.StorageError, 'no cache, so no stale copy either');
});

test('read({ maxAge }) asks for a younger copy', async () => {
  await doc.read();
  now += 3000;
  await doc.read({ maxAge: 5000 });
  assert.equal(blob.calls.get, 1);
  await doc.read({ maxAge: 0 });
  assert.equal(blob.calls.get, 2);
});

test('an own write replaces the cached copy; the next write skips the download but still writes with ifMatch', async () => {
  await doc.read();
  blob.calls0();
  await doc.update((d) => { d.items.push('b'); });
  // The cached copy came from a download (its ETag differs from the stored one), so this write downloads.
  assert.deepEqual(blob.calls, { get: 1, head: 1, put: 1 });
  assert.deepEqual(await doc.read(), { items: ['a', 'b'] });
  assert.equal(blob.calls.get, 1, 'the write is read back from the cache');
  blob.calls0();
  await doc.update((d) => { d.items.push('c'); });
  assert.deepEqual(blob.calls, { get: 0, head: 1, put: 1 }, 'the cache holds exactly the stored version');
  assert.deepEqual(JSON.parse(blob.files.get(PATH).body), { items: ['a', 'b', 'c'] });
});

test('writes stay correct when another instance wrote meanwhile (fresh ETag, conditional put, retry)', async () => {
  await doc.update((d) => { d.items.push('mine-1'); }); // cache now equals the stored version
  blob.write(PATH, { items: ['a', 'mine-1', 'theirs'] }); // another instance writes after us
  await doc.update((d) => { d.items.push('mine-2'); });
  assert.deepEqual(JSON.parse(blob.files.get(PATH).body).items, ['a', 'mine-1', 'theirs', 'mine-2'], 'built on their write, not on the cache');

  // A writer that lands between our head() and our put(): ifMatch refuses, we reload and apply again.
  let first = true;
  await doc.update((d) => {
    if (first) { first = false; blob.write(PATH, { items: [...d.items, 'racer'] }); }
    d.items.push('mine-3');
  });
  assert.deepEqual(JSON.parse(blob.files.get(PATH).body).items, ['a', 'mine-1', 'theirs', 'mine-2', 'racer', 'mine-3']);
  assert.deepEqual(await doc.read(), { items: ['a', 'mine-1', 'theirs', 'mine-2', 'racer', 'mine-3'] });
});

test('readers get deep clones: changing one never changes the cache', async () => {
  const first = await doc.read();
  first.items.push('mutated');
  first.extra = true;
  const second = await doc.read();
  assert.deepEqual(second, { items: ['a'] });
  assert.notEqual(first, second);
  await doc.update((d) => { d.items.push('b'); return d; }).then((returned) => { returned.items.push('after'); });
  assert.deepEqual(await doc.read(), { items: ['a', 'b'] });
  assert.equal(blob.calls.get, 2, 'served from the cache both times');
});

test('concurrent readers share one download (single-flight)', async () => {
  let open;
  blob.gate = new Promise((resolve) => { open = resolve; });
  const reads = Array.from({ length: 5 }, () => doc.read());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(blob.calls.get, 1);
  open();
  const results = await Promise.all(reads);
  for (const r of results) assert.deepEqual(r, { items: ['a'] });
  assert.notEqual(results[0], results[1], 'each reader has its own copy');
  assert.equal(blob.calls.get, 1);
});

test('a failed download serves the cached copy for up to 10 minutes, then fails', async () => {
  await doc.read();
  blob.fail = suspended();
  now += 60000; // past the TTL
  assert.deepEqual(await doc.read(), { items: ['a'] });
  now += 9 * 60000 - 1;
  assert.deepEqual(await doc.read(), { items: ['a'] });
  now += 2;
  await assert.rejects(doc.read(), (err) => err instanceof store.StorageError && /403/.test(err.message));
  await assert.rejects(doc.update((d) => { d.items.push('x'); }), store.StorageError, 'writes never use a stale copy');
});

test('a download that started before an own write does not overwrite the newer cached copy', async () => {
  await doc.read();
  now += 60000;
  let open;
  blob.gate = new Promise((resolve) => { open = resolve; });
  const slow = doc.read(); // downloads the old version, held open
  await new Promise((resolve) => setImmediate(resolve));
  blob.gate = null;
  await doc.update((d) => { d.items.push('b'); });
  open();
  assert.deepEqual(await slow, { items: ['a'] });
  assert.deepEqual(await doc.read(), { items: ['a', 'b'] });
});

test('without a backend the in-memory document is used, as in local dev', async () => {
  store.useBackend(null);
  await doc.update((d) => { d.items.push('m'); });
  assert.deepEqual(await doc.read(), { items: ['m'] });
  assert.equal(blob.calls.get, 0);
});
