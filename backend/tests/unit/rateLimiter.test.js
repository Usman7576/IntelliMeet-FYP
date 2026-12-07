/**
 * Unit tests — middleware/rateLimiter.js
 * Each limiter is mounted on a tiny throwaway Express app (no database).
 */
require('./_setup');
const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function mount(limiter, { userId } = {}) {
  // Fresh module copy so every test starts with empty counters.
  delete require.cache[require.resolve('../../middleware/rateLimiter')];
  const limiters = require('../../middleware/rateLimiter');
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers['x-user']) req.user = { _id: req.headers['x-user'] };
    else if (userId) req.user = { _id: userId };
    next();
  });
  app.use(limiters[limiter]);
  app.all('/', (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return (headers = {}) => fetch(url, { headers });
}

async function hit(call, times, headers) {
  let last;
  for (let i = 0; i < times; i++) last = await call(headers);
  return last;
}

describe('Rate limiters', () => {
  test('TC-RL-01 authLimiter allows 10 login attempts per 15 min, then 429 RATE_LIMITED', async () => {
    const call = await mount('authLimiter');
    const tenth = await hit(call, 10);
    assert.equal(tenth.status, 200);
    const eleventh = await call();
    assert.equal(eleventh.status, 429);
    const body = await eleventh.json();
    assert.equal(body.code, 'RATE_LIMITED');
    assert.match(body.message, /15 minutes/);
  });

  test('TC-RL-02 limiters send standard RateLimit headers', async () => {
    const call = await mount('authLimiter');
    const res = await call();
    assert.ok(res.headers.get('ratelimit-limit') || res.headers.get('ratelimit'));
  });

  test('TC-RL-03 tokenLimiter allows 30 join attempts per user per 5 min', async () => {
    const call = await mount('tokenLimiter');
    const h = { 'x-user': 'user-a' };
    assert.equal((await hit(call, 30, h)).status, 200);
    const blocked = await call(h);
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).message, /join attempts/);
  });

  test('TC-RL-04 tokenLimiter counts each user separately (keyed by user id, not IP)', async () => {
    const call = await mount('tokenLimiter');
    await hit(call, 31, { 'x-user': 'user-a' });
    assert.equal((await call({ 'x-user': 'user-b' })).status, 200);
  });

  test('TC-RL-05 translationLimiter allows 120 translations per user per minute', async () => {
    const call = await mount('translationLimiter');
    const h = { 'x-user': 'speaker' };
    assert.equal((await hit(call, 120, h)).status, 200);
    const blocked = await call(h);
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).message, /slow down/);
  });

  test('TC-RL-06 generalLimiter allows 600 requests per 15 min', async () => {
    const call = await mount('generalLimiter');
    assert.equal((await hit(call, 600)).status, 200);
    assert.equal((await call()).status, 429);
  });
});
