/**
 * ============================================================
 * Full Transcript Model
 * ============================================================
 * One formatted, chronological transcript per meeting. Sentence-level
 * records remain in TranscriptSegment so long meetings do not enlarge the
 * Meeting document.
 * ============================================================
 */

const mongoose = require('mongoose');

const transcriptSchema = new mongoose.Schema(
  {
    meeting: { type: mongoose.Schema.Types.ObjectId, ref: 'Meeting', required: true, unique: true },
    meetingId: { type: String, required: true },
    language: { type: String, required: true, maxlength: 10 },
    text: { type: String, required: true },
    segmentCount: { type: Number, required: true, default: 0 },
    status: { type: String, enum: ['READY', 'EMPTY'], required: true },
    generatedAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'transcripts' }
);

module.exports = mongoose.model('Transcript', transcriptSchema);
