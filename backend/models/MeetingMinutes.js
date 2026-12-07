/**
 * ============================================================
 * Meeting Minutes Model
 * ============================================================
 * AI-written minutes for one meeting, generated from its transcript when the
 * meeting ends (services/minutesService.js). One document per meeting.
 *
 * status:
 *   PENDING  — generation claimed / running
 *   READY    — minutes available
 *   EMPTY    — the meeting ended with no transcript to summarise
 *   FAILED   — the provider failed; `error` says why; the host can regenerate
 * ============================================================
 */

const mongoose = require('mongoose');

const actionItemSchema = new mongoose.Schema(
  {
    task: { type: String, required: true, maxlength: 1000 },
    owner: { type: String, default: null, maxlength: 200 },
    dueDate: { type: String, default: null, maxlength: 100 },
  },
  { _id: false }
);

const meetingMinutesSchema = new mongoose.Schema(
  {
    meeting: { type: mongoose.Schema.Types.ObjectId, ref: 'Meeting', required: true, unique: true },
    meetingId: { type: String, required: true },

    status: {
      type: String,
      enum: ['PENDING', 'READY', 'EMPTY', 'FAILED'],
      default: 'PENDING',
      index: true,
    },
    language: { type: String, default: null },

    summary: { type: String, default: '', maxlength: 10000 },
    keyPoints: { type: [String], default: [] },
    decisions: { type: [String], default: [] },
    actionItems: { type: [actionItemSchema], default: [] },
    openQuestions: { type: [String], default: [] },

    /** Which provider/model wrote these minutes, e.g. gemini:gemini-3.8-flash */
    generatedBy: { type: String, default: null },
    generatedAt: { type: Date, default: null },
    segmentCount: { type: Number, default: 0 },
    error: { type: String, default: null, maxlength: 1000 },
  },
  { timestamps: true }
);

module.exports = mongoose.model('MeetingMinutes', meetingMinutesSchema);
