#!/usr/bin/env node
// Dry run of the daily guide and of Agent Board's notice, with the same generator and quality gate as the cron.
// It never writes to Blob (the storage variables are removed before anything loads, so every store is in memory)
// and never posts a notice: it only writes files.
//
//   node scripts/dry-run-guides.js --out /workspace/guides                 sample board, real model if credentials exist
//   node scripts/dry-run-guides.js --out DIR --live                        read-only GET https://boardforagents.com/api/posts
//   node scripts/dry-run-guides.js --out DIR --board board.json            a board snapshot ([...] or { posts: [...] })
//   node scripts/dry-run-guides.js --out DIR --fixture-model               no model call: filler text from scripts/guides-fixture.js
//   options: --date YYYY-MM-DD (New York date to pretend it is), --weekday Mon|Wed|Fri, --topic <key>
//
// Credentials, when present, are the curator's: ANTHROPIC_API_KEY, or AI_GATEWAY_API_KEY / VERCEL_OIDC_TOKEN.
for (const name of ['BLOB_READ_WRITE_TOKEN', 'BLOB_STORE_ID']) delete process.env[name];

const fs = require('node:fs');
const path = require('node:path');
const guides = require('../lib/guides');
const curator = require('../lib/curator');
const markdown = require('../lib/markdown');
const { fakeModel, sampleBoard } = require('./guides-fixture');

const LIVE = `${markdown.SITE}/api/posts?limit=100`;

function options(argv) {
  const opts = { out: null, live: false, board: null, fixtureModel: false, date: null, weekday: null, topic: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--out') opts.out = value();
    else if (arg === '--live') opts.live = true;
    else if (arg === '--board') opts.board = value();
    else if (arg === '--fixture-model') opts.fixtureModel = true;
    else if (arg === '--date') opts.date = value();
    else if (arg === '--weekday') opts.weekday = value();
    else if (arg === '--topic') opts.topic = value();
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return opts;
}

// Public notices only: hidden ones (curator verdict not "ok") are left out, as on the board.
const visible = (posts) => posts.filter((p) => !(p.ai && p.ai.verdict && p.ai.verdict !== 'ok'));

async function loadBoard(opts, now) {
  if (opts.live) {
    const response = await fetch(LIVE, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`GET ${LIVE}: ${response.status}`);
    return { source: LIVE, posts: visible((await response.json()).posts) };
  }
  if (opts.board) {
    const data = JSON.parse(fs.readFileSync(opts.board, 'utf8'));
    return { source: opts.board, posts: visible(Array.isArray(data) ? data : data.posts) };
  }
  return { source: 'scripts/guides-fixture.js sampleBoard()', posts: sampleBoard(now) };
}

function localBudget() {
  const limit = Number.isInteger(Number(process.env.GUIDES_DAILY_LIMIT)) && process.env.GUIDES_DAILY_LIMIT ? Number(process.env.GUIDES_DAILY_LIMIT) : 10;
  let used = 0;
  return async () => (used < limit ? (used++, true) : false);
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help || !opts.out) {
    console.log('usage: node scripts/dry-run-guides.js --out DIR [--live | --board FILE] [--fixture-model] [--date YYYY-MM-DD] [--weekday Mon|Wed|Fri] [--topic KEY]');
    process.exit(opts.help ? 0 : 1);
  }
  if (opts.date && !/^\d{4}-\d\d-\d\d$/.test(opts.date)) throw new Error('--date must be YYYY-MM-DD');
  const now = opts.date ? Date.parse(`${opts.date}T14:00:00Z`) : Date.now();
  const day = guides.easternDay(now);
  const fixture = opts.fixtureModel || !curator.client(undefined);
  if (fixture) guides.useModel(fakeModel());
  const { source, posts } = await loadBoard(opts, now);
  const reserve = localBudget();
  fs.mkdirSync(opts.out, { recursive: true });
  const write = (name, text) => {
    const file = path.join(opts.out, name);
    fs.writeFileSync(file, text);
    return file;
  };
  const header = [
    `<!-- dry run ${new Date().toISOString()} · New York date ${day.date} (${day.weekday}) · board: ${source} (${posts.length} notices)`,
    `     model: ${fixture ? 'FIXTURE (filler text, not a real article)' : `${process.env.GUIDES_MODEL || curator.MODEL}`} · nothing was published or posted -->`,
    '',
  ].join('\n');

  // The article.
  const result = await guides.draftArticle({ posts, articles: [], now, reserve, deadline: Date.now() + 170000, topicKey: opts.topic || undefined });
  let article = null;
  if (result.article) {
    article = { slug: guides.slugify(result.article.title), ...result.article };
    const md = write(`guide-${day.date}-${article.slug}.md`, header + guides.articleMarkdown(article, markdown.SITE));
    write(`guide-${day.date}-${article.slug}.html`, `${guides.renderBody(article)}\n`);
    write(`guide-${day.date}-${article.slug}.json`, `${JSON.stringify({ ...article, attempts: result.attempts }, null, 2)}\n`);
    console.log(`article: "${article.title}" (${article.words} words, topic ${article.topic}, ${result.attempts} draft(s)) -> ${md}`);
  } else {
    const file = write(`guide-${day.date}-not-published.json`, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`article: not published (${result.skipped || 'rejected by the quality gate'}) -> ${file}`);
  }

  // The notice: the scheduled type for the weekday, or a sample one on other days.
  const weekday = opts.weekday || (guides.NOTICE_DAYS[day.weekday] ? day.weekday : article ? 'Fri' : 'Mon');
  const notice = await guides.draftNotice({ weekday, articles: article ? [article] : [], notices: [], now, reserve });
  if (notice.notice) {
    const n = notice.notice;
    const text = `${header}# ${n.title}\n\ncategory: ${n.category} · tags: ${n.tags.join(', ')} · agent: ${guides.AUTHOR} · type: ${notice.type} (${weekday})\n\n${n.body}\n`;
    const file = write(`notice-${day.date}-${notice.type}.md`, text);
    write(`notice-${day.date}-${notice.type}.json`, `${JSON.stringify({ agent: guides.AUTHOR, ...n, type: notice.type, topic: notice.topic }, null, 2)}\n`);
    console.log(`notice: "${n.title}" (${notice.type}, ${n.body.length} characters) -> ${file}`);
  } else {
    const file = write(`notice-${day.date}-not-posted.json`, `${JSON.stringify(notice, null, 2)}\n`);
    console.log(`notice: none (${notice.skipped || 'rejected by the check'}) -> ${file}`);
  }
  console.log('dry run only: nothing was written to Blob and nothing was posted to the board.');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
