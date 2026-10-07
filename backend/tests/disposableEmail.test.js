const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { isDisposableEmail, isListedDisposable, _liveCache } = require('../utils/disposableEmail');

test.before(async () => {
  await h.startServer();
});
test.after(async () => {
  await h.cleanupFixtures();
  await h.stopServer();
});

/** Replace global fetch with a fake live-check service for one test. */
function fakeLiveService(disposableDomains, { fail = false } = {}) {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    // Only the live-check service is faked; the test's own API calls pass through.
    if (!String(url).includes('disposable.debounce.io')) return realFetch(url, opts);
    calls.push(String(url));
    if (fail) throw new Error('network down');
    const email = decodeURIComponent(String(url).split('email=')[1]);
    const domain = email.split('@')[1];
    return { ok: true, json: async () => ({ disposable: String(disposableDomains.includes(domain)) }) };
  };
  process.env.DISPOSABLE_EMAIL_LIVE_CHECK = 'true';
  _liveCache.clear();
  return {
    calls,
    restore() {
      global.fetch = realFetch;
      delete process.env.DISPOSABLE_EMAIL_LIVE_CHECK;
      _liveCache.clear();
    },
  };
}

test('offline lists catch known temporary inbox domains, not real providers', () => {
  for (const email of [
    'a@mailinator.com',
    'b@yopmail.com',
    'c@10minutemail.com',
    'd@guerrillamail.com',
    'e@temp-mail.org',
    'f@tempmail.com',
    'g@SUB.Mailinator.com',
    'beleris467@meinvr.com',
  ]) {
    assert.equal(isListedDisposable(email), true, email);
  }
  for (const email of ['sohaib@gmail.com', 'x@outlook.com', 'student@nu.edu.pk', 'a@yahoo.com', 'abc@xyz.com']) {
    assert.equal(isListedDisposable(email), false, email);
  }
  for (const junk of [undefined, null, 42, '', 'no-at-sign', '@nodomain']) {
    assert.equal(isListedDisposable(junk), false);
  }
});

test('the live check catches rotating domains no list knows, sending only the domain', async () => {
  const live = fakeLiveService(['fresh-temp-domain.net']);
  try {
    assert.equal(await isDisposableEmail('real.person.name@fresh-temp-domain.net'), true);
    assert.equal(await isDisposableEmail('someone@legit-company.com'), false);
    assert.ok(live.calls.every((u) => !u.includes('real.person.name')), 'the real local part is never sent');
    // Cached: a second check of the same domain does not call out again.
    const before = live.calls.length;
    await isDisposableEmail('other@fresh-temp-domain.net');
    assert.equal(live.calls.length, before);
    // Listed domains never need the network.
    await isDisposableEmail('x@mailinator.com');
    assert.equal(live.calls.length, before);
  } finally {
    live.restore();
  }
});

test('if the live service is down, sign-up is not blocked (fails open)', async () => {
  const live = fakeLiveService([], { fail: true });
  try {
    assert.equal(await isDisposableEmail('someone@unknown-but-real.org'), false);
  } finally {
    live.restore();
  }
});

test('registering with a temporary email is refused before any code is sent', async () => {
  const PendingUser = require('../models/PendingUser');
  const email = `qa-${process.pid}@mailinator.com`;
  const res = await h.api('/api/auth/register', {
    method: 'POST',
    body: { fullName: 'Temp Mail', email, password: 'TestPass1!' },
  });
  assert.equal(res.status, 422);
  const emailError = res.body.errors.find((e) => e.field === 'email');
  assert.match(emailError.message, /disposable/i);
  assert.equal(await PendingUser.countDocuments({ email }), 0, 'nothing is stored for the throwaway address');
});

test('registration also refuses a domain only the live check knows', async () => {
  const live = fakeLiveService(['rotating-temp.io']);
  try {
    const res = await h.api('/api/auth/register', {
      method: 'POST',
      body: { fullName: 'Rotating Temp', email: `qa-${process.pid}@rotating-temp.io`, password: 'TestPass1!' },
    });
    assert.equal(res.status, 422);
    assert.ok(res.body.errors.some((e) => e.field === 'email' && /disposable/i.test(e.message)));
  } finally {
    live.restore();
  }
});

test('changing a profile email to a temporary one is refused', async () => {
  const { token } = await h.makeUser();
  const res = await h.api('/api/users/profile', {
    method: 'PUT',
    token,
    body: { email: 'switch@yopmail.com', currentPassword: 'TestPass1!' },
  });
  assert.equal(res.status, 422);
  assert.ok(res.body.errors.some((e) => e.field === 'email' && /disposable/i.test(e.message)));
});

test('sendOtpEmail itself refuses a temporary inbox without contacting SMTP', async () => {
  const { sendOtpEmail } = require('../utils/email');
  await assert.rejects(() => sendOtpEmail('late@guerrillamail.com', '123456'), (err) => err.code === 'DISPOSABLE_EMAIL');
});
