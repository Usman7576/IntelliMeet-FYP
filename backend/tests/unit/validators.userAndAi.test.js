/**
 * Unit tests — validators/userValidators.js and validators/aiValidators.js
 * Profile, preferences, password change and translation request rules.
 */
const { runValidators, config } = require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const translationService = require('../../services/translationService');

const savedTranslationConfig = {
  aws: config.AWS_REGION,
  google: config.GOOGLE_TRANSLATE_API_KEY,
};
config.AWS_REGION = null;
config.GOOGLE_TRANSLATE_API_KEY = null;
test.after(() => {
  config.AWS_REGION = savedTranslationConfig.aws;
  config.GOOGLE_TRANSLATE_API_KEY = savedTranslationConfig.google;
});

const {
  updateProfileValidation,
  updatePreferencesValidation,
  updatePasswordValidation,
} = require('../../validators/userValidators');
const { translateValidation } = require('../../validators/aiValidators');

const profile = (body) => runValidators(updateProfileValidation, { body });

describe('Update profile validation', () => {
  test('TC-UV-01 an empty update is valid (every field optional)', async () => {
    assert.equal((await profile({})).ok, true);
  });

  test('TC-UV-02 full name allows letters, digits and . , \' -', async () => {
    assert.equal((await profile({ fullName: "Dr. O'Neil-Smith 2nd" })).ok, true);
  });

  test('TC-UV-03 full name rejects other symbols', async () => {
    const r = await profile({ fullName: 'Usman <b>' });
    assert.ok(r.messages.includes('Full name contains invalid characters'));
  });

  test('TC-UV-04 full name cannot be blank when sent', async () => {
    const r = await profile({ fullName: '  ' });
    assert.ok(r.messages.includes('Full name cannot be empty'));
  });

  test('TC-UV-05 full name length 2..50', async () => {
    assert.equal((await profile({ fullName: 'A' })).ok, false);
    assert.equal((await profile({ fullName: 'A'.repeat(51) })).ok, false);
  });

  test('TC-UV-06 email must be valid and not disposable', async () => {
    assert.equal((await profile({ email: 'new@gmail.com' })).ok, true);
    assert.equal((await profile({ email: 'broken' })).ok, false);
    assert.equal((await profile({ email: 'x@mailinator.com' })).ok, false);
  });

  test('TC-UV-07 phone number allows digits, +, -, spaces and brackets', async () => {
    assert.equal((await profile({ phoneNumber: '+92 (300) 123-4567' })).ok, true);
  });

  test('TC-UV-08 phone number rejects letters', async () => {
    const r = await profile({ phoneNumber: '0300-CALLME' });
    assert.ok(r.messages.includes('Please provide a valid phone number'));
  });

  test('TC-UV-09 phone number may not exceed 20 characters', async () => {
    const r = await profile({ phoneNumber: '1'.repeat(21) });
    assert.ok(r.messages.includes('Phone number must not exceed 20 characters'));
  });

  test('TC-UV-10 currentPassword must be text when sent', async () => {
    const r = await profile({ currentPassword: 12345678 });
    assert.ok(r.messages.includes('Current password must be text'));
  });
});

describe('Update preferences validation', () => {
  test('TC-UV-11 accepts supported app language codes', async () => {
    const r = await runValidators(updatePreferencesValidation, {
      body: { spokenLanguage: 'ur', listeningLanguage: 'zh' },
    });
    assert.equal(r.ok, true);
  });

  test('TC-UV-12 rejects unsupported and Azure-specific language codes', async () => {
    const r = await runValidators(updatePreferencesValidation, {
      body: { spokenLanguage: 'zh-Hans' },
    });
    assert.equal(r.ok, false);
    assert.ok(r.messages.includes('Spoken language is not supported'));
  });

  test('TC-UV-13 rejects a non-string language', async () => {
    const r = await runValidators(updatePreferencesValidation, { body: { spokenLanguage: ['en'] } });
    assert.ok(r.messages.includes('Spoken language must be text'));
  });

  test('TC-UV-14 profile language fields accept app codes and reject service codes', async () => {
    assert.equal((await profile({ sourceLanguage: 'hi', targetLanguage: 'zh' })).ok, true);
    const r = await profile({ targetLanguage: 'zh-Hans' });
    assert.equal(r.ok, false);
    assert.ok(r.messages.includes('Target language is not supported'));
  });
});

describe('Change password validation', () => {
  const change = (body) => runValidators(updatePasswordValidation, { body });

  test('TC-UV-15 accepts the current password and a strong new one', async () => {
    assert.equal((await change({ currentPassword: 'old', newPassword: 'NewPass1@' })).ok, true);
  });

  test('TC-UV-16 requires the current password', async () => {
    const r = await change({ newPassword: 'NewPass1@' });
    assert.ok(r.messages.includes('Current password is required'));
  });

  test('TC-UV-17 requires a new password of at least 8 characters', async () => {
    assert.ok((await change({ currentPassword: 'old' })).messages.includes('New password is required'));
    assert.ok(
      (await change({ currentPassword: 'old', newPassword: 'Ab1@' })).messages.includes(
        'New password must be at least 8 characters'
      )
    );
  });

  test('TC-UV-18 new password must mix upper, lower, digit and special', async () => {
    for (const newPassword of ['alllower1@', 'ALLUPPER1@', 'NoDigits@@', 'NoSpecial11']) {
      const r = await change({ currentPassword: 'old', newPassword });
      assert.equal(r.ok, false, newPassword);
    }
  });
});

describe('Translate request validation', () => {
  const translate = (body) => runValidators(translateValidation, { body });
  const valid = { text: 'Hello', sourceLanguage: 'en', targetLanguage: 'ur' };

  test('TC-AIV-01 accepts text with two supported languages', async () => {
    assert.equal((await translate(valid)).ok, true);
  });

  test('TC-AIV-02 rejects empty or whitespace-only text', async () => {
    const r = await translate({ ...valid, text: '   ' });
    assert.ok(r.messages.includes('There is no text to translate'));
  });

  test('TC-AIV-03 accepts 1000 characters and rejects 1001', async () => {
    assert.equal((await translate({ ...valid, text: 'a'.repeat(1000) })).ok, true);
    const r = await translate({ ...valid, text: 'a'.repeat(1001) });
    assert.ok(r.messages.includes('Text must be 1000 characters or fewer'));
  });

  test('TC-AIV-04 rejects non-string text', async () => {
    const r = await translate({ ...valid, text: { a: 1 } });
    assert.ok(r.messages.includes('Text must be text'));
  });

  test('TC-AIV-05 rejects unsupported source and target languages', async () => {
    const r = await translate({ text: 'Hi', sourceLanguage: 'xx', targetLanguage: 'yy' });
    assert.ok(r.messages.includes('That source language is not supported'));
    assert.ok(r.messages.includes('That target language is not supported'));
  });

  test('TC-AIV-06 rejects a missing language', async () => {
    const r = await translate({ text: 'Hi', sourceLanguage: 'en' });
    assert.ok(r.fields.includes('targetLanguage'));
  });

  test('translation validation accepts an AWS catalog target language', async () => {
    const original = translationService.isLanguageSupported;
    translationService.isLanguageSupported = async (code) => ['ur', 'pt-PT'].includes(code);
    try {
      assert.equal((await translate({ ...valid, targetLanguage: 'pt-PT' })).ok, true);
    } finally {
      translationService.isLanguageSupported = original;
    }
  });
});
