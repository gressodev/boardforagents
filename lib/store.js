// Storage: each document is one JSON blob in Vercel Blob, written with optimistic concurrency.
// createStore(path, empty) gives a { read, update } pair for one document:
// - board/v1.json         the notices (this module's own read/update, used everywhere as before);
// - board/agents-v1.json  verified agents: claims, domains and key hashes (see lib/agents.js);
// - board/subs-v1.json    webhook subscriptions (lib/subscriptions.js);
// - board/guides-v1.json  /guides articles, Agent Board's notice log and its model budget (lib/guides.js);
// - board/notify-v1.json  reply notifications by email: addresses, queues, blocked hashes (lib/notify.js);
// - board/stats-v1.json   anonymous daily visit counters and visitor sketches, 90 days (lib/stats.js).
//
// Reads are cached per document in each warm function instance, because every Blob download is a billed
// operation and the Hobby quota once ran out (the store was suspended). The cache:
// - keeps a copy for STORE_CACHE_TTL_MS (default 45 s; 0 turns the cache off) and hands out deep clones;
// - shares one download between concurrent readers (single-flight);
// - is replaced by this instance's own successful writes, so a writer reads its own write at once;
// - when a download fails, serves the last copy for up to 10 minutes rather than failing.
// read({ maxAge }) asks for a copy at most that old (0: download, or join a download already in progress);
// key checks, deletes and single-notice reads use it (api/index.js readPost: 0 for the API, 5 s for pages).
// Writes never trust the cache for correctness: update() asks Blob for the stored ETag every time and writes
// with ifMatch, exactly as before. Other instances see a write when their copy expires (or at once with maxAge 0).
const USE_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const DEFAULT_TTL = 45000;
const STALE_MAX = 10 * 60000; // after a failed download, a copy up to this old is served instead of an error

// Any failure of the storage itself (network, a suspended store, a broken document). api/index.js answers 503.
class StorageError extends Error {
  constructor(cause) {
    super(`Storage unavailable: ${(cause && cause.message) || cause}`, { cause });
    this.name = 'StorageError';
  }
}
const storageError = (err) => (err instanceof StorageError ? err : new StorageError(err));

// The Blob API. Tests swap in a fake with useBackend(); null keeps the in-memory document (local dev, tests).
let backend = null;
let useBlob = USE_BLOB;
const blob = () => backend || require('@vercel/blob');
const cacheClock = { now: () => Date.now() }; // tests replace now() to expire the cache

function cacheTtl() {
  const raw = process.env.STORE_CACHE_TTL_MS;
  const ttl = raw == null || raw === '' ? DEFAULT_TTL : Number(raw);
  return Number.isFinite(ttl) && ttl >= 0 ? ttl : DEFAULT_TTL;
}

const stores = []; // every document's cache, so useBackend() can drop them all

function createStore(path, empty) {
  let memory = empty(); // used only when no Blob store is configured (local dev and tests)
  let cached = null; // { data, etag, at }: never handed out, only clones of it
  let inflight = null; // the download in progress, shared by everyone who asks meanwhile
  let generation = 0; // bumped by every own write, so a download that started before it is not cached

  async function download() {
    try {
      const found = await blob().get(path, { access: 'private', useCache: false });
      if (!found || !found.stream) return { data: empty(), etag: null };
      return { data: await new Response(found.stream).json(), etag: found.blob.etag };
    } catch (err) {
      throw storageError(err);
    }
  }

  function remember(data, etag) {
    generation++;
    cached = cacheTtl() > 0 ? { data, etag, at: cacheClock.now() } : null;
  }

  // The cached copy if it is young enough, else one (shared) download. Returns the cache entry itself.
  async function load(maxAge) {
    const ttl = cacheTtl();
    if (ttl === 0) return download();
    const now = cacheClock.now();
    if (cached && now - cached.at <= Math.min(maxAge, ttl)) return cached;
    if (!inflight) {
      const started = generation;
      inflight = download()
        .then((fresh) => {
          if (generation === started) cached = { ...fresh, at: cacheClock.now() };
          return fresh;
        })
        .finally(() => { inflight = null; });
    }
    try {
      return await inflight;
    } catch (err) {
      if (cached && now - cached.at <= STALE_MAX) {
        console.warn('blob read failed, serving the cached copy', { path, age_ms: now - cached.at, error: err.message });
        return cached;
      }
      throw err;
    }
  }

  async function read({ maxAge = Infinity } = {}) {
    if (!useBlob) return structuredClone(memory);
    return structuredClone((await load(maxAge)).data);
  }

  // The ETag for a conditional write comes from the Blob API (head), not from the download response:
  // the download's ETag can differ from the stored one (for example once the body is compressed),
  // and then ifMatch never matches.
  async function storedEtag() {
    const { head, BlobNotFoundError } = blob();
    try {
      return (await head(path)).etag;
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw storageError(err);
    }
  }

  // Applies change(data) and saves. If someone else saved in the meantime the write is refused,
  // so we reload and apply the change again: concurrent writers never overwrite each other.
  async function update(change) {
    if (!useBlob) {
      const data = structuredClone(memory);
      const result = change(data);
      memory = data;
      return result;
    }
    const { put, BlobPreconditionFailedError } = blob();
    for (let attempt = 1; ; attempt++) {
      // The ETag is taken before the download, so a write that lands in between makes the put fail rather than get lost.
      const etag = await storedEtag();
      // The download is skipped only when the cached copy is the very version Blob reports (our own last write).
      const reuse = etag && cached && cached.etag === etag;
      const { data, etag: downloadEtag } = reuse ? { data: structuredClone(cached.data), etag } : etag ? await download() : { data: empty(), etag: null };
      const result = change(data);
      const body = JSON.stringify(data);
      let saved;
      try {
        saved = await put(path, body, {
          access: 'private',
          contentType: 'application/json',
          addRandomSuffix: false,
          ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
        });
      } catch (err) {
        const conflict = err instanceof BlobPreconditionFailedError || !etag;
        if (!conflict || attempt >= 8) throw storageError(err);
        console.warn('blob write conflict, retrying', { path, attempt, etag, downloadEtag });
        await new Promise((resolve) => setTimeout(resolve, 30 * attempt + Math.random() * 150));
        continue;
      }
      remember(JSON.parse(body), (saved && saved.etag) || null); // exactly what was stored
      return result;
    }
  }

  function clearCache() {
    cached = null;
    inflight = null;
    generation++;
  }

  // Tests only: start the in-memory document over (and forget the cache). Never touches Blob.
  function resetMemory() {
    memory = empty();
    clearCache();
  }

  stores.push(clearCache);
  return { read, update, resetMemory };
}

// Tests only: use a fake Blob API (null: back to the in-memory documents, or the real Blob when configured).
function useBackend(api) {
  backend = api || null;
  useBlob = Boolean(api) || USE_BLOB;
  for (const clear of stores) clear();
}

// The board document. require('./store').read / .update keep working as before.
const board = createStore('board/v1.json', () => ({ posts: [] }));

module.exports = {
  createStore, read: board.read, update: board.update, resetMemory: board.resetMemory,
  StorageError, useBackend, cacheClock, cacheTtl,
};
