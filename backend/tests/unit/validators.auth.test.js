/**
 * Unit tests — validators/authValidators.js
 * Registration, login, OTP, forgot/reset password and Google sign-in input rules.
 */
const { runValidators } = require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  registerValidation,
  loginValidation,
  emailOnlyValidation,
  verifyOtpValidation,
  resetPasswordValidation,
  googleAuthValidation,
} = require('../../validators/authValidators');

const validRegistration = {
  fullName: 'Usman Hassan',
  email: 'usman@gmail.com',
  password: 'StrongPass1!',
};

const register = (overrides) => runValidators(registerValidation, { body: { ...validRegistration, ...overrides } });

describe('Register validation', () => {
  test('TC-AV-01 accepts a complete, valid registration', async () => {
    const r = await register({});
    assert.equal(r.ok, true);
  });

  test('TC-AV-02 rejects a missing full name with 422', async () => {
    const r = await register({ fullName: undefined });
    assert.equal(r.status, 422);
    assert.ok(r.fields.includes('fullName'));
  });

  test('TC-AV-03 rejects an empty / whitespace full name', async () => {
    const r = await register({ fullName: '   ' });
    assert.equal(r.ok, false);
    assert.ok(r.messages.includes('Full name is required'));
  });

  test('TC-AV-04 rejects a 1-character full name', async () => {
    const r = await register({ fullName: 'A' });
    assert.ok(r.messages.includes('Full name must be between 2 and 50 characters'));
  });

  test('TC-AV-05 accepts a 2-character and a 50-character full name (boundaries)', async () => {
    assert.equal((await register({ fullName: 'Al' })).ok, true);
    assert.equal((await register({ fullName: 'A'.repeat(50) })).ok, true);
  });

  test('TC-AV-06 rejects a 51-character full name', async () => {
    const r = await register({ fullName: 'A'.repeat(51) });
    assert.equal(r.ok, false);
  });

  test('TC-AV-07 rejects digits and symbols in the full name', async () => {
    for (const fullName of ['Usman 123', 'Usman_Hassan', '<script>']) {
      const r = await register({ fullName });
      assert.ok(r.messages.includes('Full name can only contain letters and spaces'), fullName);
    }
  });

  test('TC-AV-08 rejects a non-string full name (type confusion)', async () => {
    const r = await register({ fullName: { $gt: '' } });
    assert.ok(r.messages.includes('Full name must be text'));
  });

  test('TC-AV-09 rejects a missing email', async () => {
    const r = await register({ email: '' });
    assert.ok(r.messages.includes('Email is required'));
  });

  test('TC-AV-10 rejects a malformed email', async () => {
    for (const email of ['plainaddress', 'user@', '@gmail.com', 'user@gmail']) {
      const r = await register({ email });
      assert.ok(r.messages.includes('Please provide a valid email address'), email);
    }
  });

  test('TC-AV-11 rejects a disposable / temporary email address', async () => {
    const r = await register({ email: 'someone@mailinator.com' });
    assert.equal(r.ok, false);
    assert.match(r.messages.join(' '), /disposable/i);
  });

  test('TC-AV-12 normalises the email to lower case', async () => {
    const r = await register({ email: 'Usman.Test@Outlook.COM' });
    assert.equal(r.ok, true);
    assert.equal(r.req.body.email, 'usman.test@outlook.com');
  });

  test('TC-AV-13 trims whitespace around the full name', async () => {
    const r = await register({ fullName: '  Usman Hassan  ' });
    assert.equal(r.ok, true);
    assert.equal(r.req.body.fullName, 'Usman Hassan');
  });

  test('TC-AV-14 rejects a missing password', async () => {
    const r = await register({ password: '' });
    assert.ok(r.messages.includes('Password is required'));
  });

  test('TC-AV-15 rejects a password shorter than 8 characters', async () => {
    const r = await register({ password: 'Ab1!xyz' });
    assert.ok(r.messages.includes('Password must be at least 8 characters long'));
  });

  test('TC-AV-16 rejects a password with no uppercase letter', async () => {
    const r = await register({ password: 'weakpass1!' });
    assert.ok(r.messages.includes('Password must contain at least one uppercase letter'));
  });

  test('TC-AV-17 rejects a password with no lowercase letter', async () => {
    const r = await register({ password: 'WEAKPASS1!' });
    assert.ok(r.messages.includes('Password must contain at least one lowercase letter'));
  });

  test('TC-AV-18 rejects a password with no number', async () => {
    const r = await register({ password: 'WeakPass!!' });
    assert.ok(r.messages.includes('Password must contain at least one number'));
  });

  test('TC-AV-19 rejects a password with no special character', async () => {
    const r = await register({ password: 'WeakPass11' });
    assert.ok(r.messages.includes('Password must contain at least one special character'));
  });

  test('TC-AV-20 accepts an 8-character password meeting every rule (boundary)', async () => {
    assert.equal((await register({ password: 'Abcdef1!' })).ok, true);
  });

  test('TC-AV-21 reports every failing field at once, in the {field,message} shape', async () => {
    const r = await runValidators(registerValidation, { body: {} });
    assert.equal(r.status, 422);
    for (const field of ['fullName', 'email', 'password']) assert.ok(r.fields.includes(field), field);
    for (const e of r.errors) {
      assert.equal(typeof e.field, 'string');
      assert.equal(typeof e.message, 'string');
    }
  });
});

describe('Login validation', () => {
  test('TC-AV-22 accepts a valid email and password', async () => {
    const r = await runValidators(loginValidation, { body: { email: 'a@gmail.com', password: 'x' } });
    assert.equal(r.ok, true);
  });

  test('TC-AV-23 rejects a missing email', async () => {
    const r = await runValidators(loginValidation, { body: { password: 'x' } });
    assert.ok(r.fields.includes('email'));
  });

  test('TC-AV-24 rejects a malformed email', async () => {
    const r = await runValidators(loginValidation, { body: { email: 'nope', password: 'x' } });
    assert.ok(r.messages.includes('Please provide a valid email address'));
  });

  test('TC-AV-25 rejects a missing password', async () => {
    const r = await runValidators(loginValidation, { body: { email: 'a@gmail.com' } });
    assert.ok(r.messages.includes('Password is required'));
  });

  test('TC-AV-26 rejects a non-string password (NoSQL-injection style object)', async () => {
    const r = await runValidators(loginValidation, { body: { email: 'a@gmail.com', password: { $ne: null } } });
    assert.ok(r.messages.includes('Password must be text'));
  });

  test('TC-AV-27 does NOT apply password-strength rules at login', async () => {
    const r = await runValidators(loginValidation, { body: { email: 'a@gmail.com', password: 'weak' } });
    assert.equal(r.ok, true);
  });
});

describe('Email-only validation (resend OTP / forgot password)', () => {
  test('TC-AV-28 accepts a valid email', async () => {
    assert.equal((await runValidators(emailOnlyValidation, { body: { email: 'a@gmail.com' } })).ok, true);
  });

  test('TC-AV-29 rejects a missing or invalid email', async () => {
    assert.equal((await runValidators(emailOnlyValidation, { body: {} })).status, 422);
    assert.equal((await runValidators(emailOnlyValidation, { body: { email: 'bad' } })).status, 422);
  });
});

describe('Verify OTP validation', () => {
  const otp = (value) => runValidators(verifyOtpValidation, { body: { email: 'a@gmail.com', otp: value } });

  test('TC-AV-30 accepts a 6-digit numeric code', async () => {
    assert.equal((await otp('123456')).ok, true);
  });

  test('TC-AV-31 rejects a missing code', async () => {
    const r = await otp('');
    assert.ok(r.messages.includes('Verification code is required'));
  });

  test('TC-AV-32 rejects 5-digit and 7-digit codes', async () => {
    assert.equal((await otp('12345')).ok, false);
    assert.equal((await otp('1234567')).ok, false);
  });

  test('TC-AV-33 rejects a code containing letters', async () => {
    const r = await otp('12a456');
    assert.ok(r.messages.includes('The verification code is 6 digits'));
  });

  test('TC-AV-34 rejects a numeric (non-string) code', async () => {
    const r = await otp(123456);
    assert.ok(r.messages.includes('Code must be text'));
  });

  test('TC-AV-35 trims surrounding spaces before checking the length', async () => {
    assert.equal((await otp(' 123456 ')).ok, true);
  });
});

describe('Reset password validation', () => {
  test('TC-AV-36 accepts a token and a strong password', async () => {
    const r = await runValidators(resetPasswordValidation, { body: { token: 'abc', password: 'NewPass1!' } });
    assert.equal(r.ok, true);
  });

  test('TC-AV-37 rejects a missing reset token', async () => {
    const r = await runValidators(resetPasswordValidation, { body: { password: 'NewPass1!' } });
    assert.ok(r.fields.includes('token'));
  });

  test('TC-AV-38 applies the same strength rules as registration', async () => {
    for (const password of ['short1!', 'nouppercase1!', 'NOLOWERCASE1!', 'NoNumber!!', 'NoSpecial11']) {
      const r = await runValidators(resetPasswordValidation, { body: { token: 'abc', password } });
      assert.equal(r.ok, false, password);
    }
  });
});

describe('Google sign-in validation', () => {
  test('TC-AV-39 accepts a Google ID token string', async () => {
    assert.equal((await runValidators(googleAuthValidation, { body: { token: 'id-token' } })).ok, true);
  });

  test('TC-AV-40 rejects a missing Google token', async () => {
    const r = await runValidators(googleAuthValidation, { body: {} });
    assert.equal(r.status, 422);
  });

  test('TC-AV-41 rejects a non-string Google token', async () => {
    const r = await runValidators(googleAuthValidation, { body: { token: 42 } });
    assert.ok(r.messages.includes('Google token must be text'));
  });
});
