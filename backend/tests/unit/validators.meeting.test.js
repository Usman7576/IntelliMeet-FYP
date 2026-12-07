/**
 * Unit tests — validators/meetingValidators.js
 * Create / update / reschedule / cancel / mute / list input rules.
 */
const { runValidators } = require('./_setup');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../config/environment');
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
  createMeetingValidation,
  updateMeetingValidation,
  listMeetingsValidation,
  muteValidation,
  rescheduleMeetingValidation,
  cancelMeetingValidation,
} = require('../../validators/meetingValidators');

const HOUR = 60 * 60 * 1000;
const inHours = (h) => new Date(Date.now() + h * HOUR).toISOString();
const create = (body) => runValidators(createMeetingValidation, { body });

describe('Create meeting validation — title', () => {
  test('TC-MV-01 an empty body is valid (instant meeting with defaults)', async () => {
    assert.equal((await create({})).ok, true);
  });

  test('TC-MV-02 accepts a normal title and trims it', async () => {
    const r = await create({ title: '  Weekly sync  ' });
    assert.equal(r.ok, true);
    assert.equal(r.req.body.title, 'Weekly sync');
  });

  test('TC-MV-03 accepts exactly 100 characters and rejects 101', async () => {
    assert.equal((await create({ title: 'x'.repeat(100) })).ok, true);
    const r = await create({ title: 'x'.repeat(101) });
    assert.ok(r.messages.includes('Title must be between 1 and 100 characters'));
  });

  test('TC-MV-04 rejects a non-string title', async () => {
    const r = await create({ title: 12345 });
    assert.ok(r.messages.includes('Title must be text'));
  });

  test('TC-MV-05 treats an empty title as "not provided"', async () => {
    assert.equal((await create({ title: '' })).ok, true);
  });
});

describe('Create meeting validation — schedule', () => {
  test('TC-MV-06 accepts a future ISO-8601 start time and converts it to a Date', async () => {
    const r = await create({ scheduledFor: inHours(2) });
    assert.equal(r.ok, true);
    assert.ok(r.req.body.scheduledFor instanceof Date);
  });

  test('TC-MV-07 rejects a start time that is not ISO-8601', async () => {
    const r = await create({ scheduledFor: 'next tuesday' });
    assert.ok(r.messages.includes('scheduledFor must be an ISO-8601 date'));
  });

  test('TC-MV-08 rejects a start time in the past', async () => {
    const r = await create({ scheduledFor: inHours(-1) });
    assert.ok(r.messages.includes('scheduledFor must be in the future and within a year'));
  });

  test('TC-MV-09 rejects a start time more than a year ahead', async () => {
    const r = await create({ scheduledFor: inHours(24 * 367) });
    assert.equal(r.ok, false);
  });

  test('TC-MV-10 durationMinutes: 1 and 1440 accepted, 0 and 1441 rejected', async () => {
    assert.equal((await create({ durationMinutes: 1 })).ok, true);
    assert.equal((await create({ durationMinutes: 1440 })).ok, true);
    assert.equal((await create({ durationMinutes: 0 })).ok, false);
    assert.equal((await create({ durationMinutes: 1441 })).ok, false);
  });

  test('TC-MV-11 durationMinutes rejects a non-integer', async () => {
    assert.equal((await create({ durationMinutes: 'abc' })).ok, false);
    assert.equal((await create({ durationMinutes: 30.5 })).ok, false);
  });

  test('TC-MV-12 joinWindowMinutes: 0 accepted, -1 and 1441 rejected', async () => {
    assert.equal((await create({ joinWindowMinutes: 0 })).ok, true);
    assert.equal((await create({ joinWindowMinutes: -1 })).ok, false);
    assert.equal((await create({ joinWindowMinutes: 1441 })).ok, false);
  });

  test('TC-MV-13 timezone: a real IANA zone is accepted', async () => {
    assert.equal((await create({ timezone: 'Asia/Karachi' })).ok, true);
    assert.equal((await create({ timezone: 'UTC' })).ok, true);
  });

  test('TC-MV-14 timezone: an invented zone is rejected', async () => {
    const r = await create({ timezone: 'Mars/Olympus' });
    assert.ok(r.messages.some((m) => m.includes('valid IANA time zone')));
  });
});

describe('Create meeting validation — invitees and reminders', () => {
  test('TC-MV-15 inviteeEmails accepts valid addresses', async () => {
    assert.equal((await create({ inviteeEmails: ['a@gmail.com', 'b@outlook.com'] })).ok, true);
  });

  test('TC-MV-16 inviteeEmails rejects an invalid address', async () => {
    const r = await create({ inviteeEmails: ['not-an-email'] });
    assert.ok(r.messages.includes('Each invitee must be a valid email address'));
  });

  test('TC-MV-17 inviteeEmails must be an array of at most 100', async () => {
    assert.equal((await create({ inviteeEmails: 'a@gmail.com' })).ok, false);
    const many = Array.from({ length: 101 }, (_, i) => `u${i}@gmail.com`);
    assert.equal((await create({ inviteeEmails: many })).ok, false);
  });

  test('TC-MV-18 inviteeIds must contain valid Mongo ids', async () => {
    assert.equal((await create({ inviteeIds: ['507f1f77bcf86cd799439011'] })).ok, true);
    const r = await create({ inviteeIds: ['not-an-id'] });
    assert.ok(r.messages.includes('inviteeIds must contain valid user ids'));
  });

  test('TC-MV-19 reminders: up to 5 accepted, 6 rejected', async () => {
    const five = [0, 10, 30, 60, 1440].map((m) => ({ minutesBefore: m }));
    assert.equal((await create({ reminders: five })).ok, true);
    assert.equal((await create({ reminders: [...five, { minutesBefore: 5 }] })).ok, false);
  });

  test('TC-MV-20 reminders.minutesBefore must be 0..10080 (one week)', async () => {
    assert.equal((await create({ reminders: [{ minutesBefore: 10080 }] })).ok, true);
    assert.equal((await create({ reminders: [{ minutesBefore: 10081 }] })).ok, false);
    assert.equal((await create({ reminders: [{ minutesBefore: -1 }] })).ok, false);
  });

  test('TC-MV-21 reminders.channel must be IN_APP or EMAIL', async () => {
    assert.equal((await create({ reminders: [{ minutesBefore: 10, channel: 'EMAIL' }] })).ok, true);
    const r = await create({ reminders: [{ minutesBefore: 10, channel: 'SMS' }] });
    assert.ok(r.messages.includes('reminder channel must be IN_APP or EMAIL'));
  });
});

describe('Create meeting validation — languages', () => {
  test('TC-MV-22 accepts every supported language code', async () => {
    for (const code of ['en', 'ur', 'ar', 'fr', 'es', 'de', 'zh', 'hi']) {
      assert.equal((await create({ sourceLanguage: code, targetLanguage: code })).ok, true, code);
    }
  });

  test('TC-MV-23 rejects unsupported language codes', async () => {
    const r = await create({ sourceLanguage: 'xx', targetLanguage: 'klingon' });
    assert.ok(r.messages.includes('sourceLanguage is not supported'));
    assert.ok(r.messages.includes('targetLanguage is not supported'));
  });

  test('meeting target and transcript validation accept an AWS catalog language', async () => {
    const original = translationService.isLanguageSupported;
    translationService.isLanguageSupported = async (code) => ['en', 'pt-PT'].includes(code);
    try {
      const r = await create({
        sourceLanguage: 'en',
        targetLanguage: 'pt-PT',
        transcriptEnabled: true,
        transcriptLanguage: 'pt-PT',
      });
      assert.equal(r.ok, true);
    } finally {
      translationService.isLanguageSupported = original;
    }
  });
});

describe('Update meeting validation', () => {
  test('TC-MV-24 accepts a new title and a boolean lock flag', async () => {
    const r = await runValidators(updateMeetingValidation, { body: { title: 'Renamed', locked: true } });
    assert.equal(r.ok, true);
    assert.equal(r.req.body.locked, true);
  });

  test('TC-MV-25 rejects an empty title on rename', async () => {
    const r = await runValidators(updateMeetingValidation, { body: { title: '' } });
    assert.equal(r.ok, false);
  });

  test('TC-MV-26 rejects a non-boolean lock flag', async () => {
    const r = await runValidators(updateMeetingValidation, { body: { locked: 'maybe' } });
    assert.ok(r.messages.includes('locked must be a boolean'));
  });
});

describe('Reschedule / cancel validation', () => {
  test('TC-MV-27 reschedule requires scheduledFor', async () => {
    const r = await runValidators(rescheduleMeetingValidation, { body: {} });
    assert.ok(r.messages.includes('scheduledFor is required'));
  });

  test('TC-MV-28 reschedule accepts a future time with the full schedule rules', async () => {
    const r = await runValidators(rescheduleMeetingValidation, {
      body: { scheduledFor: inHours(3), durationMinutes: 45, timezone: 'Europe/London' },
    });
    assert.equal(r.ok, true);
  });

  test('TC-MV-29 reschedule rejects a past time', async () => {
    const r = await runValidators(rescheduleMeetingValidation, { body: { scheduledFor: inHours(-2) } });
    assert.equal(r.ok, false);
  });

  test('TC-MV-30 cancel accepts an optional reason up to 200 characters', async () => {
    assert.equal((await runValidators(cancelMeetingValidation, { body: {} })).ok, true);
    assert.equal((await runValidators(cancelMeetingValidation, { body: { reason: 'r'.repeat(200) } })).ok, true);
    assert.equal((await runValidators(cancelMeetingValidation, { body: { reason: 'r'.repeat(201) } })).ok, false);
  });
});

describe('Mute and list validation', () => {
  test('TC-MV-31 mute source may be microphone, camera, or omitted', async () => {
    for (const body of [{}, { source: 'microphone' }, { source: 'camera' }]) {
      assert.equal((await runValidators(muteValidation, { body })).ok, true, JSON.stringify(body));
    }
  });

  test('TC-MV-32 mute rejects any other source', async () => {
    const r = await runValidators(muteValidation, { body: { source: 'screen' } });
    assert.ok(r.messages.includes("source must be 'microphone' or 'camera'"));
  });

  test('TC-MV-33 list accepts every meeting status filter', async () => {
    for (const status of ['SCHEDULED', 'CREATED', 'ACTIVE', 'ENDED', 'CANCELLED']) {
      assert.equal((await runValidators(listMeetingsValidation, { query: { status } })).ok, true, status);
    }
  });

  test('TC-MV-34 list rejects an unknown status filter', async () => {
    const r = await runValidators(listMeetingsValidation, { query: { status: 'DELETED' } });
    assert.equal(r.status, 422);
  });
});
