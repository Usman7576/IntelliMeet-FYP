/**
 * ============================================================
 * Disposable Email Detection
 * ============================================================
 * Refuses temporary / throwaway inboxes so verification codes are
 * only ever sent to real, lasting addresses. Two layers:
 *
 *  1. Offline lists (instant, no network):
 *       - `mailchecker`                  (MIT, ~55k domains)
 *       - `disposable-email-domains-js`  (CC0, ~9k domains)
 *       - EXTRA_DOMAINS below + BLOCKED_EMAIL_DOMAINS in .env
 *     Refresh with: npm update mailchecker disposable-email-domains-js
 *
 *  2. Live check (catches brand-new / rotating temp-mail domains that
 *     no list has yet, e.g. meinvr.com): DeBounce's free disposable API.
 *       - Only the DOMAIN is sent (as check@domain); the user's real
 *         address never leaves this server.
 *       - Answers are cached per domain for 24 h.
 *       - Fails open: if the service is slow or down, sign-up is not
 *         blocked (the offline lists still apply).
 *       - Set DISPOSABLE_EMAIL_LIVE_CHECK=false in .env to disable.
 * ============================================================
 */

const MailChecker = require('mailchecker');
const blocklist2 = require('disposable-email-domains-js/dist/dict/disposable_email_blocklist.json');

/** Known throwaway services that the packaged lists do not (yet) include. */
const EXTRA_DOMAINS = ['tempmail.com', 'tempmail.net', 'tempmailo.com', 'tmpmail.org', 'tmpmail.net', 'meinvr.com'];

const blocked = new Set(
  [...blocklist2, ...EXTRA_DOMAINS, ...(process.env.BLOCKED_EMAIL_DOMAINS || '').split(',')]
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean)
);

/** Big, permanent providers: never disposable, so no need to ask the live service. */
const TRUSTED_PROVIDERS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'zoho.com',
  'yandex.com', 'mail.com',
]);

const LIVE_CHECK_URL = 'https://disposable.debounce.io/?email=';
const LIVE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 5000;
/** domain → { disposable: boolean, at: number } */
const liveCache = new Map();

/** On by default; off under tests unless a test opts in with 'true'. */
const liveCheckEnabled = () =>
  process.env.DISPOSABLE_EMAIL_LIVE_CHECK === 'true' ||
  (process.env.DISPOSABLE_EMAIL_LIVE_CHECK !== 'false' && process.env.NODE_ENV !== 'test');

/** a.b.mailinator.com → [a.b.mailinator.com, b.mailinator.com, mailinator.com] */
const domainAndParents = (domain) => {
  const parts = domain.split('.');
  return parts.slice(0, -1).map((_, i) => parts.slice(i).join('.'));
};

/** Lowercased domain of a syntactically plausible address, else null. */
const domainOf = (email) => {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at < 1) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain.includes('.') ? domain : null;
};

/** Layer 1: offline lists only. Synchronous and instant. */
const isListedDisposable = (email) => {
  const domain = domainOf(email);
  if (!domain) return false;
  if (domainAndParents(domain).some((d) => blocked.has(d))) return true;
  // mailchecker's isValid() is false for blacklisted domains (and their subdomains).
  return !MailChecker.isValid(`check@${domain}`);
};

/** Layer 2: live lookup of the domain, cached. Resolves null when unknown. */
const liveLookup = async (domain) => {
  const cached = liveCache.get(domain);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.disposable;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS);
  try {
    const res = await fetch(LIVE_CHECK_URL + encodeURIComponent(`check@${domain}`), { signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.json();
    const disposable = String(body.disposable) === 'true';
    if (liveCache.size >= CACHE_MAX) liveCache.delete(liveCache.keys().next().value);
    liveCache.set(domain, { disposable, at: Date.now() });
    return disposable;
  } catch {
    return null; // timeout / network / bad JSON → fail open
  } finally {
    clearTimeout(timer);
  }
};

/**
 * True when `email` belongs to a disposable / temporary mail service.
 * Offline lists first; the live check only runs for domains they allow.
 */
const isDisposableEmail = async (email) => {
  if (isListedDisposable(email)) return true;
  const domain = domainOf(email);
  if (!domain || TRUSTED_PROVIDERS.has(domain) || !liveCheckEnabled()) return false;
  return (await liveLookup(domain)) === true;
};

const DISPOSABLE_EMAIL_MESSAGE =
  "Temporary or disposable email addresses aren't allowed. Please use a permanent email address.";

/** express-validator custom rule: rejects disposable addresses. */
const rejectDisposableEmail = async (email) => {
  if (await isDisposableEmail(email)) throw new Error(DISPOSABLE_EMAIL_MESSAGE);
  return true;
};

module.exports = {
  isDisposableEmail,
  isListedDisposable,
  rejectDisposableEmail,
  DISPOSABLE_EMAIL_MESSAGE,
  /** for tests */
  _liveCache: liveCache,
};
