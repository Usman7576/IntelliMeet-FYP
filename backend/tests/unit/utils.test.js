/**
 * Unit tests — utils/ (ApiError, apiResponse, jwt) and config/languages.js
 */
const { config, mockRes } = require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const jsonwebtoken = require('jsonwebtoken');

const ApiError = require('../../utils/ApiError');
const { sendSuccess, sendError } = require('../../utils/apiResponse');
const { generateToken, verifyToken } = require('../../utils/jwt');
const { LANGUAGES, SUPPORTED_CODES, getLanguage, isSupported } = require('../../config/languages');

describe('ApiError', () => {
  test('TC-UT-01 ApiError.of sets status, code, message and errors', () => {
    const e = ApiError.of(404, 'MEETING_NOT_FOUND', 'Not here', [{ field: 'x', message: 'y' }]);
    assert.ok(e instanceof Error);
    assert.equal(e.statusCode, 404);
    assert.equal(e.code, 'MEETING_NOT_FOUND');
    assert.equal(e.message, 'Not here');
    assert.equal(e.errors.length, 1);
    assert.equal(e.isOperational, true);
  });

  test('TC-UT-02 4xx errors are "fail", 5xx errors are "error"', () => {
    assert.equal(ApiError.badRequest().status, 'fail');
    assert.equal(ApiError.internal().status, 'error');
  });

  test('TC-UT-03 every factory produces the right HTTP status', () => {
    assert.equal(ApiError.badRequest().statusCode, 400);
    assert.equal(ApiError.unauthorized().statusCode, 401);
    assert.equal(ApiError.forbidden().statusCode, 403);
    assert.equal(ApiError.notFound().statusCode, 404);
    assert.equal(ApiError.conflict().statusCode, 409);
    assert.equal(ApiError.unprocessable().statusCode, 422);
    assert.equal(ApiError.tooManyRequests().statusCode, 429);
    assert.equal(ApiError.internal().statusCode, 500);
  });
});

describe('apiResponse', () => {
  test('TC-UT-04 sendSuccess returns {success:true, message, timestamp, data}', () => {
    const res = mockRes();
    sendSuccess(res, 201, 'Created', { id: 1 });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Created');
    assert.deepEqual(res.body.data, { id: 1 });
    assert.ok(!Number.isNaN(Date.parse(res.body.timestamp)));
  });

  test('TC-UT-05 sendSuccess omits data when there is none', () => {
    const res = mockRes();
    sendSuccess(res, 200, 'OK');
    assert.equal('data' in res.body, false);
  });

  test('TC-UT-06 sendError includes code and errors only when present', () => {
    const plain = mockRes();
    sendError(plain, 400, 'Bad');
    assert.equal(plain.body.success, false);
    assert.equal('code' in plain.body, false);
    assert.equal('errors' in plain.body, false);

    const full = mockRes();
    sendError(full, 422, 'Invalid', [{ field: 'a', message: 'b' }], 'VALIDATION_FAILED');
    assert.equal(full.body.code, 'VALIDATION_FAILED');
    assert.equal(full.body.errors.length, 1);
  });
});

describe('JWT utilities', () => {
  test('TC-UT-07 generateToken produces a token verifyToken accepts, carrying the user id', () => {
    const token = generateToken('507f1f77bcf86cd799439011');
    const decoded = verifyToken(token);
    assert.equal(decoded.id, '507f1f77bcf86cd799439011');
    assert.ok(decoded.exp > decoded.iat);
  });

  test('TC-UT-08 the token expires according to JWT_EXPIRES_IN', () => {
    const decoded = jsonwebtoken.decode(generateToken('x'));
    const expected = jsonwebtoken.decode(
      jsonwebtoken.sign({}, 's', { expiresIn: config.JWT_EXPIRES_IN })
    );
    assert.equal(decoded.exp - decoded.iat, expected.exp - expected.iat);
  });

  test('TC-UT-09 verifyToken rejects an expired token with 401 and an "expired" message', () => {
    const expired = jsonwebtoken.sign({ id: 'x' }, config.JWT_SECRET, { expiresIn: -1 });
    assert.throws(() => verifyToken(expired), (e) => e.statusCode === 401 && /expired/.test(e.message));
  });

  test('TC-UT-10 verifyToken rejects a tampered or foreign token with 401', () => {
    const foreign = jsonwebtoken.sign({ id: 'x' }, 'other-secret');
    assert.throws(() => verifyToken(foreign), (e) => e.statusCode === 401 && e.code === 'TOKEN_INVALID');
    const token = generateToken('x');
    const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
    assert.throws(() => verifyToken(tampered), (e) => e.statusCode === 401);
  });
});

describe('Language table (config/languages.js)', () => {
  test('TC-UT-11 exactly the eight supported languages are listed', () => {
    assert.deepEqual(SUPPORTED_CODES, ['en', 'ur', 'ar', 'fr', 'es', 'de', 'zh', 'hi']);
  });

  test('TC-UT-12 AWS capabilities are defined, with Urdu text-only', () => {
    for (const l of LANGUAGES) {
      assert.ok(l.translator, l.code);
      if (l.code === 'ur') {
        assert.equal(l.speech, null);
        assert.equal(l.voice, null);
      } else {
        assert.match(l.speech, /^[a-z]{2}-[A-Z]{2}$/, l.code);
        assert.ok(l.voice, l.code);
        assert.ok(['standard', 'neural'].includes(l.voiceEngine), l.code);
      }
    }
  });

  test('TC-UT-13 Urdu and Arabic are right-to-left, the rest are not', () => {
    const rtl = LANGUAGES.filter((l) => l.rtl).map((l) => l.code);
    assert.deepEqual(rtl.sort(), ['ar', 'ur']);
  });

  test('TC-UT-14 Chinese maps to the AWS Translate code zh', () => {
    assert.equal(getLanguage('zh').translator, 'zh');
  });

  test('TC-UT-15 lookups are case- and space-insensitive and reject junk', () => {
    assert.equal(getLanguage(' EN ').code, 'en');
    assert.equal(getLanguage('xx'), null);
    assert.equal(getLanguage(null), null);
    assert.equal(getLanguage(42), null);
    assert.equal(isSupported('ur'), true);
    assert.equal(isSupported('klingon'), false);
  });
});
