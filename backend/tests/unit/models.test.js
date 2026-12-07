/**
 * Unit tests — models/User.js, models/PendingUser.js, models/Meeting.js
 * Schema validation is checked with validateSync(); hooks are run directly.
 * No database connection is used.
 */
require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const User = require('../../models/User');
const PendingUser = require('../../models/PendingUser');
const Meeting = require('../../models/Meeting');

const errorsOf = (doc) => Object.keys(doc.validateSync()?.errors || {});

/** Run the User pre('save') hooks without a database. */
async function runPreSave(doc) {
  // Only the project's own password hook — not Mongoose's internal ones.
  const hooks = (User.schema.s.hooks._pres.get('save') || []).filter(({ fn }) =>
    String(fn).includes('passwordAlreadyHashed')
  );
  assert.equal(hooks.length, 1, 'password hashing hook is registered');
  for (const { fn } of hooks) {
    await new Promise((resolve, reject) => {
      const maybe = fn.call(doc, (err) => (err ? reject(err) : resolve()));
      if (maybe && typeof maybe.then === 'function') maybe.then(resolve, reject);
    });
  }
}

// ============================================================
describe('User model', () => {
  const valid = { fullName: 'Usman Hassan', email: 'usman@test.invalid', password: 'StrongPass1!' };

  test('TC-MD-01 a complete user is valid and gets default preferences en/en', () => {
    const u = new User(valid);
    assert.deepEqual(errorsOf(u), []);
    assert.equal(u.preferences.spokenLanguage, 'en');
    assert.equal(u.preferences.listeningLanguage, 'en');
    assert.equal(u.authProvider, 'local');
  });

  test('TC-MD-02 full name and email are required', () => {
    const errs = errorsOf(new User({ password: 'x'.repeat(8) }));
    assert.ok(errs.includes('fullName'));
    assert.ok(errs.includes('email'));
  });

  test('TC-MD-03 the email is stored lower-case and trimmed, and must look like an email', () => {
    const u = new User({ ...valid, email: '  USMAN@Test.Invalid ' });
    assert.equal(u.email, 'usman@test.invalid');
    assert.ok(errorsOf(new User({ ...valid, email: 'not-an-email' })).includes('email'));
  });

  test('TC-MD-04 a password is required for local accounts but not for Google accounts', () => {
    assert.ok(errorsOf(new User({ fullName: 'A B', email: 'a@test.invalid' })).includes('password'));
    assert.deepEqual(errorsOf(new User({ fullName: 'A B', email: 'a@test.invalid', googleId: 'g1' })), []);
  });

  test('TC-MD-05 authProvider only accepts local or google', () => {
    assert.ok(errorsOf(new User({ ...valid, authProvider: 'facebook' })).includes('authProvider'));
  });

  test('TC-MD-06 phone numbers with letters are rejected', () => {
    assert.ok(errorsOf(new User({ ...valid, phoneNumber: 'abc' })).includes('phoneNumber'));
  });

  test('TC-MD-07 the password field is never selected by default', () => {
    assert.equal(User.schema.path('password').options.select, false);
    assert.equal(User.schema.path('resetPasswordToken').options.select, false);
  });

  test('TC-MD-08 saving hashes the password with bcrypt', async () => {
    const u = new User(valid);
    await runPreSave(u);
    assert.notEqual(u.password, 'StrongPass1!');
    assert.equal(await bcrypt.compare('StrongPass1!', u.password), true);
  });

  test('TC-MD-09 an already-hashed password (OTP promotion) is not hashed twice', async () => {
    const hash = await bcrypt.hash('StrongPass1!', 4);
    const u = new User({ ...valid, password: hash });
    u.$locals.passwordAlreadyHashed = true;
    await runPreSave(u);
    assert.equal(u.password, hash);
  });

  test('TC-MD-10 changing the password on an existing user stamps passwordChangedAt', async () => {
    const u = new User(valid);
    u.isNew = false;
    u.password = 'Another1!';
    await runPreSave(u);
    assert.ok(u.passwordChangedAt instanceof Date);
  });

  test('TC-MD-11 comparePassword is true only for the right password', async () => {
    const u = new User({ ...valid, password: await bcrypt.hash('Right1!x', 4) });
    assert.equal(await u.comparePassword('Right1!x'), true);
    assert.equal(await u.comparePassword('Wrong1!x'), false);
    assert.equal(await u.comparePassword(''), false);
    assert.equal(await new User({ fullName: 'G', email: 'g@test.invalid', googleId: 'g' }).comparePassword('x'), false);
  });

  test('TC-MD-12 passwordChangedAfter invalidates tokens issued before the change', () => {
    const u = new User(valid);
    assert.equal(u.passwordChangedAfter(1), false);
    u.passwordChangedAt = new Date(2_000_000 * 1000);
    assert.equal(u.passwordChangedAfter(1_999_999), true);
    assert.equal(u.passwordChangedAfter(2_000_001), false);
  });

  test('TC-MD-13 toSanitizedJSON / toJSON never include password or reset token', () => {
    const u = new User({ ...valid, resetPasswordToken: 'h', resetPasswordExpire: new Date() });
    for (const obj of [u.toSanitizedJSON(), u.toJSON()]) {
      assert.equal('password' in obj, false);
      assert.equal('resetPasswordToken' in obj, false);
      assert.equal('resetPasswordExpire' in obj, false);
      assert.equal('__v' in obj, false);
    }
  });
});

// ============================================================
describe('PendingUser model', () => {
  test('TC-MD-14 pending sign-ups expire automatically after 10 minutes (TTL index)', () => {
    assert.equal(PendingUser.schema.path('createdAt').options.expires, 600);
  });

  test('TC-MD-15 name, email, hashed password and OTP hash are all required', () => {
    const errs = Object.keys(new PendingUser({}).validateSync().errors);
    for (const f of ['fullName', 'email', 'password', 'otpHash']) assert.ok(errs.includes(f), f);
  });
});

// ============================================================
describe('Meeting model', () => {
  const hostId = new mongoose.Types.ObjectId();
  const base = { meetingId: 'abc-defg-hij', roomName: 'abc-defg-hij', hostId };

  test('TC-MD-16 a minimal meeting is valid with the documented defaults', () => {
    const m = new Meeting(base);
    assert.deepEqual(errorsOf(m), []);
    assert.equal(m.status, 'CREATED');
    assert.equal(m.title, 'Untitled meeting');
    assert.equal(m.durationMinutes, 60);
    assert.equal(m.joinWindowMinutes, 15);
    assert.equal(m.settings.locked, false);
    assert.equal(m.recording.status, 'NOT_CONFIGURED');
  });

  test('TC-MD-17 the meeting id must match abc-defg-hij', () => {
    assert.ok(errorsOf(new Meeting({ ...base, meetingId: 'ABC-1234-xyz' })).includes('meetingId'));
  });

  test('TC-MD-18 status, endedReason and recording status only accept known values', () => {
    assert.ok(errorsOf(new Meeting({ ...base, status: 'PAUSED' })).includes('status'));
    assert.ok(errorsOf(new Meeting({ ...base, endedReason: 'BORED' })).includes('endedReason'));
    assert.ok(errorsOf(new Meeting({ ...base, recording: { status: 'MAYBE' } })).includes('recording.status'));
  });

  test('TC-MD-19 title ≤ 100, duration 1–1440, reminder minutes 0–10080 are enforced', () => {
    assert.ok(errorsOf(new Meeting({ ...base, title: 'x'.repeat(101) })).includes('title'));
    assert.ok(errorsOf(new Meeting({ ...base, durationMinutes: 0 })).includes('durationMinutes'));
    assert.ok(errorsOf(new Meeting({ ...base, durationMinutes: 1441 })).includes('durationMinutes'));
    assert.ok(errorsOf(new Meeting({ ...base, reminders: [{ minutesBefore: 10081 }] })).includes('reminders.0.minutesBefore'));
  });

  test('TC-MD-20 invitee emails are stored lower-case with status INVITED', () => {
    const m = new Meeting({ ...base, invitees: [{ email: 'Guest@Test.Invalid' }] });
    assert.equal(m.invitees[0].email, 'guest@test.invalid');
    assert.equal(m.invitees[0].status, 'INVITED');
  });

  test('TC-MD-21 isHostUser works with a raw id or a populated host', () => {
    const m = new Meeting(base);
    assert.equal(m.isHostUser(hostId), true);
    assert.equal(m.isHostUser(String(hostId)), true);
    assert.equal(m.isHostUser(new mongoose.Types.ObjectId()), false);
  });

  test('TC-MD-22 isBanned checks the ban list', () => {
    const banned = new mongoose.Types.ObjectId();
    const m = new Meeting({ ...base, bannedUserIds: [banned] });
    assert.equal(m.isBanned(banned), true);
    assert.equal(m.isBanned(String(banned)), true);
    assert.equal(m.isBanned(hostId), false);
  });

  test('TC-MD-23 isInvitee matches by account id or by case-insensitive email', () => {
    const uid = new mongoose.Types.ObjectId();
    const m = new Meeting({ ...base, invitees: [{ userId: uid }, { email: 'b@test.invalid' }] });
    assert.equal(m.isInvitee({ _id: uid }), true);
    assert.equal(m.isInvitee({ _id: new mongoose.Types.ObjectId(), email: 'B@Test.Invalid' }), true);
    assert.equal(m.isInvitee({ _id: new mongoose.Types.ObjectId(), email: 'c@test.invalid' }), false);
  });

  test('TC-MD-24 the indexes needed by dashboard and scheduler queries exist', () => {
    const fields = Meeting.schema.indexes().map(([f]) => Object.keys(f).join(','));
    for (const want of ['hostId,createdAt', 'participants.userId,createdAt', 'invitees.email,scheduledFor', 'status,scheduledFor']) {
      assert.ok(fields.includes(want), want);
    }
  });
});
