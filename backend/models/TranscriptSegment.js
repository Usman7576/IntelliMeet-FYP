/**
 * ============================================================
 * Transcript Segment Model
 * ============================================================
 * One finished sentence from one speaker. Saved as it is spoken (by the
 * translation agent, via /api/internal), so a crash mid-meeting loses
 * nothing already said.
 *
 * Kept in its own collection rather than inside Meeting: a long meeting
 * would otherwise push the meeting document towards MongoDB's 16 MB limit.
 *
 * `text` is in the meeting's transcript language; `originalText` is what
 * was actually said, in the speaker's own language.
 * ============================================================
 */

const mongoose = require('mongoose');

const transcriptSegmentSchema = new mongoose.Schema(
  {
    /** Meeting._id — the internal reference. */
    meeting: { type: mongoose.Schema.Types.ObjectId, ref: 'Meeting', required: true },
    /** Public code, kept for convenient lookups and exports. */
    meetingId: { type: String, required: true },

    /** LiveKit identity of the speaker (the user's MongoDB id). */
    speakerId: { type: String, required: true, maxlength: 64 },
    speakerName: { type: String, trim: true, maxlength: 100, default: '' },

    sourceLanguage: { type: String, required: true, maxlength: 10 },
    originalText: { type: String, required: true, maxlength: 5000 },

    /** Transcript language and the sentence in it. */
    language: { type: String, required: true, maxlength: 10 },
    text: { type: String, required: true, maxlength: 5000 },

    startedAt: { type: Date, required: true },
    endedAt: { type: Date, required: true },

    /**
     * Sender's id for this sentence (agent identity + counter). Unique per
     * meeting, so a retried upload never stores the same sentence twice.
     */
    clientId: { type: String, required: true, maxlength: 128 },
  },
  { timestamps: true }
);

transcriptSegmentSchema.index({ meeting: 1, startedAt: 1 });
transcriptSegmentSchema.index({ meeting: 1, clientId: 1 }, { unique: true });

module.exports = mongoose.model('TranscriptSegment', transcriptSegmentSchema);
