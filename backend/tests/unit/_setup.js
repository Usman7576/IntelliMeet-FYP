/**
 * ============================================================
 * Unit test harness
 * ============================================================
 * Unit tests exercise ONE module at a time with every collaborator
 * (MongoDB models, LiveKit, AWS, SMTP, Google) replaced by an
 * in-memory stub. They need no database, no network and no .env,
 * so they run anywhere with:
 *
 *     npm run test:unit
 *
 * This file must be required FIRST in every unit test, before any
 * application module, so the environment below is in place when
 * config/environment.js is loaded.
 * ============================================================
 */

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:1/intellimeet-unit';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-jwt-secret';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'unit-test-google-client-id';
process.env.DISPOSABLE_EMAIL_LIVE_CHECK = 'false';

const config = require('../../config/environment');

// Fast hashing keeps the bcrypt-heavy auth tests quick.
config.BCRYPT_SALT_ROUNDS = 4;
config.NODE_ENV = 'test';

// ------------------------------------------------------------
// Stubbing
// ------------------------------------------------------------

const restorers = [];

/**
 * Replace obj[key] with a replacement and remember how to undo it.
 * Call restoreAll() in afterEach.
 */
function stub(obj, key, replacement) {
  const had = Object.prototype.hasOwnProperty.call(obj, key);
  const original = obj[key];
  obj[key] = replacement;
  restorers.push(() => {
    if (had) obj[key] = original;
    else delete obj[key];
  });
  return replacement;
}

function restoreAll() {
  while (restorers.length) restorers.pop()();
}

/** A function that records every call: fn.calls is an array of argument lists. */
function spy(impl = () => undefined) {
  const fn = (...args) => {
    fn.calls.push(args);
    return impl(...args);
  };
  fn.calls = [];
  return fn;
}

/**
 * Mongoose-style query stub: awaitable directly, and also supports
 * the chain methods the code under test uses (.select/.populate/.lean).
 */
function query(value) {
  const q = {
    select: () => q,
    populate: () => q,
    lean: () => q,
    sort: () => q,
    limit: () => q,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
    catch: (reject) => Promise.resolve(value).catch(reject),
  };
  return q;
}

// ------------------------------------------------------------
// Express doubles
// ------------------------------------------------------------

/** A minimal Express response that records status and JSON body. */
function mockRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

/**
 * Invoke a controller/middleware (req, res, next) and resolve with
 * { res, err } once it has either responded or called next().
 */
async function invoke(handler, req = {}) {
  const res = mockRes();
  let err;
  let nextCalled = false;
  await handler(
    { body: {}, params: {}, query: {}, headers: {}, get: () => undefined, app: { get: () => undefined }, ...req },
    res,
    (e) => {
      nextCalled = true;
      err = e;
    }
  );
  return { res, err, nextCalled };
}

/**
 * Run an express-validator array (the trailing `validate` included) against
 * a request body and return { ok, status, errors }.
 */
async function runValidators(chains, { body = {}, query: q = {}, params = {} } = {}) {
  const req = { body, query: q, params, headers: {} };
  const res = mockRes();
  let ok = false;
  for (const mw of chains) {
    let proceeded = false;
    // validation chains expose .run(); the final `validate` is plain middleware
    if (typeof mw.run === 'function') {
      await mw.run(req);
      proceeded = true;
    } else {
      await mw(req, res, () => {
        proceeded = true;
      });
    }
    if (!proceeded) break;
    if (mw === chains[chains.length - 1]) ok = true;
  }
  return {
    ok,
    status: res.statusCode,
    errors: res.body?.errors || [],
    fields: (res.body?.errors || []).map((e) => e.field),
    messages: (res.body?.errors || []).map((e) => e.message),
    req,
  };
}

module.exports = { config, stub, restoreAll, spy, query, mockRes, invoke, runValidators };
