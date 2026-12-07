/**
 * ============================================================
 * Express "trust proxy" setting
 * ============================================================
 * Behind Nginx every request reaches Node from 127.0.0.1. Unless Express is
 * told to trust that proxy, req.ip is 127.0.0.1 for EVERYONE, so the
 * IP-keyed rate limiters put all users in one bucket: ten failed logins in
 * total, from anyone, lock every user out of sign-in for 15 minutes.
 *
 * Trusting the proxy makes Express read the real client address from the
 * X-Forwarded-For header Nginx sets. Only trust proxies you actually run:
 * trusting everything would let any client pick its own IP by sending that
 * header, and dodge the limits.
 *
 * TRUST_PROXY values (same meaning as Express's own setting):
 *   unset      production → 'loopback' (Nginx on the same machine)
 *              otherwise  → false (local dev talks to Node directly)
 *   false      trust nothing
 *   true       trust every hop (only behind a proxy that strips the header)
 *   1, 2, ...  trust that many hops (e.g. 2 for CloudFront → Nginx)
 *   other      passed through: 'loopback', '10.0.0.0/8', 'loopback, uniquelocal'
 * ============================================================
 */

const parseTrustProxy = (raw, nodeEnv) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return nodeEnv === 'production' ? 'loopback' : false;
  }
  const value = String(raw).trim();
  if (value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  return value;
};

module.exports = { parseTrustProxy };
