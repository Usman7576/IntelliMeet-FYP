/**
 * ============================================================
 * Meeting Validators
 * ============================================================
 */

const { body, query } = require('express-validator');
const { validate } = require('./authValidators');
const { SUPPORTED_CODES, getLanguage } = require('../config/languages');
const translationService = require('../services/translationService');

const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const supportedTargetLanguage = async (code) => {
  if (!(await translationService.isLanguageSupported(code, 'target'))) {
    throw new Error('Unsupported target language');
  }
};
const normalizeLanguageCode = (code) => getLanguage(code)?.code || code;

/** An IANA zone name the runtime understands, e.g. Asia/Karachi */
const isTimeZone = (value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/** Transcript settings: whether to transcribe, and into which language. */
const transcriptFieldRules = () => [
  body('transcriptEnabled')
    .optional()
    .isBoolean({ strict: true })
    .withMessage('transcriptEnabled must be true or false'),

  body('transcriptLanguage')
    .optional({ values: 'null' })
    .isString()
    .withMessage('transcriptLanguage must be text')
    .bail()
    .customSanitizer(normalizeLanguageCode)
    .custom(supportedTargetLanguage)
    .withMessage('transcriptLanguage is not supported'),
];

/** Shared rules for the schedule fields used by create and reschedule. */
const scheduleFieldRules = () => [
  body('durationMinutes')
    .optional()
    .isInt({ min: 1, max: 1440 })
    .withMessage('durationMinutes must be between 1 and 1440')
    .toInt(),

  body('joinWindowMinutes')
    .optional()
    .isInt({ min: 0, max: 1440 })
    .withMessage('joinWindowMinutes must be between 0 and 1440')
    .toInt(),

  body('timezone')
    .optional()
    .isString()
    .withMessage('timezone must be text')
    .trim()
    .isLength({ min: 1, max: 64 })
    .custom(isTimeZone)
    .withMessage('timezone must be a valid IANA time zone, e.g. Asia/Karachi'),

  body('inviteeIds')
    .optional()
    .isArray({ max: 100 })
    .withMessage('inviteeIds must be an array of at most 100 users'),

  body('inviteeIds.*')
    .optional()
    .isMongoId()
    .withMessage('inviteeIds must contain valid user ids'),

  body('inviteeEmails')
    .optional()
    .isArray({ max: 100 })
    .withMessage('inviteeEmails must be an array of at most 100 addresses'),

  body('inviteeEmails.*')
    .isString()
    .withMessage('Each invitee must be an email address')
    .trim()
    .isEmail()
    .withMessage('Each invitee must be a valid email address')
    .isLength({ max: 254 }),

  body('reminders')
    .optional()
    .isArray({ max: 5 })
    .withMessage('reminders must be an array of at most 5 reminders'),

  body('reminders.*.minutesBefore')
    .if(body('reminders').exists())
    .isInt({ min: 0, max: 10080 })
    .withMessage('reminders.minutesBefore must be between 0 and 10080'),

  body('reminders.*.channel')
    .optional()
    .isIn(['IN_APP', 'EMAIL'])
    .withMessage('reminder channel must be IN_APP or EMAIL'),

  body('sourceLanguage')
    .optional()
    .isIn(SUPPORTED_CODES)
    .withMessage('sourceLanguage is not supported'),

  body('targetLanguage')
    .optional()
    .isString()
    .withMessage('targetLanguage must be text')
    .bail()
    .customSanitizer(normalizeLanguageCode)
    .custom(supportedTargetLanguage)
    .withMessage('targetLanguage is not supported'),

  ...transcriptFieldRules(),
];

const futureDate = (value) => {
  const at = new Date(value).getTime();
  return at > Date.now() && at < Date.now() + MAX_SCHEDULE_AHEAD_MS;
};

const createMeetingValidation = [
  body('title')
    .optional({ values: 'falsy' })
    // isString() must come BEFORE trim(). Without it express-validator coerces:
    // an object title became the literal string "[object Object]", and an array
    // title reached the controller intact and crashed it on title.trim().
    .isString()
    .withMessage('Title must be text')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Title must be between 1 and 100 characters'),

  body('scheduledFor')
    .optional({ values: 'falsy' })
    .isISO8601()
    .withMessage('scheduledFor must be an ISO-8601 date')
    .custom(futureDate)
    .withMessage('scheduledFor must be in the future and within a year')
    .toDate(),

  ...scheduleFieldRules(),

  validate,
];

const updateMeetingValidation = [
  body('title')
    .optional()
    .isString()
    .withMessage('Title must be text')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Title must be between 1 and 100 characters'),

  body('locked').optional().isBoolean().withMessage('locked must be a boolean').toBoolean(),

  ...transcriptFieldRules(),

  validate,
];

const rescheduleMeetingValidation = [
  body('scheduledFor')
    .exists({ values: 'falsy' })
    .withMessage('scheduledFor is required')
    .isISO8601()
    .withMessage('scheduledFor must be an ISO-8601 date')
    .custom(futureDate)
    .withMessage('scheduledFor must be in the future and within a year')
    .toDate(),

  body('title')
    .optional()
    .isString()
    .withMessage('Title must be text')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Title must be between 1 and 100 characters'),

  ...scheduleFieldRules(),

  validate,
];

const cancelMeetingValidation = [
  body('reason').optional().isString().trim().isLength({ max: 200 }),
  validate,
];

const muteValidation = [
  body('source')
    .optional()
    .isIn(['microphone', 'camera'])
    .withMessage("source must be 'microphone' or 'camera'"),

  validate,
];

const listMeetingsValidation = [
  query('status')
    .optional()
    .isIn(['SCHEDULED', 'CREATED', 'ACTIVE', 'ENDED', 'CANCELLED'])
    .withMessage('status must be SCHEDULED, CREATED, ACTIVE, ENDED or CANCELLED'),

  validate,
];

module.exports = {
  createMeetingValidation,
  updateMeetingValidation,
  listMeetingsValidation,
  muteValidation,
  rescheduleMeetingValidation,
  cancelMeetingValidation,
};
