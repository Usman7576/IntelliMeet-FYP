/**
 * Unit tests — utils/trustProxy.js and the app's "trust proxy" setting.
 * Behind Nginx, every user must get their own rate-limit bucket.
 */
const { config } = require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const rateLimit = require('express-rate-limit');

const { parseTrustProxy } = require('../../utils/trustProxy');

/** GET / on a throwaway app, from 127.0.0.1, like Nginx forwarding a request. */
const request = (app, headers = {}) =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const req = http.get(
        { host: '127.0.0.1', port: server.address().port, path: '/', headers },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, body });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
    });
  });

describe('Parsing TRUST_PROXY', () => {
  test('TC-TP-01 unset means loopback in production and off elsewhere', () => {
    assert.equal(parseTrustProxy(undefined, 'production'), 'loopback');
    assert.equal(parseTrustProxy('', 'production'), 'loopback');
    assert.equal(parseTrustProxy(undefined, 'development'), false);
    assert.equal(parseTrustProxy(undefined, 'test'), false);
  });

  test('TC-TP-02 booleans, hop counts and address lists are understood', () => {
    assert.equal(parseTrustProxy('false', 'production'), false);
    assert.equal(parseTrustProxy('true', 'development'), true);
    assert.equal(parseTrustProxy('2', 'production'), 2);
    assert.equal(parseTrustProxy(' loopback, uniquelocal ', 'production'), 'loopback, uniquelocal');
  });

  test('TC-TP-03 the app applies the configured value', () => {
    const app = require('../../app');
    assert.equal(app.get('trust proxy'), config.TRUST_PROXY);
  });
});

describe('Rate limiting behind Nginx', () => {
  const limitedApp = (trust) => {
    const app = express();
    app.set('trust proxy', trust);
    app.use(rateLimit({ windowMs: 60_000, max: 1, standardHeaders: false, legacyHeaders: false, validate: false }));
    app.get('/', (req, res) => res.send(req.ip));
    return app;
  };

  test('TC-TP-04 trusting loopback gives each client its own bucket', async () => {
    const app = limitedApp('loopback');
    const a = await request(app, { 'X-Forwarded-For': '203.0.113.10' });
    const b = await request(app, { 'X-Forwarded-For': '198.51.100.20' });
    assert.equal(a.body, '203.0.113.10');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200, 'a second user is not blocked by the first');
    const again = await request(app, { 'X-Forwarded-For': '203.0.113.10' });
    assert.equal(again.status, 429, 'the same user is still limited');
  });

  test('TC-TP-05 without trust, everyone behind the proxy shares one bucket', async () => {
    const app = limitedApp(false);
    await request(app, { 'X-Forwarded-For': '203.0.113.10' });
    const b = await request(app, { 'X-Forwarded-For': '198.51.100.20' });
    assert.equal(b.status, 429);
  });
});
