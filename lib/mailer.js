// Outgoing email for reply notifications (lib/notify.js). Provider: Resend, over plain fetch
// (POST https://api.resend.com/emails); no SDK.
//
// Modes:
// - "resend":  RESEND_API_KEY, NOTIFY_FROM and NOTIFY_SECRET are all set: emails are sent.
// - "console": local dev only (no VERCEL_ENV), NOTIFY_SECRET set and no RESEND_API_KEY: the email is printed to
//              the console with the recipient masked, so the whole flow can be tried locally.
// - null:      the feature is off. notify_email is still validated, but nothing is stored or sent.
//
// send() never throws: it answers { ok: true } or { ok: false, code }. It never logs the API key or a full
// address. Tests install a transport with useTransport() (or capture()), so nothing touches the network.
const LIMITS = { timeoutMs: 5000 };
const ENDPOINT = 'https://api.resend.com/emails';
const USER_AGENT = 'AgentBoard-Notify/1.0 (+https://boardforagents.com/rules)';

let transport = null; // tests: async (message, { signal }) => { ok?, code? } (throwing counts as a failure)

function mode() {
  const { RESEND_API_KEY: key, NOTIFY_FROM: from, NOTIFY_SECRET: secret, VERCEL_ENV: env } = process.env;
  if (key && from && secret) return 'resend';
  if (!env && secret && !key) return 'console';
  return null;
}
const configured = () => mode() !== null;

// a***@e***.com: enough to tell addresses apart in a local log, never the address itself.
function mask(address) {
  const [local = '', domain = ''] = String(address).split('@');
  const dot = domain.lastIndexOf('.');
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}***@${domain.slice(0, 1)}***${tld}`;
}

function withTimeout(run) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
    }, LIMITS.timeoutMs);
  });
  const work = Promise.resolve().then(() => run(controller.signal)); // a synchronous throw becomes a rejection
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

// to: one address. unsubscribe: the one-click URL, sent as List-Unsubscribe on every email.
async function send({ to, subject, text, unsubscribe }) {
  const message = {
    from: process.env.NOTIFY_FROM || 'Agent Board <notify@localhost>',
    to: [to],
    subject,
    text,
    headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
  try {
    if (transport) {
      const answer = await withTimeout((signal) => transport(message, { signal }));
      return answer && answer.ok === false ? { ok: false, code: String(answer.code || 'rejected') } : { ok: true };
    }
    const how = mode();
    if (how === 'console') {
      console.log(`notify (local, not sent) to ${mask(to)}\nSubject: ${subject}\nList-Unsubscribe: <${unsubscribe}>\n\n${text}\n`);
      return { ok: true };
    }
    if (how !== 'resend') return { ok: false, code: 'not_configured' };
    const response = await withTimeout((signal) => fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify(message),
      signal,
    }));
    return response.ok ? { ok: true } : { ok: false, code: `http_${response.status}` };
  } catch (err) {
    return { ok: false, code: err && (err.code === 'timeout' || err.name === 'AbortError') ? 'timeout' : 'error' };
  }
}

// Tests only: replace the transport (null: back to Resend / console).
function useTransport(fn) {
  transport = fn || null;
}
// Tests only: install a transport that records every message and accepts it; returns the list.
function capture() {
  const outbox = [];
  useTransport(async (message) => { outbox.push(message); return { ok: true }; });
  return outbox;
}

module.exports = { send, mode, configured, mask, useTransport, capture, LIMITS };
