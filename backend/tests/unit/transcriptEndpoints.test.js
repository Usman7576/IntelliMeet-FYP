/**
 * Unit tests — transcript & minutes endpoints, transcript settings, minutes
 * recovery and recording channels.
 *   controllers/transcriptController.js
 *   controllers/meetingController.js   (create / PATCH transcript settings)
 *   validators/meetingValidators.js    (transcriptEnabled / transcriptLanguage)
 *   services/minutesService.js         recoverMissing
 *   services/livekitService.js         startRecording
 */
const { stub, restoreAll, spy, query, invoke, runValidators, config } = require('./_setup');
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { EgressClient } = require('livekit-server-sdk');

const Meeting = require('../../models/Meeting');
const MeetingMinutes = require('../../models/MeetingMinutes');
const transcriptService = require('../../services/transcriptService');
const minutesService = require('../../services/minutesService');
const providers = require('../../services/minutes');
const meetingService = require('../../services/meetingService');
const livekitService = require('../../services/livekitService');
const transcripts = require('../../controllers/transcriptController');
const ctrl = require('../../controllers/meetingController');
const { createMeetingValidation, updateMeetingValidation } = require('../../validators/meetingValidators');

afterEach(restoreAll);

const hostId = new mongoose.Types.ObjectId();
const host = { _id: hostId, fullName: 'Host', email: 'host@test.invalid' };
const meeting = (overrides = {}) => {
  const m = new Meeting({
    meetingId: 'abc-defg-hij',
    roomName: 'abc-defg-hij',
    title: 'Planning',
    hostId,
    status: 'ENDED',
    startedAt: new Date('2026-11-17T10:00:00Z'),
    endedAt: new Date('2026-11-17T10:30:00Z'),
    transcript: { enabled: true, language: 'en' },
    ...overrides,
  });
  m.save = async () => m;
  return m;
};

/** A response double that also records text downloads (set + send). */
const textRes = () => {
  const res = {
    statusCode: null,
    headers: {},
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
    set(name, value) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    send(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
};
const call = (handler, req) =>
  new Promise((resolve) => {
    const res = textRes();
    const done = (err) => resolve({ res, err });
    const origJson = res.json;
    const origSend = res.send;
    res.json = (p) => {
      origJson(p);
      done();
      return res;
    };
    res.send = (p) => {
      origSend(p);
      done();
      return res;
    };
    handler({ query: {}, ...req }, res, done);
  });

const segment = { speakerId: 'u1', speakerName: 'Ali', sourceLanguage: 'en', originalText: 'Ship it', language: 'en', text: 'Ship it', startedAt: new Date('2026-11-17T10:00:05Z'), endedAt: new Date('2026-11-17T10:00:07Z') };
const readyMinutes = {
  status: 'READY', language: 'en', summary: 'Agreed to ship.', keyPoints: ['Ship'], decisions: ['Ship Friday'],
  actionItems: [{ task: 'Tag build', owner: 'Ali', dueDate: null }], openQuestions: [], generatedBy: 'gemini:x',
  generatedAt: new Date(), segmentCount: 1, error: null,
};

// ------------------------------------------------------------
describe('Transcript endpoint', () => {
  test('TC-TE-01 returns the sentences as JSON, in order', async () => {
    stub(transcriptService, 'listSegments', async () => [segment]);
    const { res } = await call(transcripts.getTranscript, { meeting: meeting() });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.segments[0].speakerName, 'Ali');
    assert.equal(res.body.data.language, 'en');
  });

  test('TC-TE-02 ?format=txt is a UTF-8 text download named after the meeting', async () => {
    stub(transcriptService, 'listSegments', async () => [segment]);
    const { res } = await call(transcripts.getTranscript, { meeting: meeting(), query: { format: 'txt' } });
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(res.headers['content-disposition'], 'attachment; filename="transcript-abc-defg-hij.txt"');
    assert.ok(res.body.startsWith('﻿'), 'BOM so Notepad shows Urdu correctly');
    assert.match(res.body, /\[00:05\] Ali: Ship it/);
  });

  test('TC-TE-03 a meeting that was not transcribed answers 404 TRANSCRIPT_NOT_ENABLED', async () => {
    const { err } = await call(transcripts.getTranscript, { meeting: meeting({ transcript: { enabled: false } }) });
    assert.equal(err.code, 'TRANSCRIPT_NOT_ENABLED');
  });
});

describe('Minutes endpoint', () => {
  test('TC-TE-04 returns the minutes, or NOT_STARTED when none exist yet', async () => {
    stub(minutesService, 'getMinutes', async () => readyMinutes);
    let { res } = await call(transcripts.getMinutes, { meeting: meeting() });
    assert.equal(res.body.data.minutes.status, 'READY');
    assert.deepEqual(res.body.data.minutes.decisions, ['Ship Friday']);
    restoreAll();
    stub(minutesService, 'getMinutes', async () => null);
    ({ res } = await call(transcripts.getMinutes, { meeting: meeting() }));
    assert.equal(res.body.data.minutes.status, 'NOT_STARTED');
  });

  test('TC-TE-05 the minutes download works only when they are READY', async () => {
    stub(minutesService, 'getMinutes', async () => readyMinutes);
    const { res } = await call(transcripts.getMinutes, { meeting: meeting(), query: { format: 'txt' } });
    assert.equal(res.headers['content-disposition'], 'attachment; filename="minutes-abc-defg-hij.txt"');
    assert.match(res.body, /Tag build — Ali/);
    restoreAll();
    stub(minutesService, 'getMinutes', async () => ({ ...readyMinutes, status: 'PENDING' }));
    const pending = await call(transcripts.getMinutes, { meeting: meeting(), query: { format: 'txt' } });
    assert.equal(pending.err.code, 'MINUTES_NOT_READY');
  });

  test('TC-TE-06 regenerate starts a forced rewrite in the background and answers 202', async () => {
    const gen = stub(minutesService, 'generateForMeeting', spy(async () => ({})));
    const { res } = await call(transcripts.regenerateMinutes, { meeting: meeting() });
    assert.equal(res.statusCode, 202);
    assert.deepEqual(gen.calls[0][1], { force: true });
  });

  test('TC-TE-07 regenerate is refused while the meeting is still running', async () => {
    const gen = stub(minutesService, 'generateForMeeting', spy(async () => ({})));
    const { err } = await call(transcripts.regenerateMinutes, { meeting: meeting({ status: 'ACTIVE' }) });
    assert.equal(err.code, 'MEETING_NOT_ENDED');
    assert.equal(gen.calls.length, 0);
  });
});

// ------------------------------------------------------------
describe('Transcript settings on a meeting', () => {
  test('TC-TE-08 creating a meeting passes the transcript choice to the service', async () => {
    const created = meeting({ status: 'CREATED' });
    created.populate = async () => created;
    const create = stub(meetingService, 'createMeeting', spy(async () => created));
    await invoke(ctrl.createMeeting, { user: host, body: { title: 'T', transcriptEnabled: true, transcriptLanguage: 'ur' } });
    assert.equal(create.calls[0][0].transcriptEnabled, true);
    assert.equal(create.calls[0][0].transcriptLanguage, 'ur');
  });

  test('TC-TE-09 the host can turn transcription on (language defaults to the meeting language) and off', async () => {
    const m = meeting({ status: 'SCHEDULED', sourceLanguage: 'ur', transcript: { enabled: false, language: null } });
    await invoke(ctrl.updateMeeting, { user: host, meeting: m, body: { transcriptEnabled: true } });
    assert.deepEqual({ enabled: m.transcript.enabled, language: m.transcript.language }, { enabled: true, language: 'ur' });
    await invoke(ctrl.updateMeeting, { user: host, meeting: m, body: { transcriptEnabled: false } });
    assert.equal(m.transcript.enabled, false);
  });

  test('TC-TE-10 transcript settings cannot change after the meeting is over', async () => {
    const { err } = await invoke(ctrl.updateMeeting, { user: host, meeting: meeting(), body: { transcriptEnabled: false } });
    assert.equal(err.code, 'MEETING_OVER');
  });

  test('TC-TE-11 the service stores the choice; off means no language', async () => {
    const created = [];
    stub(Meeting, 'create', async (doc) => {
      created.push(doc);
      return doc;
    });
    await meetingService.createMeeting({ hostId, transcriptEnabled: true, sourceLanguage: 'ar' });
    await meetingService.createMeeting({ hostId, transcriptEnabled: true, transcriptLanguage: 'fr' });
    await meetingService.createMeeting({ hostId });
    assert.deepEqual(created.map((d) => d.transcript), [
      { enabled: true, language: 'ar' },
      { enabled: true, language: 'fr' },
      { enabled: false, language: null },
    ]);
  });

  test('TC-TE-12 public meeting data shows the transcript setting', () => {
    const pub = meetingService.toPublic(meeting({ transcript: { enabled: true, language: null }, sourceLanguage: 'ur' }), hostId);
    assert.deepEqual(pub.transcript, { enabled: true, language: 'ur' });
  });

  test('TC-TE-13 validation: booleans only, supported languages only', async () => {
    assert.equal((await runValidators(createMeetingValidation, { body: { transcriptEnabled: true, transcriptLanguage: 'ur' } })).ok, true);
    assert.equal((await runValidators(createMeetingValidation, { body: { transcriptEnabled: 'yes' } })).ok, false);
    assert.equal((await runValidators(createMeetingValidation, { body: { transcriptLanguage: 'xx' } })).ok, false);
    assert.equal((await runValidators(updateMeetingValidation, { body: { transcriptEnabled: false } })).ok, true);
    assert.equal((await runValidators(updateMeetingValidation, { body: { transcriptLanguage: 'klingon' } })).ok, false);
  });
});

// ------------------------------------------------------------
describe('Minutes recovery after a restart', () => {
  test('TC-TE-14 ended meetings without minutes are processed; ones with a document are skipped', async () => {
    stub(config, 'NODE_ENV', 'development');
    const a = new mongoose.Types.ObjectId();
    const b = new mongoose.Types.ObjectId();
    let filter;
    stub(Meeting, 'find', (f) => {
      filter = f;
      return query([{ _id: a }, { _id: b }]);
    });
    stub(MeetingMinutes, 'find', () => query([{ meeting: b, status: 'READY' }]));
    stub(Meeting, 'findById', async (id) => meeting({ _id: id }));
    const processed = [];
    stub(MeetingMinutes, 'findOne', async () => null);
    stub(MeetingMinutes, 'findOneAndUpdate', async () => ({ save: async () => {} }));
    stub(transcriptService, 'listSegments', async (m) => {
      processed.push(String(m._id));
      return [];
    });
    stub(transcriptService, 'saveFullTranscript', async () => ({}));
    const count = await minutesService.recoverMissing(new Date('2026-11-17T12:00:00Z'));
    assert.equal(count, 1);
    assert.deepEqual(processed, [String(a)]);
    assert.equal(filter.status, 'ENDED');
    assert.equal(filter['transcript.enabled'], true);
  });

  test('TC-TE-14a a stale PENDING minutes record is retried after a restart', async () => {
    stub(config, 'NODE_ENV', 'development');
    const id = new mongoose.Types.ObjectId();
    const now = new Date('2026-11-17T12:00:00Z');
    stub(Meeting, 'find', () => query([{ _id: id }]));
    stub(MeetingMinutes, 'find', () =>
      query([{ meeting: id, status: 'PENDING', updatedAt: new Date(now.getTime() - 11 * 60 * 1000) }])
    );
    stub(Meeting, 'findById', async () => meeting());
    const processed = [];
    stub(MeetingMinutes, 'findOne', async () => null);
    stub(MeetingMinutes, 'findOneAndUpdate', async () => ({ save: async () => {} }));
    stub(transcriptService, 'listSegments', async () => {
      processed.push(true);
      return [];
    });
    stub(transcriptService, 'saveFullTranscript', async () => ({}));
    const count = await minutesService.recoverMissing(now);
    assert.equal(count, 1);
    assert.deepEqual(processed, [true]);
  });

  test('TC-TE-14b setup failures are retried once the provider is configured', async () => {
    stub(config, 'NODE_ENV', 'development');
    const id = new mongoose.Types.ObjectId();
    const now = new Date('2026-11-17T12:00:00Z');
    stub(Meeting, 'find', () => query([{ _id: id }]));
    stub(MeetingMinutes, 'find', () =>
      query([{
        meeting: id,
        status: 'FAILED',
        error: 'Meeting minutes are not configured (set MINUTES_PROVIDER and its API key).',
      }])
    );
    stub(providers, 'current', () => ({ isConfigured: () => true }));
    stub(Meeting, 'findById', async () => meeting());
    const processed = [];
    stub(MeetingMinutes, 'findOne', async () => null);
    stub(MeetingMinutes, 'findOneAndUpdate', async () => ({ save: async () => {} }));
    stub(transcriptService, 'listSegments', async () => {
      processed.push(true);
      return [];
    });
    stub(transcriptService, 'saveFullTranscript', async () => ({}));
    const count = await minutesService.recoverMissing(now);
    assert.equal(count, 1);
    assert.deepEqual(processed, [true]);
  });

  test('TC-TE-14c other permanent failures are not retried automatically', async () => {
    stub(config, 'NODE_ENV', 'development');
    const id = new mongoose.Types.ObjectId();
    stub(Meeting, 'find', () => query([{ _id: id }]));
    stub(MeetingMinutes, 'find', () =>
      query([{ meeting: id, status: 'FAILED', error: 'Invalid request.' }])
    );
    stub(providers, 'current', () => ({ isConfigured: () => true }));
    const findById = stub(Meeting, 'findById', spy(async () => meeting()));
    assert.equal(await minutesService.recoverMissing(new Date('2026-11-17T12:00:00Z')), 0);
    assert.equal(findById.calls.length, 0);
  });

  test('TC-TE-15 recovery never runs under tests', async () => {
    const find = stub(Meeting, 'find', spy(() => query([])));
    assert.equal(await minutesService.recoverMissing(), 0);
    assert.equal(find.calls.length, 0);
  });
});

// ------------------------------------------------------------
describe('Recording channels', () => {
  test('TC-TE-16 the recording puts the translation agent on its own audio channel', async () => {
    for (const [k, v] of Object.entries({
      LIVEKIT_URL: 'wss://lk.test', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's',
      MEETING_RECORDINGS_S3_BUCKET: 'b', MEETING_RECORDINGS_S3_REGION: 'r',
      MEETING_RECORDINGS_S3_ACCESS_KEY: 'a', MEETING_RECORDINGS_S3_SECRET: 'x',
    })) stub(config, k, v);
    const start = stub(EgressClient.prototype, 'startRoomCompositeEgress', spy(async () => ({ egressId: 'EG_1' })));
    const out = await livekitService.startRecording('abc-defg-hij', 'abc-defg-hij');
    const [room, output, opts] = start.calls[0];
    assert.equal(room, 'abc-defg-hij');
    assert.match(output.file.filepath, /^meetings\/abc-defg-hij\/.+\.mp4$/);
    assert.deepEqual(opts, { audioMixing: 1 }, 'DUAL_CHANNEL_AGENT');
    assert.equal(out.egress.egressId, 'EG_1');
  });
});
