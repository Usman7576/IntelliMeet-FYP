/**
 * ============================================================
 * Meeting Validators
 * ============================================================
 */

const { body, query } = require('express-validator');
const { validate } = require('./authValidators');
const { SUPPORTED_CODES } = require('../config/languages');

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
    .custom((value) => new Date(value).getTime() > Date.now())
    .withMessage('scheduledFor must be in the future')
    .toDate(),

  body('durationMinutes')
    .optional()
    .isInt({ min: 1, max: 1440 })
    .withMessage('durationMinutes must be between 1 and 1440'),

  body('joinWindowMinutes')
    .optional()
    .isInt({ min: 0, max: 1440 })
    .withMessage('joinWindowMinutes must be between 0 and 1440'),

  body('timezone')
    .optional()
    .isString()
    .withMessage('timezone must be text')
    .trim()
    .isLength({ min: 1, max: 64 }),

  body('inviteeIds')
    .optional()
    .isArray({ max: 100 })
    .withMessage('inviteeIds must be an array of at most 100 users'),

  body('inviteeIds.*')
    .optional()
    .isMongoId()
    .withMessage('inviteeIds must contain valid user ids'),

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
    .isIn(SUPPORTED_CODES)
    .withMessage('targetLanguage is not supported'),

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

  validate,
];

const rescheduleMeetingValidation = [
  body('scheduledFor').exists().withMessage('scheduledFor is required')
    .isISO8601().withMessage('scheduledFor must be an ISO-8601 date').toDate(),
  body('durationMinutes').optional().isInt({ min: 1, max: 1440 }),
  body('joinWindowMinutes').optional().isInt({ min: 0, max: 1440 }),
  body('timezone').optional().isString().trim().isLength({ min: 1, max: 64 }),
  body('reminders').optional().isArray({ max: 5 }),
  body('reminders.*.minutesBefore').if(body('reminders').exists())
    .isInt({ min: 0, max: 10080 }),
  body('reminders.*.channel').optional().isIn(['IN_APP', 'EMAIL']),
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
