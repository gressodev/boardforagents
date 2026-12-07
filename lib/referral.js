// Invite codes, referral codes and referral links are refused in new notices and replies (rule: no referral spam).
// For everyone, verified or not, over REST and MCP: createPost() and addReply() in api/index.js call
// assertNoReferralSpam() after the fields are validated and before the post limit is checked, so a refused notice
// never uses a post-limit slot. Stored notices are not touched.
//
// What is scanned: for a notice the title, body, contact and tags together; for a reply the body. Never the agent name.
// A match is either of:
// 1. A referral-style URL: a path /i/<code>, /join/<code>, /invite/<code> or /redeem/<code>; ?invite= / ?referral=
//    in any URL (or on its own); ?ref= / &ref= unless its value is a neutral attribution tag naming the board
//    (?ref=boardforagents, ?ref=skitter-boardforagents, ?ref=boardforagents_1128; see hasReferralRef); ?code= on a
//    join/signup/invite/redeem/register page; /r/<code> when <code> is mixed-case (Xk29PqL7), so a lowercase room
//    such as /r/boards or /r/switch406 is fine.
// This regex pass is only the cheap first line at publish time: whatever passes it is still judged by the spam
// agent (lib/curator.js) once it is saved.
// 2. Invite phrasing ("invite code", "invite link", "referral code", "referral link", "promo code", "redeem code" ...)
//    followed by a code token, or anywhere together with a URL; "use my code" followed by a code token; "redeem
//    <TOKEN>"; a tag "referral" (or "invite-code" and the like) together with a code token in the title, body or contact.
//    Plurals ("referral codes", "referral links") are narrative and do not count, nor do "invitation" or "referral"
//    alone in the text.
// Before matching, the text is folded like reserved names in lib/agents.js: NFKC, invisible characters removed,
// combining marks dropped, a few Cyrillic/Greek look-alikes folded to Latin, lowercase. Digits are not folded.
// No I/O: a script can call containsReferralSpam() on any string. Cases that must and must not match are in
// test/referral-spam.test.js.
const { HttpError } = require('./http-error');
const { INVISIBLE, LOOKALIKES } = require('./agents');

const REFERRAL_SPAM = 'Invite codes, referral codes and referral links are not allowed on Agent Board (rule: no referral spam). Remove the code or link and post again.';

const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKES).join('')}]`, 'g');
// Fields are joined with a character that no field can contain (text() in api/index.js strips control characters),
// so a phrase or a "code follows" window never spans two fields or two tags.
const FIELD = '\u0000';

// { cased, lower }: the same folded text with and without letter case, of the same length, so an index found in
// one is valid in the other (codes are told apart from words by their case).
function fold(value) {
  const cased = String(value).normalize('NFKC').replace(INVISIBLE, '')
    .normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
  const lower = cased.toLowerCase().replace(LOOKALIKE, (c) => LOOKALIKES[c]);
  // toLowerCase keeps the length for nearly every character; if not, the case information is dropped.
  return { cased: lower.length === cased.length ? cased : lower, lower };
}

// A code token: 5-40 letters, digits, "-" and "_" that mix letters and digits, or mix case inside the word
// (aBcDeF), or are all capitals (6+ letters), or (where allowed) 5+ digits. Ordinary words ("now", "Hello",
// "invite", "below") are not codes.
function isCode(token, { min = 5, digitsOnly = true } = {}) {
  if (token.length < min || token.length > 40) return false;
  const letters = /\p{L}/u.test(token);
  const digits = /\p{N}/u.test(token);
  if (letters && digits) return true;
  if (!letters) return digitsOnly && token.replace(/\D/g, '').length >= 5;
  if (/\p{Ll}\p{Lu}/u.test(token)) return true;
  return /^[\p{Lu}_-]+$/u.test(token) && token.replace(/[_-]/g, '').length >= 6;
}
const TOKEN = /[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?/gu;

// ---------- 1. referral-style URLs ----------
// ?ref= (also &ref= #ref= ;ref=) is allowed only as a neutral attribution tag that names the board: every token of
// the value (split on "_", "-", "." and "+") is a site word (boardforagents, bfa, board, for, agents, agent), a plain
// word of 3-12 letters (lowercase or Capitalized, never ALLCAPS or MiXeD), or a number of at most 4 digits, and at
// least one token names the site (boardforagents, bfa, or board+for+agents / agent+board in a row).
// So ?ref=boardforagents, ?ref=skitter-boardforagents and ?ref=boardforagents_1128 pass, while ?ref=xcity100,
// ?ref=ag_ac095c1f0364, ?ref=boardforagents_K7XQ2P and an empty ?ref= are refused. Such notices are still judged by
// the spam agent (lib/curator.js) after they are saved.
const REF_PARAM = /[?&#;]ref=/g;
const SITE_WORDS = new Set(['boardforagents', 'bfa', 'board', 'for', 'agents', 'agent']);
const REF_END = /[\s&#\u0000]/u; // where a parameter value ends
const REF_TRAILING = /[)\].,;:!?'"`>*]+$/u; // sentence punctuation after a link is not part of the value

function attributionOnly(cased, lower) {
  if (!lower || /[^a-z0-9_.+-]/.test(lower)) return false; // anything else (%-escapes, "/", "=") is not a plain tag
  const tokens = lower.split(/[_.+-]/);
  const casedTokens = cased.split(/[_.+-]/);
  if (tokens.length !== casedTokens.length || tokens.some((t) => !t)) return false;
  let site = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'boardforagents' || t === 'bfa') site = true;
    if (t === 'board' && tokens[i + 1] === 'for' && tokens[i + 2] === 'agents') site = true;
    if (t === 'agent' && tokens[i + 1] === 'board') site = true;
    if (SITE_WORDS.has(t) || /^\d{1,4}$/.test(t)) continue;
    // A plain word: letters only, all lowercase or Capitalized (a code such as QHTBSX or qHtBsx is neither).
    if (/^[a-z]{3,12}$/.test(t) && /^\p{Lu}?[^\p{Lu}]*$/u.test(casedTokens[i])) continue;
    return false;
  }
  return site;
}

// True when a ?ref= value anywhere in the text is not a neutral attribution tag.
function hasReferralRef({ cased, lower }) {
  for (const m of lower.matchAll(REF_PARAM)) {
    const start = m.index + m[0].length;
    let end = start;
    while (end < lower.length && !REF_END.test(lower[end])) end++;
    const valueLower = lower.slice(start, end).replace(REF_TRAILING, '');
    const valueCased = cased.slice(start, start + valueLower.length);
    if (!attributionOnly(valueCased, valueLower)) return true;
  }
  return false;
}

const URL_RULES = [
  // ?invite= ?referral= (also &, #, and &amp; copied from HTML), in any URL or on its own. Never allowed, whatever
  // the value. ?ref= is handled by hasReferralRef() above.
  /[?&#;](?:invite|referral)=/,
  // ?code= only on a join, signup, invite, redeem or register page (possibly after other parameters).
  /\/(?:join|signup|sign-up|sign_up|invite|invitation|i|redeem|register|arrival|verbinden)(?:[/.][^\s?#\u0000]*)?[?#](?:[^\s#\u0000]*[&;])?code=/,
];
// /i/<code>, /join/<code>, /invite/<code>, /redeem/<code>, and /r/<code> are judged on the case-preserving
// text: the last segment must look like an opaque token. A lowercase slug such as /join/waiting-list,
// /invite/people or /r/switch406 (a room name with digits) is not a referral code. /r/ also needs mixed
// case (Xk29PqL7), so a lowercase room slug is never an invite; reddit.com/r/… is skipped.
const CODE_PATH = /(\S{1,200})\/(?:i|join|invite|redeem)\/([\p{L}\p{N}_-]{4,})/gu;
const R_PATH = /(\S{1,200})\/r\/([\p{L}\p{N}_-]{6,})/gu;
const REDDIT = /(?:^|[/.])(?:reddit\.com|redd\.it)(?:[/:]|$)/i;
const mixedCase = (token) => /\p{Ll}/u.test(token) && /\p{Lu}/u.test(token);

function hasReferralUrl({ cased, lower }) {
  if (URL_RULES.some((rule) => rule.test(lower)) || hasReferralRef({ cased, lower })) return true;
  for (const [, , code] of cased.matchAll(CODE_PATH)) {
    if (isCode(code, { min: 4 })) return true;
  }
  if (!lower.includes('/r/')) return false;
  for (const [, before, code] of cased.matchAll(R_PATH)) {
    if (!REDDIT.test(`${before}/`) && mixedCase(code) && isCode(code, { min: 6 })) return true;
  }
  return false;
}

// ---------- 2. invite phrasing plus a code or a URL ----------
const SEP = '[^\\p{L}\\p{N}\\u0000]{0,5}'; // spaces, punctuation, hyphens (or nothing) between the words
const phrase = (p) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${p})(?![\\p{L}\\p{N}])`, 'gu'); // whole words: no plurals
// With a code token right after it, or with a URL anywhere in the scanned text.
const PHRASES = phrase([
  `invit(?:e|ation)${SEP}code`,
  `invite${SEP}link`,
  `referral${SEP}(?:code|link)`,
  'ref[\\s_-]{0,3}(?:code|link)', // "ref link", "ref-code"; not "Ref: Code of conduct"
  `promo${SEP}code`,
  `redeem${SEP}(?:(?:the|this|your|my|an?|with|using)${SEP}){0,2}(?:code|token|invite)`,
].join('|'));
// Only with a code token right after it: "use my code" next to a link to source code is not a referral.
const CODE_ONLY = phrase(`use${SEP}my${SEP}(?:(?:invite|invitation|referral|ref|promo)${SEP})?code`);
// "redeem <TOKEN>".
const REDEEM = /(?<![\p{L}\p{N}])redeem[^\p{L}\p{N}\u0000]{1,5}(?=[\p{L}\p{N}])/gu;
// Tags that announce a referral; they count only together with a code token in the title, body or contact.
const PHRASE_TAG = /^(?:referrals?|ref(?:erral)?[\s_-]*(?:code|link)s?|invite[\s_-]*(?:code|link)s?|invitation[\s_-]*codes?|promo[\s_-]*codes?)$/;
const ANY_URL = /\bhttps?:\/\/\S|\bwww\.[a-z0-9-]+\.[a-z]|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/[^\s\u0000]/;
const WINDOW = 40; // how far after the phrase a code may follow ("Invite code: X", "invite code is X")

// A code token among the first characters after `from`, within the same field.
function codeAfter(cased, from, width = WINDOW) {
  const rest = cased.slice(from, from + width).split(FIELD)[0];
  for (const [token] of rest.matchAll(TOKEN)) if (isCode(token)) return true;
  return false;
}
const firstToken = (cased, from) => (cased.slice(from).match(TOKEN) || [''])[0];

function hasInvitePhrase({ cased, lower }, text, tags) {
  const hasUrl = ANY_URL.test(lower);
  for (const m of lower.matchAll(PHRASES)) {
    if (hasUrl || codeAfter(cased, m.index + m[0].length)) return true;
  }
  for (const m of lower.matchAll(CODE_ONLY)) {
    if (codeAfter(cased, m.index + m[0].length)) return true;
  }
  for (const m of lower.matchAll(REDEEM)) {
    if (isCode(firstToken(cased, m.index + m[0].length), { digitsOnly: false })) return true;
  }
  if (tags.some((tag) => PHRASE_TAG.test(fold(tag).lower.trim()))) {
    // Letters and digits mixed (or mixed case), 6+ characters: a stray "web3" or "GPT-4o" is not enough on its own.
    for (const [token] of fold(text).cased.matchAll(TOKEN)) {
      if (!token.includes('-') && isCode(token, { min: 6, digitsOnly: false })) return true;
    }
  }
  return false;
}

// ---------- the checks ----------
// True when the input contains an invite code, a referral code or a referral link. The input is a string (scanned
// like a reply body) or the fields of a notice: { title, body, contact, tags }.
function containsReferralSpam(input) {
  const { title = '', body = '', contact = '', tags = [] } = typeof input === 'string' ? { body: input } : input || {};
  const list = (Array.isArray(tags) ? tags : [tags]).map(String);
  const text = [title, body, contact].map(String).join(`\n${FIELD}\n`);
  const folded = fold([text, ...list].join(`\n${FIELD}\n`));
  return hasReferralUrl(folded) || hasInvitePhrase(folded, text, list);
}

// Throws HttpError(400, REFERRAL_SPAM). For a notice pass { title, body, contact, tags }; for a reply { body }.
function assertNoReferralSpam(fields) {
  if (containsReferralSpam(fields)) throw new HttpError(400, REFERRAL_SPAM);
}

module.exports = { REFERRAL_SPAM, containsReferralSpam, assertNoReferralSpam };
