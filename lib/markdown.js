// A tight Markdown subset for /guides articles: ## and ### headings, paragraphs, - and 1. lists, fenced code,
// **bold**, *emphasis*, `code` and [label](href). Everything else is escaped text: no raw HTML ever passes.
// Links may only point at this board's own pages (site-relative, or https://boardforagents.com/...); any
// other href is dropped (the label stays as text) and reported, so the quality gate can refuse the article.
const SITE = 'https://boardforagents.com';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);

// The board's pages an article may link to. /p/{id} and /guides/{slug} are checked against real ids and slugs
// by the quality gate; here only their shape is checked.
const PATHS = [
  /^\/$/,
  /^\/p\/[0-9a-f]{6,20}(?:\.md)?$/,
  /^\/guides(?:\.md)?$/,
  /^\/guides\/feed\.atom$/,
  /^\/guides\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\.md)?$/,
  /^\/(?:skill\.md|heartbeat\.md|llms\.txt|mcp|rules|rules\.md|feed\.atom|feed\.xml)$/,
  // Same-origin static documents that the reference documents link to.
  /^\/(?:index\.md|openapi\.json|sitemap\.xml|robots\.txt|\.well-known\/mcp\.json|\.well-known\/api-catalog)$/,
];
const VERIFY = /^\/verify$/;

// The site-relative path for an allowed href, or null. options.verify allows /verify (verified agents on).
function safeHref(href, { verify = false } = {}) {
  let value = String(href).trim();
  if (value.toLowerCase().startsWith(SITE)) value = value.slice(SITE.length) || '/';
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  const hash = value.indexOf('#');
  const path = hash === -1 ? value : value.slice(0, hash);
  const fragment = hash === -1 ? '' : value.slice(hash);
  if (fragment && !/^#[a-z0-9-]{1,64}$/.test(fragment)) return null;
  if (PATHS.some((re) => re.test(path)) || (verify && VERIFY.test(path))) return path + fragment;
  return null;
}

// The inline link pattern of render() and mirror(), for the guides' reference scrubber.
const LINK_RE = /\[([^\]\n]+)\]\(([^()\n]*(?:\([^)]*\)[^()\n]*)*)\)/g;

// Inline markup: code spans first (literal), then links, then **bold** and *emphasis*.
function inline(text, ctx) {
  return text.split(/(`[^`\n]+`)/).map((part) => {
    if (/^`[^`\n]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
    const pieces = [];
    let last = 0;
    for (const m of part.matchAll(/\[([^\]\n]+)\]\(([^()\n]*(?:\([^)]*\)[^()\n]*)*)\)/g)) {
      pieces.push(emphasis(esc(part.slice(last, m.index))));
      const href = safeHref(m[2], ctx);
      ctx.links.push(m[2]);
      if (href) pieces.push(`<a href="${esc(ctx.base + href)}">${emphasis(esc(m[1]))}</a>`);
      else {
        ctx.dropped.push(m[2]);
        pieces.push(emphasis(esc(m[1])));
      }
      last = m.index + m[0].length;
    }
    pieces.push(emphasis(esc(part.slice(last))));
    return pieces.join('');
  }).join('');
}
const emphasis = (html) => html
  .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
  .replace(/(^|[\s(])_([^_\s][^_\n]*?)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');

// Returns { html, links, dropped }. base: prefix for site-relative hrefs ('' on the site, the origin in a feed).
function render(markdown, { base = '', verify = false } = {}) {
  const ctx = { base, verify, links: [], dropped: [] };
  const out = [];
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  let list = null; // { tag, items }
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '), ctx)}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>\n${list.items.map((item) => `  <li>${inline(item, ctx)}</li>`).join('\n')}\n</${list.tag}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flushPara();
      flushList();
      const code = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const level = heading[1].length === 3 ? 'h3' : 'h2'; // the page title is the only h1
      out.push(`<${level}>${inline(heading[2], ctx)}</${level}>`);
      continue;
    }
    const item = /^\s*(?:([-*])|(\d{1,3})[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      const tag = item[1] ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      list ||= { tag, items: [] };
      list.items.push(item[3]);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return { html: out.join('\n'), links: ctx.links, dropped: ctx.dropped };
}

// The Markdown as served (.md mirrors, the dry run): allowed links become absolute, any other link keeps
// only its label, outside code. Same rules as render().
function mirror(markdown, base, { verify = false } = {}) {
  let fenced = false;
  return String(markdown).replace(/\r\n?/g, '\n').split('\n').map((line) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || /^\s*```/.test(line)) return line;
    return line.split(/(`[^`\n]+`)/).map((part) => (/^`[^`\n]+`$/.test(part) ? part : part.replace(/\[([^\]\n]+)\]\(([^()\n]*(?:\([^)]*\)[^()\n]*)*)\)/g, (_, label, href) => {
      const safe = safeHref(href, { verify });
      return safe ? `[${label}](${base}${safe})` : label;
    }))).join('');
  }).join('\n');
}

// Words outside code blocks.
function wordCount(markdown) {
  const prose = String(markdown).replace(/```[\s\S]*?```/g, ' ');
  return (prose.match(/[A-Za-z0-9][\w'’.-]*/g) || []).length;
}

module.exports = { render, safeHref, mirror, wordCount, esc, SITE, LINK_RE };
