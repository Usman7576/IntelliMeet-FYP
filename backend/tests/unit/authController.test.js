/**
 * Unit tests — controllers/authController.js
 * Every business rule of sign-up, OTP verification, login, Google sign-in,
 * password reset, profile, preferences, password change, avatar and deletion.
 * User / PendingUser models, SMTP and Google are stubbed.
 */
const { stub, restoreAll, spy, query, invoke, config } = require('./_setup');
const { describe, test, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { OAuth2Client } = require('google-auth-library');

// Patch mail BEFORE the controller destructures these functions.
const email = require('../../utils/email');
const mail = { otp: [], reset: [], failReset: false };
email.sendOtpEmail = async (to, otp) => mail.otp.push({ to, otp });
email.sendPasswordResetEmail = async (to, url) => {
  if (mail.failReset) throw new Error('SMTP down');
  mail.reset.push({ to, url });
};

const User = require('../../models/User');
const PendingUser = require('../../models/PendingUser');
const { verifyToken } = require('../../utils/jwt');
const auth = require('../../controllers/authController');

beforeEach(() => {
  mail.otp.length = 0;
  mail.reset.length = 0;
  mail.failReset = false;
});
afterEach(restoreAll);

const id = new mongoose.Types.ObjectId();

/** In-memory stand-in for a User document. */
function fakeUser(fields = {}) {
  const u = {
    _id: id,
    fullName: 'Usman Hassan',
    email: 'usman@test.invalid',
    password: null,
    googleId: undefined,
    authProvider: 'local',
    profilePicture: null,
    phoneNumber: null,
    preferences: { spokenLanguage: 'en', listeningLanguage: 'en' },
    ...fields,
  };
  u.save = spy(async () => u);
  u.comparePassword = async (candidate) => !!u.password && bcrypt.compare(candidate, u.password);
  u.toSanitizedJSON = () => {
    const { password, resetPasswordToken, resetPasswordExpire, save, comparePassword, toSanitizedJSON, ...rest } = u;
    return rest;
  };
  return u;
}
const withPassword = async (plain, fields) => fakeUser({ password: await bcrypt.hash(plain, 4), ...fields });

// ============================================================
describe('POST /api/auth/register', () => {
  const body = { fullName: 'Usman Hassan', email: 'Usman@Test.invalid', password: 'StrongPass1!' };

  test('TC-AC-01 an email that already has an account is refused with 409', async () => {
    stub(User, 'findOne', () => query(fakeUser()));
    const { err } = await invoke(auth.register, { body });
    assert.equal(err.statusCode, 409);
    assert.equal(mail.otp.length, 0);
  });
  test('TC-AC-02 a new sign-up is parked as a PendingUser and a 6-digit code is emailed', async () => {
    stub(User, 'findOne', () => query(null));
    const upsert = stub(PendingUser, 'findOneAndUpdate', spy(async () => ({})));
    const { res } = await invoke(auth.register, { body });
    assert.equal(res.statusCode, 201);
    assert.equal(mail.otp.length, 1);
    assert.match(mail.otp[0].otp, /^\d{6}$/);
    const [filter, doc, opts] = upsert.calls[0];
    assert.deepEqual(filter, { email: 'usman@test.invalid' });
    assert.equal(opts.upsert, true);
    assert.equal(await bcrypt.compare('StrongPass1!', doc.password), true, 'password stored hashed');
    assert.equal(await bcrypt.compare(mail.otp[0].otp, doc.otpHash), true, 'OTP stored hashed');
    assert.notEqual(doc.password, 'StrongPass1!');
  });

  test('TC-AC-03 registration does NOT log the user in (no token before verification)', async () => {
    stub(User, 'findOne', () => query(null));
    stub(PendingUser, 'findOneAndUpdate', async () => ({}));
    const { res } = await invoke(auth.register, { body });
    assert.equal(res.body.data.token, undefined);
    assert.equal(res.body.data.user.password, undefined);
  });

  test('TC-AC-04 an email delivery failure is reported, not swallowed', async () => {
    stub(User, 'findOne', () => query(null));
    stub(PendingUser, 'findOneAndUpdate', async () => ({}));
    // make the (stubbed) mailer fail
    const original = mail.otp.push;
    mail.otp.push = () => {
      throw new Error('SMTP down');
    };
    try {
      const { err } = await invoke(auth.register, { body });
      assert.match(err.message, /SMTP down/);
    } finally {
      mail.otp.push = original;
    }
  });
});

// ============================================================
describe('POST /api/auth/verify-otp', () => {
  const pending = async (otp = '123456') => ({
    _id: 'p1',
    fullName: 'Usman Hassan',
    email: 'usman@test.invalid',
    password: await bcrypt.hash('StrongPass1!', 4),
    otpHash: await bcrypt.hash(otp, 4),
  });

  test('TC-AC-05 an already verified email gets "Email is already verified"', async () => {
    stub(PendingUser, 'findOne', async () => null);
    stub(User, 'findOne', () => query(fakeUser()));
    const { err } = await invoke(auth.verifyOtp, { body: { email: 'usman@test.invalid', otp: '123456' } });
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /already verified/);
  });

  test('TC-AC-06 an expired sign-up (pending record gone after 10 min) asks to register again', async () => {
    stub(PendingUser, 'findOne', async () => null);
    stub(User, 'findOne', () => query(null));
    const { err } = await invoke(auth.verifyOtp, { body: { email: 'x@test.invalid', otp: '123456' } });
    assert.match(err.message, /expired or is invalid/);
  });

  test('TC-AC-07 a wrong code is refused with 401, counted, and no account is created', async () => {
    stub(PendingUser, 'findOne', async () => pending('111111'));
    const inc = stub(PendingUser, 'updateOne', spy(async () => ({})));
    const save = stub(User.prototype, 'save', spy(async function () {
      return this;
    }));
    const { err } = await invoke(auth.verifyOtp, { body: { email: 'usman@test.invalid', otp: '999999' } });
    assert.equal(err.statusCode, 401);
    assert.equal(save.calls.length, 0);
    assert.deepEqual(inc.calls[0], [{ _id: 'p1' }, { $inc: { otpAttempts: 1 } }]);
  });

  test('TC-AC-07b the fifth wrong code discards the sign-up (no endless guessing)', async () => {
    const p = { ...(await pending('111111')), otpAttempts: 4 };
    stub(PendingUser, 'findOne', async () => p);
    const del = stub(PendingUser, 'deleteOne', spy(async () => ({})));
    const { err } = await invoke(auth.verifyOtp, { body: { email: 'usman@test.invalid', otp: '999999' } });
    assert.equal(err.statusCode, 429);
    assert.equal(err.code, 'OTP_ATTEMPTS_EXCEEDED');
    assert.deepEqual(del.calls[0], [{ _id: 'p1' }]);
  });

  test('TC-AC-08 the right code creates the user, deletes the pending record and returns a JWT', async () => {
    const p = await pending('123456');
    stub(PendingUser, 'findOne', async () => p);
    const del = stub(PendingUser, 'deleteOne', spy(async () => ({})));
    let saved;
    stub(User.prototype, 'save', async function () {
      saved = this;
      return this;
    });
    const { res } = await invoke(auth.verifyOtp, { body: { email: 'usman@test.invalid', otp: '123456' } });
    assert.equal(res.statusCode, 200);
    assert.equal(saved.email, 'usman@test.invalid');
    assert.equal(saved.password, p.password, 'already-hashed password is not hashed twice');
    assert.equal(saved.$locals.passwordAlreadyHashed, true);
    assert.deepEqual(del.calls[0][0], { _id: 'p1' });
    assert.equal(verifyToken(res.body.data.token).id, String(saved._id));
    assert.equal(res.body.data.user.password, undefined);
  });
});

// ============================================================
describe('POST /api/auth/resend-otp', () => {
  const generic = 'If this email is registered, an OTP will be sent.';

  test('TC-AC-09 a verified account gets the generic reply and no email', async () => {
    stub(User, 'findOne', () => query(fakeUser()));
    const { res } = await invoke(auth.resendOtp, { body: { email: 'usman@test.invalid' } });
    assert.equal(res.body.message, generic);
    assert.equal(mail.otp.length, 0);
  });

  test('TC-AC-10 an unknown email gets the same generic reply (no account enumeration)', async () => {
    stub(User, 'findOne', () => query(null));
    stub(PendingUser, 'findOne', async () => null);
    const { res } = await invoke(auth.resendOtp, { body: { email: 'nobody@test.invalid' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.message, generic);
  });

  test('TC-AC-11 a pending sign-up gets a NEW code and its 10-minute timer is reset', async () => {
    stub(User, 'findOne', () => query(null));
    const p = { email: 'usman@test.invalid', otpHash: 'old', createdAt: new Date(0), save: spy(async () => {}) };
    stub(PendingUser, 'findOne', async () => p);
    await invoke(auth.resendOtp, { body: { email: 'usman@test.invalid' } });
    assert.equal(mail.otp.length, 1);
    assert.equal(await bcrypt.compare(mail.otp[0].otp, p.otpHash), true);
    assert.ok(Date.now() - p.createdAt.getTime() < 5000);
  });
});

// ============================================================
describe('POST /api/auth/login', () => {
  test('TC-AC-12 an unknown email is refused with "Invalid email or password"', async () => {
    stub(User, 'findOne', () => query(null));
    const { err } = await invoke(auth.login, { body: { email: 'x@test.invalid', password: 'Whatever1!' } });
    assert.equal(err.statusCode, 401);
    assert.equal(err.message, 'Invalid email or password');
  });

  test('TC-AC-13 a wrong password gets the IDENTICAL message (no enumeration)', async () => {
    const u = await withPassword('RightPass1!');
    stub(User, 'findOne', () => query(u));
    const { err } = await invoke(auth.login, { body: { email: u.email, password: 'WrongPass1!' } });
    assert.equal(err.message, 'Invalid email or password');
  });

  test('TC-AC-14 a Google-only account (no password) cannot log in with a password', async () => {
    stub(User, 'findOne', () => query(fakeUser({ googleId: 'g1', password: undefined })));
    const { err } = await invoke(auth.login, { body: { email: 'usman@test.invalid', password: 'Anything1!' } });
    assert.equal(err.statusCode, 401);
  });

  test('TC-AC-15 the right password returns a JWT, the user without password, and stamps lastLoginAt', async () => {
    const u = await withPassword('RightPass1!');
    stub(User, 'findOne', () => query(u));
    const { res } = await invoke(auth.login, { body: { email: 'USMAN@test.invalid', password: 'RightPass1!' } });
    assert.equal(res.statusCode, 200);
    assert.equal(verifyToken(res.body.data.token).id, String(id));
    assert.equal(res.body.data.user.password, undefined);
    assert.ok(u.lastLoginAt instanceof Date);
  });
});

// ============================================================
describe('POST /api/auth/google', () => {
  const googleSays = (payload) =>
    stub(OAuth2Client.prototype, 'verifyIdToken', async () => ({ getPayload: () => payload }));
  const payload = {
    email: 'Usman@gmail.com',
    name: 'Usman Hassan',
    sub: 'google-123',
    picture: 'https://lh3.googleusercontent.com/a/photo',
    email_verified: true,
  };

  test('TC-AC-16 a forged / expired Google token is refused with 401', async () => {
    stub(OAuth2Client.prototype, 'verifyIdToken', async () => {
      throw new Error('Wrong recipient');
    });
    const { err } = await invoke(auth.googleAuth, { body: { token: 'bad' } });
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /Invalid Google ID token/);
  });

  test('TC-AC-17 a Google account with an UNVERIFIED email is refused (account-takeover guard)', async () => {
    googleSays({ ...payload, email_verified: false });
    const { err } = await invoke(auth.googleAuth, { body: { token: 't' } });
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /not verified/);
  });

  test('TC-AC-18 a first-time Google user gets a new account with their name and photo', async () => {
    googleSays(payload);
    stub(User, 'findOne', () => query(null));
    const created = fakeUser({ email: 'usman@gmail.com', googleId: 'google-123' });
    const create = stub(User, 'create', spy(async () => created));
    const { res } = await invoke(auth.googleAuth, { body: { token: 't' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(create.calls[0][0], {
      fullName: 'Usman Hassan',
      email: 'usman@gmail.com',
      googleId: 'google-123',
      authProvider: 'google',
      profilePicture: payload.picture,
    });
    assert.ok(verifyToken(res.body.data.token));
  });

  test('TC-AC-19 an existing email account is linked to Google and gets the Google photo', async () => {
    googleSays(payload);
    const existing = fakeUser({ email: 'usman@gmail.com' });
    stub(User, 'findOne', () => query(existing));
    await invoke(auth.googleAuth, { body: { token: 't' } });
    assert.equal(existing.googleId, 'google-123');
    assert.equal(existing.authProvider, 'google');
    assert.equal(existing.profilePicture, payload.picture);
    assert.ok(existing.lastLoginAt instanceof Date);
  });

  test('TC-AC-20 a photo the user removed on purpose is not put back by Google', async () => {
    googleSays(payload);
    const existing = fakeUser({ googleId: 'google-123', profilePicture: '' });
    stub(User, 'findOne', () => query(existing));
    await invoke(auth.googleAuth, { body: { token: 't' } });
    assert.equal(existing.profilePicture, '');
  });
});

// ============================================================
describe('Forgot / reset password', () => {
  test('TC-AC-21 an unknown email gets the same answer as a real one (no account discovery)', async () => {
    stub(User, 'findOne', () => query(null));
    const { res } = await invoke(auth.forgotPassword, { body: { email: 'x@test.invalid' } });
    assert.equal(res.statusCode, 200);
    assert.match(res.body.message, /If that email is registered/);
    assert.equal(mail.reset.length, 0, 'nothing is emailed');
  });

  test('TC-AC-22 a reset link is emailed; only the SHA-256 of its token is stored, valid 15 min', async () => {
    stub(config, 'FRONTEND_URL', 'https://intellimeet.app');
    const u = fakeUser();
    stub(User, 'findOne', () => query(u));
    const { res } = await invoke(auth.forgotPassword, {
      body: { email: u.email },
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(res.statusCode, 200);
    const url = new URL(mail.reset[0].url);
    assert.equal(url.origin, 'https://intellimeet.app', 'never built from the Origin header');
    assert.equal(url.pathname, '/reset-password');
    const token = url.searchParams.get('token');
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(u.resetPasswordToken, crypto.createHash('sha256').update(token).digest('hex'));
    const ttl = u.resetPasswordExpire - Date.now();
    assert.ok(ttl > 14 * 60 * 1000 && ttl <= 15 * 60 * 1000);
  });

  test('TC-AC-23 if the email cannot be sent the token is cleared and 500 is returned', async () => {
    mail.failReset = true;
    const u = fakeUser();
    stub(User, 'findOne', () => query(u));
    const { err } = await invoke(auth.forgotPassword, { body: { email: u.email } });
    assert.equal(err.statusCode, 500);
    assert.equal(u.resetPasswordToken, undefined);
    assert.equal(u.resetPasswordExpire, undefined);
  });

  test('TC-AC-24 reset looks up the HASHED token and only unexpired ones', async () => {
    let filter;
    stub(User, 'findOne', (f) => {
      filter = f;
      return query(null);
    });
    const { err } = await invoke(auth.resetPassword, { body: { token: 'abc', password: 'NewPass1!' } });
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /Invalid or expired/);
    assert.equal(filter.resetPasswordToken, crypto.createHash('sha256').update('abc').digest('hex'));
    assert.ok(filter.resetPasswordExpire.$gt <= Date.now());
  });

  test('TC-AC-25 a valid token sets the new password and burns the token (single use)', async () => {
    const u = fakeUser({ resetPasswordToken: 'h', resetPasswordExpire: Date.now() + 60000 });
    stub(User, 'findOne', () => query(u));
    const { res } = await invoke(auth.resetPassword, { body: { token: 'abc', password: 'NewPass1!' } });
    assert.equal(res.statusCode, 200);
    assert.equal(u.password, 'NewPass1!'); // hashed by the model's pre-save hook
    assert.equal(u.resetPasswordToken, undefined);
    assert.equal(u.resetPasswordExpire, undefined);
  });

  test('TC-AC-26 reset refuses a password shorter than 8 characters', async () => {
    const { err } = await invoke(auth.resetPassword, { body: { token: 'abc', password: 'short' } });
    assert.equal(err.statusCode, 400);
  });
});

// ============================================================
describe('Profile, preferences and password change', () => {
  test('TC-AC-27 GET profile returns the signed-in user without secrets', async () => {
    const u = await withPassword('Secret1!');
    const { res } = await invoke(auth.getProfile, { user: u });
    assert.equal(res.body.data.user.email, u.email);
    assert.equal(res.body.data.user.password, undefined);
  });

  test('TC-AC-28 name, phone and languages can be updated', async () => {
    const u = fakeUser();
    const { res } = await invoke(auth.updateProfile, {
      user: u,
      body: { fullName: 'New Name', phoneNumber: '+92 300', sourceLanguage: 'ur', targetLanguage: 'fr' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(u.fullName, 'New Name');
    assert.equal(u.phoneNumber, '+92 300');
    assert.deepEqual(u.preferences, { spokenLanguage: 'ur', listeningLanguage: 'fr' });
  });

  test('TC-AC-29 changing the email requires the current password', async () => {
    const u = fakeUser();
    stub(User, 'findById', () => query((withPassword('Secret1!'))));
    const { err } = await invoke(auth.updateProfile, { user: u, body: { email: 'new@test.invalid' } });
    assert.equal(err.code, 'CURRENT_PASSWORD_REQUIRED');
  });

  test('TC-AC-30 changing the email with a wrong password is refused with 401', async () => {
    const u = fakeUser();
    const stored = await withPassword('Secret1!');
    stub(User, 'findById', () => query(stored));
    const { err } = await invoke(auth.updateProfile, {
      user: u,
      body: { email: 'new@test.invalid', currentPassword: 'Wrong1!!' },
    });
    assert.equal(err.statusCode, 401);
    assert.equal(u.email, 'usman@test.invalid');
  });

  test('TC-AC-31 a Google-only account cannot change its email here', async () => {
    stub(User, 'findById', () => query(fakeUser({ password: undefined })));
    const { err } = await invoke(auth.updateProfile, { user: fakeUser(), body: { email: 'new@test.invalid' } });
    assert.equal(err.code, 'EMAIL_CHANGE_NOT_ALLOWED');
  });

  test('TC-AC-32 an email already used by another account is refused with 409', async () => {
    stub(User, 'findById', () => query((withPassword('Secret1!'))));
    stub(User, 'findOne', () => query(fakeUser({ email: 'taken@test.invalid' })));
    const { err } = await invoke(auth.updateProfile, {
      user: fakeUser(),
      body: { email: 'taken@test.invalid', currentPassword: 'Secret1!' },
    });
    assert.equal(err.statusCode, 409);
  });

  test('TC-AC-33 the right password changes the email (stored lower-case)', async () => {
    const u = fakeUser();
    stub(User, 'findById', () => query((withPassword('Secret1!'))));
    stub(User, 'findOne', () => query(null));
    await invoke(auth.updateProfile, { user: u, body: { email: 'New@Test.invalid', currentPassword: 'Secret1!' } });
    assert.equal(u.email, 'new@test.invalid');
  });

  test('TC-AC-34 re-sending the SAME email needs no password', async () => {
    const u = fakeUser();
    const { res } = await invoke(auth.updateProfile, { user: u, body: { email: 'usman@test.invalid' } });
    assert.equal(res.statusCode, 200);
  });

  test('TC-AC-35 preferences update only the fields sent', async () => {
    const u = fakeUser({ preferences: { spokenLanguage: 'en', listeningLanguage: 'ur' } });
    await invoke(auth.updatePreferences, { user: u, body: { spokenLanguage: 'ar' } });
    assert.deepEqual(u.preferences, { spokenLanguage: 'ar', listeningLanguage: 'ur' });
  });

  test('TC-AC-36 change password refuses a wrong current password', async () => {
    stub(User, 'findById', () => query((withPassword('Old1234!'))));
    const { err } = await invoke(auth.updatePassword, {
      user: fakeUser(),
      body: { currentPassword: 'Nope1234!', newPassword: 'NewPass1@' },
    });
    assert.equal(err.statusCode, 401);
    assert.match(err.message, /Incorrect current password/);
  });

  test('TC-AC-37 change password with the right current password saves the new one', async () => {
    const stored = await withPassword('Old1234!');
    stub(User, 'findById', () => query(stored));
    const { res } = await invoke(auth.updatePassword, {
      user: fakeUser(),
      body: { currentPassword: 'Old1234!', newPassword: 'NewPass1@' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(stored.password, 'NewPass1@');
    assert.equal(stored.save.calls.length, 1);
  });

  test('TC-AC-38 delete account cleans up the user\'s data, then removes the user', async () => {
    const order = [];
    const cleanup = stub(
      require('../../services/accountCleanup'),
      'removeUserData',
      spy(async () => order.push('cleanup'))
    );
    const del = stub(User, 'findByIdAndDelete', spy(async () => order.push('delete')));
    const user = fakeUser();
    const { res } = await invoke(auth.deleteAccount, { user });
    assert.equal(res.statusCode, 200);
    assert.equal(cleanup.calls[0][0], user);
    assert.equal(String(del.calls[0][0]), String(id));
    assert.deepEqual(order, ['cleanup', 'delete']);
  });

  test('TC-AC-38b if the cleanup fails, the account is kept so the user can retry', async () => {
    stub(require('../../services/accountCleanup'), 'removeUserData', async () => {
      throw new Error('db down');
    });
    const del = stub(User, 'findByIdAndDelete', spy(async () => ({})));
    const { err } = await invoke(auth.deleteAccount, { user: fakeUser() });
    assert.ok(err);
    assert.equal(del.calls.length, 0);
  });
});

// ============================================================
describe('Profile photo', () => {
  const png = (extraBytes = 16) =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(extraBytes)]);
  const dataUrl = (mime, buf) => `data:image/${mime};base64,${buf.toString('base64')}`;

  test('TC-AC-39 a real PNG is saved as the profile picture', async () => {
    const u = fakeUser();
    const image = dataUrl('png', png());
    const { res } = await invoke(auth.updateAvatar, { user: u, body: { image } });
    assert.equal(res.statusCode, 200);
    assert.equal(u.profilePicture, image);
  });

  test('TC-AC-40 real JPEG and WebP images are accepted', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
    for (const [mime, buf] of [['jpeg', jpeg], ['webp', webp]]) {
      const { res } = await invoke(auth.updateAvatar, { user: fakeUser(), body: { image: dataUrl(mime, buf) } });
      assert.equal(res.statusCode, 200, mime);
    }
  });

  test('TC-AC-41 GIF, SVG, plain URLs and missing images are refused with 422', async () => {
    for (const image of [
      dataUrl('gif', Buffer.from('GIF89a')),
      'data:image/svg+xml;base64,PHN2Zz4=',
      'https://example.com/me.png',
      undefined,
    ]) {
      const { err } = await invoke(auth.updateAvatar, { user: fakeUser(), body: { image } });
      assert.equal(err.statusCode, 422, String(image));
      assert.equal(err.code, 'INVALID_IMAGE');
    }
  });

  test('TC-AC-42 a file disguised as PNG (wrong magic bytes) is refused', async () => {
    const { err } = await invoke(auth.updateAvatar, {
      user: fakeUser(),
      body: { image: dataUrl('png', Buffer.from('<?php echo 1; ?>')) },
    });
    assert.equal(err.statusCode, 422);
    assert.match(err.message, /not a valid image/);
  });

  test('TC-AC-43 an image over 256 KB is refused with 413 IMAGE_TOO_LARGE', async () => {
    const { err } = await invoke(auth.updateAvatar, {
      user: fakeUser(),
      body: { image: dataUrl('png', png(256 * 1024)) },
    });
    assert.equal(err.statusCode, 413);
    assert.equal(err.code, 'IMAGE_TOO_LARGE');
  });

  test('TC-AC-44 removing the photo stores an empty string (removed on purpose)', async () => {
    const u = fakeUser({ profilePicture: 'data:...' });
    await invoke(auth.removeAvatar, { user: u });
    assert.equal(u.profilePicture, '');
  });
});
