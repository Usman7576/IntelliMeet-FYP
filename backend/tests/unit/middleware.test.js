/**
 * Unit tests — middleware/
 * authMiddleware (protect), meetingAuth, sanitize, errorHandler.
 */
const { config, stub, restoreAll, query, invoke, mockRes } = require('./_setup');
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const User = require('../../models/User');
const Meeting = require('../../models/Meeting');
const meetingService = require('../../services/meetingService');
const { protect } = require('../../middleware/authMiddleware');
const {
  meetingIdParam,
  loadMeeting,
  requireHost,
  participantIdentityParam,
} = require('../../middleware/meetingAuth');
const sanitize = require('../../middleware/sanitize');
const errorHandler = require('../../middleware/errorHandler');
const ApiError = require('../../utils/ApiError');

afterEach(restoreAll);

const userId = new mongoose.Types.ObjectId();
const sign = (payload, opts = {}) => jwt.sign(payload, config.JWT_SECRET, { expiresIn: '1h', ...opts });
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });
const fakeUser = (extra = {}) => ({
  _id: userId,
  fullName: 'Test',
  passwordChangedAfter: () => false,
  ...extra,
});

// ============================================================
describe('protect (JWT authentication middleware)', () => {
  test('TC-MW-01 rejects a request with no Authorization header (401 TOKEN_INVALID)', async () => {
    const { err } = await invoke(protect, { headers: {} });
    assert.equal(err.statusCode, 401);
    assert.equal(err.code, 'TOKEN_INVALID');
  });

  test('TC-MW-02 rejects a header that is not a Bearer token', async () => {
    const { err } = await invoke(protect, { headers: { authorization: `Basic ${sign({ id: userId })}` } });
    assert.equal(err.statusCode, 401);
  });

  test('TC-MW-03 rejects a garbage token', async () => {
    const { err } = await invoke(protect, bearer('not.a.jwt'));
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /Invalid token/);
  });

  test('TC-MW-04 rejects a token signed with another secret', async () => {
    const forged = jwt.sign({ id: String(userId) }, 'attacker-secret');
    const { err } = await invoke(protect, bearer(forged));
    assert.equal(err.statusCode, 401);
  });

  test('TC-MW-05 rejects an expired token with an "expired" message', async () => {
    const expired = sign({ id: String(userId) }, { expiresIn: -10 });
    const { err } = await invoke(protect, bearer(expired));
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /expired/);
  });

  test('TC-MW-06 rejects a valid token whose user was deleted', async () => {
    stub(User, 'findById', () => query(null));
    const { err } = await invoke(protect, bearer(sign({ id: String(userId) })));
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /no longer exists/);
  });

  test('TC-MW-07 rejects a token issued before the password was changed', async () => {
    stub(User, 'findById', () => query(fakeUser({ passwordChangedAfter: () => true })));
    const { err } = await invoke(protect, bearer(sign({ id: String(userId) })));
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /Password was recently changed/);
  });

  test('TC-MW-08 accepts a valid token and attaches req.user', async () => {
    const user = fakeUser();
    stub(User, 'findById', (id) => {
      assert.equal(String(id), String(userId));
      return query(user);
    });
    const req = { ...bearer(sign({ id: String(userId) })) };
    const res = mockRes();
    let nextArg = 'not-called';
    await protect(req, res, (e) => {
      nextArg = e;
    });
    assert.equal(nextArg, undefined);
    assert.equal(req.user, user);
  });
});

// ============================================================
describe('meetingAuth middleware', () => {
  test('TC-MW-09 meetingIdParam normalises a messy code into abc-defg-hij form', async () => {
    const req = { params: { meetingId: ' ABC DEFG HIJ ' } };
    let err = 'none';
    meetingIdParam(req, {}, (e) => (err = e));
    assert.equal(err, undefined);
    assert.equal(req.params.meetingId, 'abc-defg-hij');
  });

  test('TC-MW-10 meetingIdParam extracts the code from a pasted link', async () => {
    const req = { params: { meetingId: 'https://intellimeet.app/meet/abc-defg-hij?x=1' } };
    meetingIdParam(req, {}, () => {});
    assert.equal(req.params.meetingId, 'abc-defg-hij');
  });

  test('TC-MW-11 meetingIdParam rejects a malformed code with 400 INVALID_MEETING_ID', async () => {
    let err;
    meetingIdParam({ params: { meetingId: 'random123' } }, {}, (e) => (err = e));
    assert.equal(err.statusCode, 400);
    assert.equal(err.code, 'INVALID_MEETING_ID');
  });

  test('TC-MW-12 loadMeeting attaches the meeting when it exists', async () => {
    const meeting = { meetingId: 'abc-defg-hij' };
    stub(meetingService, 'findByMeetingId', async () => meeting);
    const req = { params: { meetingId: 'abc-defg-hij' } };
    let err = 'none';
    await loadMeeting(req, {}, (e) => (err = e));
    assert.equal(err, undefined);
    assert.equal(req.meeting, meeting);
  });

  test('TC-MW-13 loadMeeting returns 404 MEETING_NOT_FOUND for an unknown code', async () => {
    stub(meetingService, 'findByMeetingId', async () => null);
    let err;
    await loadMeeting({ params: { meetingId: 'abc-defg-hij' } }, {}, (e) => (err = e));
    assert.equal(err.statusCode, 404);
    assert.equal(err.code, 'MEETING_NOT_FOUND');
  });

  test('TC-MW-14 loadMeeting forwards a database error', async () => {
    stub(meetingService, 'findByMeetingId', async () => {
      throw new Error('db down');
    });
    let err;
    await loadMeeting({ params: { meetingId: 'abc-defg-hij' } }, {}, (e) => (err = e));
    assert.equal(err.message, 'db down');
  });

  test('TC-MW-15 requireHost lets the host through', () => {
    const meeting = new Meeting({ hostId: userId, meetingId: 'abc-defg-hij', roomName: 'abc-defg-hij' });
    let err = 'none';
    requireHost({ meeting, user: { _id: userId } }, {}, (e) => (err = e));
    assert.equal(err, undefined);
  });

  test('TC-MW-16 requireHost refuses a non-host with 403 NOT_HOST', () => {
    const meeting = new Meeting({ hostId: userId, meetingId: 'abc-defg-hij', roomName: 'abc-defg-hij' });
    let err;
    requireHost({ meeting, user: { _id: new mongoose.Types.ObjectId() } }, {}, (e) => (err = e));
    assert.equal(err.statusCode, 403);
    assert.equal(err.code, 'NOT_HOST');
  });

  test('TC-MW-17 requireHost refuses when there is no meeting or user on the request', () => {
    let err;
    requireHost({}, {}, (e) => (err = e));
    assert.equal(err.code, 'NOT_HOST');
  });

  test('TC-MW-18 participantIdentityParam accepts an ObjectId and rejects anything else', () => {
    let ok = 'none';
    participantIdentityParam({ params: { identity: String(userId) } }, {}, (e) => (ok = e));
    assert.equal(ok, undefined);
    let bad;
    participantIdentityParam({ params: { identity: 'robert-tables' } }, {}, (e) => (bad = e));
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.code, 'INVALID_IDENTITY');
  });
});

// ============================================================
describe('sanitize (NoSQL-injection guard)', () => {
  const run = (req) => {
    let called = false;
    sanitize(req, {}, () => (called = true));
    assert.equal(called, true);
    return req;
  };

  test('TC-MW-19 strips top-level $operator keys from the body', () => {
    const req = run({ body: { email: 'a@b.com', $where: 'sleep(1)' }, params: {}, query: {} });
    assert.deepEqual(req.body, { email: 'a@b.com' });
  });

  test('TC-MW-20 strips nested operator objects such as {password: {$ne: null}}', () => {
    const req = run({ body: { password: { $ne: null } }, params: {}, query: {} });
    assert.deepEqual(req.body, { password: {} });
  });

  test('TC-MW-21 strips operators inside arrays', () => {
    const req = run({ body: { list: [{ $gt: 1, ok: 2 }] }, params: {}, query: {} });
    assert.deepEqual(req.body.list, [{ ok: 2 }]);
  });

  test('TC-MW-22 cleans the query string and URL params too', () => {
    const req = run({ body: {}, params: { $x: 1, id: 'a' }, query: { status: 'ACTIVE', $or: [] } });
    assert.deepEqual(req.params, { id: 'a' });
    assert.deepEqual(req.query, { status: 'ACTIVE' });
  });

  test('TC-MW-23 leaves ordinary data untouched, including strings containing "$"', () => {
    const body = { title: 'Costs $100', nested: { a: [1, 2, { b: 'c' }] } };
    const req = run({ body: JSON.parse(JSON.stringify(body)), params: {}, query: {} });
    assert.deepEqual(req.body, body);
  });

  test('TC-MW-24 tolerates null, primitives and very deep nesting without throwing', () => {
    run({ body: null, params: {}, query: {} });
    run({ body: 'text', params: {}, query: {} });
    let deep = { $bad: 1 };
    for (let i = 0; i < 50; i++) deep = { child: deep };
    run({ body: deep, params: {}, query: {} });
  });
});

// ============================================================
describe('errorHandler (central error → JSON response)', () => {
  const handle = (err) => {
    const res = mockRes();
    errorHandler(err, {}, res, () => {});
    return res;
  };

  test('TC-MW-25 an ApiError keeps its status, message and code', () => {
    const res = handle(ApiError.of(423, 'MEETING_LOCKED', 'Locked'));
    assert.equal(res.statusCode, 423);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, 'MEETING_LOCKED');
    assert.equal(res.body.message, 'Locked');
  });

  test('TC-MW-26 a Mongoose CastError becomes 400 INVALID_ID', () => {
    const res = handle({ name: 'CastError', path: '_id', value: 'xyz' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_ID');
  });

  test('TC-MW-27 a duplicate-key error (11000) becomes 409 DUPLICATE_KEY naming the field', () => {
    const res = handle({ code: 11000, keyValue: { email: 'a@b.com' } });
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /email/);
  });

  test('TC-MW-28 a Mongoose ValidationError becomes 422 with per-field errors', () => {
    const res = handle({
      name: 'ValidationError',
      errors: { fullName: { path: 'fullName', message: 'Full name is required' } },
    });
    assert.equal(res.statusCode, 422);
    assert.deepEqual(res.body.errors, [{ field: 'fullName', message: 'Full name is required' }]);
  });

  test('TC-MW-29 JWT errors become 401 TOKEN_INVALID', () => {
    assert.equal(handle({ name: 'JsonWebTokenError' }).body.code, 'TOKEN_INVALID');
    const expired = handle({ name: 'TokenExpiredError' });
    assert.equal(expired.statusCode, 401);
    assert.match(expired.body.message, /expired/);
  });

  test('TC-MW-30 body-parser errors map to 413 / 400 / 415', () => {
    assert.equal(handle({ type: 'entity.too.large' }).statusCode, 413);
    assert.equal(handle({ type: 'entity.parse.failed' }).body.code, 'INVALID_JSON');
    assert.equal(handle({ type: 'encoding.unsupported' }).statusCode, 415);
  });

  test('TC-MW-31 an unexpected error is hidden behind a generic 500', () => {
    const original = console.error;
    console.error = () => {};
    try {
      const res = handle(new Error('secret stack detail'));
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.code, 'INTERNAL_ERROR');
      assert.doesNotMatch(JSON.stringify(res.body), /secret stack detail/);
    } finally {
      console.error = original;
    }
  });

  test('TC-MW-32 development mode includes the stack trace for debugging', () => {
    stub(config, 'NODE_ENV', 'development');
    const original = console.error;
    console.error = () => {};
    try {
      const res = handle(new Error('boom'));
      assert.ok(res.body.errors.some((e) => typeof e.stack === 'string'));
    } finally {
      console.error = original;
    }
  });
});
