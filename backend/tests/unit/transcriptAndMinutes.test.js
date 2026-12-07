/**
 * Unit tests — transcript capture, minutes generation and their access rules.
 *   controllers/internalController.js   (agent → backend)
 *   services/transcriptService.js
 *   services/minutesService.js
 *   services/minutes/geminiProvider.js
 *   middleware/meetingAuth.js requireAttendee
 * No database and no network: models and fetch are stubbed.
 */
const { stub, restoreAll, spy, query, invoke, config } = require('./_setup');
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Meeting = require('../../models/Meeting');
const MeetingMinutes = require('../../models/MeetingMinutes');
const Transcript = require('../../models/Transcript');
const TranscriptSegment = require('../../models/TranscriptSegment');
const transcriptService = require('../../services/transcriptService');
const translationService = require('../../services/translationService');
const minutesService = require('../../services/minutesService');
const providers = require('../../services/minutes');
const gemini = require('../../services/minutes/geminiProvider');
const internal = require('../../controllers/internalController');
const { requireAttendee } = require('../../middleware/meetingAuth');

beforeEach(() => {
  stub(translationService, 'getSupportedLanguages', async () => [
    { code: 'en' },
    { code: 'ur' },
    { code: 'ar' },
    { code: 'fr' },
    { code: 'es' },
    { code: 'de' },
    { code: 'zh' },
    { code: 'hi' },
  ]);
});
afterEach(restoreAll);

const hostId = new mongoose.Types.ObjectId();
const guestId = new mongoose.Types.ObjectId();
const meeting = (overrides = {}) =>
  new Meeting({
    meetingId: 'abc-defg-hij',
    roomName: 'abc-defg-hij',
    title: 'Sprint review',
    hostId,
    status: 'ACTIVE',
    startedAt: new Date('2026-11-17T10:00:00Z'),
    transcript: { enabled: true, language: 'en' },
    ...overrides,
  });

const sentence = (overrides = {}) => ({
  clientId: 'translator:u1:1:1',
  speakerId: String(guestId),
  speakerName: 'Ali',
  sourceLanguage: 'ur',
  originalText: 'ہم جمعہ کو ریلیز کریں گے',
  language: 'en',
  text: 'We will release on Friday',
  startedAt: '2026-11-17T10:01:05Z',
  endedAt: '2026-11-17T10:01:08Z',
  ...overrides,
});

// ------------------------------------------------------------
describe('Agent authentication (/api/internal)', () => {
  const withSecret = (header) => ({ get: (name) => (name === 'Authorization' ? header : undefined) });

  test('TC-TX-01 the right shared secret is accepted', async () => {
    stub(config, 'AGENT_INTERNAL_SECRET', 's3cret-value');
    const { err } = await invoke(internal.requireAgentSecret, withSecret('Bearer s3cret-value'));
    assert.equal(err, undefined);
  });

  test('TC-TX-02 a wrong or missing secret is refused with 401', async () => {
    stub(config, 'AGENT_INTERNAL_SECRET', 's3cret-value');
    for (const header of ['Bearer wrong-value!', 'Bearer ', undefined]) {
      const { err } = await invoke(internal.requireAgentSecret, withSecret(header));
      assert.equal(err.statusCode, 401);
    }
  });

  test('TC-TX-03 with no secret configured the internal API is off (503)', async () => {
    stub(config, 'AGENT_INTERNAL_SECRET', null);
    const { err } = await invoke(internal.requireAgentSecret, withSecret('Bearer anything'));
    assert.equal(err.code, 'INTERNAL_NOT_CONFIGURED');
  });

  test('TC-TX-04 the agent can read whether a meeting is transcribed, and in which language', async () => {
    const { res } = await invoke(internal.getMeetingConfig, { meeting: meeting({ transcript: { enabled: true, language: 'ur' } }) });
    assert.deepEqual(res.body.data.transcript, { enabled: true, language: 'ur' });
    assert.deepEqual(res.body.data.supportedLanguages, ['en', 'ur', 'ar', 'fr', 'es', 'de', 'zh', 'hi']);
  });
});

// ------------------------------------------------------------
describe('Saving sentences', () => {
  test('TC-TX-05 a valid sentence is cleaned and kept', () => {
    const clean = internal.cleanSegment(sentence({ speakerName: '  Ali  ' }));
    assert.equal(clean.speakerName, 'Ali');
    assert.ok(clean.startedAt instanceof Date);
    assert.equal(clean.text, 'We will release on Friday');
  });

  test('TC-TX-05a a catalog language is accepted for a translated transcript', () => {
    const clean = internal.cleanSegment(sentence({ language: 'pt-PT' }), new Set(['ur', 'pt-PT']));
    assert.equal(clean.language, 'pt-PT');
  });

  test('TC-TX-06 bad sentences are rejected: no text, agent speaker, bad language, bad date', () => {
    assert.equal(internal.cleanSegment(sentence({ originalText: '   ' })), null);
    assert.equal(internal.cleanSegment(sentence({ speakerId: 'translator' })), null);
    assert.equal(internal.cleanSegment(sentence({ language: 'xx' })), null);
    assert.equal(internal.cleanSegment(sentence({ startedAt: 'not a date' })), null);
    assert.equal(internal.cleanSegment(null), null);
  });

  test('TC-TX-07 a missing translation falls back to the original text', () => {
    assert.equal(internal.cleanSegment(sentence({ text: '' })).text, 'ہم جمعہ کو ریلیز کریں گے');
  });

  test('TC-TX-08 a batch is stored and invalid entries are counted as rejected', async () => {
    const save = stub(transcriptService, 'saveSegments', spy(async (_m, segs) => segs.length));
    const { res } = await invoke(internal.saveTranscript, {
      meeting: meeting(),
      body: { segments: [sentence(), sentence({ clientId: 'x', originalText: '' })] },
    });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body.data, { received: 2, rejected: 1, stored: 1 });
    assert.equal(save.calls[0][1].length, 1);
  });

  test('TC-TX-09 an empty or oversized batch is refused', async () => {
    for (const segments of [[], Array.from({ length: 51 }, () => sentence()), 'nope']) {
      const { err } = await invoke(internal.saveTranscript, { meeting: meeting(), body: { segments } });
      assert.equal(err.statusCode, 422);
    }
  });

  test('TC-TX-10 sentences are refused when the meeting is not transcribing', async () => {
    const { err } = await invoke(internal.saveTranscript, {
      meeting: meeting({ transcript: { enabled: false } }),
      body: { segments: [sentence()] },
    });
    assert.equal(err.code, 'TRANSCRIPT_NOT_ACCEPTING');
  });

  test('TC-TX-11 a meeting accepts sentences while active and briefly after it ends', () => {
    const now = Date.now();
    assert.equal(transcriptService.acceptsSegments(meeting(), now), true);
    assert.equal(transcriptService.acceptsSegments(meeting({ status: 'ENDED', endedAt: new Date(now - 30_000) }), now), true);
    assert.equal(transcriptService.acceptsSegments(meeting({ status: 'ENDED', endedAt: new Date(now - 10 * 60_000) }), now), false);
    assert.equal(transcriptService.acceptsSegments(meeting({ status: 'CREATED' }), now), false);
  });

  test('TC-TX-12 duplicate sentences from a retried upload are skipped, not an error', async () => {
    stub(require('../../models/TranscriptSegment'), 'insertMany', async () => {
      const err = new Error('dup');
      err.writeErrors = [{ code: 11000 }];
      err.insertedDocs = [{}];
      throw err;
    });
    assert.equal(await transcriptService.saveSegments(meeting(), [sentence(), sentence()]), 1);
  });
});

// ------------------------------------------------------------
describe('Transcript text', () => {
  const segs = [
    { ...sentence(), startedAt: new Date('2026-11-17T10:01:05Z') },
    { ...sentence({ speakerName: 'Sara', text: 'Agreed.' }), startedAt: new Date('2026-11-17T11:02:03Z') },
  ];

  test('TC-TX-13 lines are "[time] Name: text", timed from the meeting start', () => {
    assert.deepEqual(transcriptService.toLines(meeting(), segs), [
      '[01:05] Ali: We will release on Friday',
      '[1:02:03] Sara: Agreed.',
    ]);
  });

  test('TC-TX-14 the download has a header and says so when nothing was said', () => {
    const text = transcriptService.toText(meeting(), segs);
    assert.match(text, /^Transcript — Sprint review/);
    assert.match(text, /Language: English/);
    assert.match(transcriptService.toText(meeting(), []), /No speech was transcribed/);
  });

  test('TC-TX-14a a full transcript is upserted with chronological text and segment metadata', async () => {
    const ordered = [...segs].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
    stub(TranscriptSegment, 'find', () => query(ordered));
    const upsert = stub(Transcript, 'findOneAndUpdate', spy(async (_filter, update) => update.$set));
    const saved = await transcriptService.saveFullTranscript(meeting());

    assert.equal(saved.segmentCount, 2);
    assert.equal(saved.status, 'READY');
    assert.equal(saved.language, 'en');
    assert.match(saved.text, /Ali: We will release on Friday[\s\S]*Sara: Agreed\./);
    assert.deepEqual(upsert.calls[0][2], { upsert: true, new: true, setDefaultsOnInsert: true });
    assert.equal(Transcript.collection.name, 'transcripts');
  });

  test('TC-TX-14b restart recovery rebuilds a missing full transcript', async () => {
    const id = new mongoose.Types.ObjectId();
    stub(config, 'NODE_ENV', 'development');
    stub(Meeting, 'find', () => query([{ _id: id }]));
    stub(Meeting, 'findById', async () => meeting({ _id: id, status: 'ENDED', endedAt: new Date() }));
    stub(Transcript, 'find', () => query([]));
    stub(Transcript, 'findOneAndUpdate', spy(async (_filter, update) => update.$set));
    stub(TranscriptSegment, 'find', () => query(segs));

    assert.equal(await transcriptService.recoverMissing(new Date()), 1);
  });
});

// ------------------------------------------------------------
describe('Who can read the transcript and minutes', () => {
  const run = (m, user) => invoke(requireAttendee, { meeting: m, user: { _id: user } });

  test('TC-TX-15 the host and people who attended can; anyone else cannot', async () => {
    const m = meeting({ participants: [{ userId: guestId, displayName: 'Ali' }] });
    assert.equal((await run(m, hostId)).err, undefined);
    assert.equal((await run(m, guestId)).err, undefined);
    assert.equal((await run(m, new mongoose.Types.ObjectId())).err.code, 'NOT_ATTENDEE');
  });
});

// ------------------------------------------------------------
describe('Writing the minutes', () => {
  /** In-memory MeetingMinutes document with a save() that records state. */
  const minutesDoc = (fields = {}) => ({ status: 'PENDING', ...fields, save: async function () { return this; } });

  const prepare = ({
    existing = null,
    segments = [sentence()],
    provider,
    saveTranscript = async () => ({}),
  } = {}) => {
    stub(MeetingMinutes, 'findOne', async () => existing);
    const doc = minutesDoc();
    stub(MeetingMinutes, 'findOneAndUpdate', async () => doc);
    stub(transcriptService, 'listSegments', async () => segments);
    stub(transcriptService, 'saveFullTranscript', saveTranscript);
    stub(providers, 'current', () => provider);
    return doc;
  };

  const provider = (generate) => ({ name: 'fake', model: () => 'm1', isConfigured: () => true, generate });

  test('TC-TX-16 minutes are written from the transcript and saved as READY', async () => {
    const generate = spy(async () => ({
      summary: 'Release planned.',
      keyPoints: ['Release'],
      decisions: ['Ship Friday'],
      actionItems: [{ task: 'Tag the build', owner: 'Ali', dueDate: 'Friday' }],
      openQuestions: [],
    }));
    const doc = prepare({ provider: provider(generate) });
    await minutesService.generateForMeeting(meeting());
    assert.equal(doc.status, 'READY');
    assert.equal(doc.generatedBy, 'fake:m1');
    assert.deepEqual(doc.actionItems, [{ task: 'Tag the build', owner: 'Ali', dueDate: 'Friday' }]);
    assert.equal(generate.calls[0][0].languageLabel, 'English');
    assert.match(generate.calls[0][0].lines[0], /Ali: We will release on Friday/);
  });

  test('TC-TX-17 a meeting with no speech gets EMPTY minutes, without calling the AI', async () => {
    const generate = spy(async () => ({}));
    const doc = prepare({ segments: [], provider: provider(generate) });
    await minutesService.generateForMeeting(meeting());
    assert.equal(doc.status, 'EMPTY');
    assert.equal(generate.calls.length, 0);
  });

  test('TC-TX-18 no configured provider is recorded as FAILED with a clear reason', async () => {
    const doc = prepare({ provider: null });
    await minutesService.generateForMeeting(meeting());
    assert.equal(doc.status, 'FAILED');
    assert.match(doc.error, /not configured/);
  });

  test('TC-TX-19 a rate-limited provider is retried, then succeeds', async () => {
    let calls = 0;
    const delays = [];
    const generate = async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('429'), { retryable: true });
      return { summary: 'ok' };
    };
    const doc = prepare({ provider: provider(generate) });
    await minutesService.generateForMeeting(meeting(), {
      sleepFn: async (delay) => delays.push(delay),
      randomFn: () => 0.5,
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [1000, 2000]);
    assert.equal(doc.status, 'READY');
  });

  test('TC-TX-19a transcript persistence completes before Gemini is called', async () => {
    const order = [];
    const generate = async () => {
      order.push('gemini');
      return { summary: 'ok' };
    };
    prepare({
      provider: provider(generate),
      saveTranscript: async () => order.push('saved'),
    });
    await minutesService.generateForMeeting(meeting());
    assert.deepEqual(order, ['saved', 'gemini']);
  });

  test('TC-TX-19b a transcript persistence failure prevents Gemini from running', async () => {
    const generate = spy(async () => ({ summary: 'should not run' }));
    const doc = prepare({
      provider: provider(generate),
      saveTranscript: async () => {
        throw new Error('transcript database unavailable');
      },
    });
    await minutesService.generateForMeeting(meeting());
    assert.equal(doc.status, 'FAILED');
    assert.match(doc.error, /transcript database unavailable/);
    assert.equal(generate.calls.length, 0);
  });

  test('TC-TX-19c Gemini falls back to the configured secondary model', async () => {
    stub(config, 'GEMINI_FALLBACK_MODEL', 'secondary-model');
    const calls = [];
    const geminiProvider = {
      name: 'gemini',
      model: () => 'primary-model',
      isConfigured: () => true,
      generate: async (_input, options) => {
        calls.push(options?.model);
        if (!options?.model) throw Object.assign(new Error('primary unavailable'), { retryable: false });
        return { summary: 'secondary succeeded' };
      },
    };
    const doc = prepare({ provider: geminiProvider });
    await minutesService.generateForMeeting(meeting());
    assert.deepEqual(calls, [undefined, 'secondary-model']);
    assert.equal(doc.status, 'READY');
    assert.equal(doc.generatedBy, 'gemini:secondary-model');
  });

  test('TC-TX-20 a permanent provider error is not retried and is saved as FAILED', async () => {
    let calls = 0;
    const generate = async () => {
      calls += 1;
      throw Object.assign(new Error('bad key'), { retryable: false });
    };
    const doc = prepare({ provider: provider(generate) });
    await minutesService.generateForMeeting(meeting(), { sleepFn: async () => {} });
    assert.equal(calls, 1);
    assert.equal(doc.status, 'FAILED');
    assert.equal(doc.error, 'bad key');
  });

  test('TC-TX-21 ready minutes are not rewritten unless forced; untranscribed meetings are skipped', async () => {
    const ready = minutesDoc({ status: 'READY' });
    const generate = spy(async () => ({ summary: 'new' }));
    prepare({ existing: ready, provider: provider(generate) });
    assert.equal(await minutesService.generateForMeeting(meeting()), ready);
    assert.equal(generate.calls.length, 0);
    await minutesService.generateForMeeting(meeting(), { force: true });
    assert.equal(generate.calls.length, 1);
    assert.equal(await minutesService.generateForMeeting(meeting({ transcript: { enabled: false } })), null);
  });

  test('TC-TX-22 provider output is reduced to the stored shape', () => {
    const out = minutesService.normalize({
      summary: '  S  ',
      keyPoints: ['a', '', 5, ' b '],
      actionItems: [{ task: '' }, { task: 'Do it', owner: '' }],
    });
    assert.deepEqual(out, {
      summary: 'S',
      keyPoints: ['a', 'b'],
      decisions: [],
      actionItems: [{ task: 'Do it', owner: null, dueDate: null }],
      openQuestions: [],
    });
  });

  test('TC-TX-23 the minutes download lists every section', () => {
    const text = minutesService.toText(meeting(), {
      summary: 'Release planned.',
      keyPoints: ['Release'],
      decisions: ['Ship Friday'],
      actionItems: [{ task: 'Tag the build', owner: 'Ali', dueDate: 'Friday' }],
      openQuestions: ['Who tests?'],
      generatedBy: 'gemini:x',
    });
    for (const part of ['Summary', 'Key points', 'Decisions', 'Tag the build — Ali (due: Friday)', 'Who tests?']) {
      assert.ok(text.includes(part), part);
    }
  });

  test('TC-TX-24 minutes are never scheduled under tests or for untranscribed meetings', () => {
    assert.equal(minutesService.scheduleForMeeting(meeting()), false); // NODE_ENV=test
    assert.equal(minutesService.scheduleForMeeting(meeting({ transcript: { enabled: false } })), false);
  });
});

// ------------------------------------------------------------
describe('Gemini provider', () => {
  const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });

  test('TC-TX-25 sends the transcript with a JSON schema and parses the reply', async () => {
    stub(config, 'GEMINI_API_KEY', 'test-key');
    stub(config, 'GEMINI_MODEL', 'flash-model');
    const fetchFn = spy(
      reply(200, { candidates: [{ content: { parts: [{ text: '{"summary":"S","keyPoints":[]}' }] } }] })
    );
    const out = await gemini.generate({ title: 'T', languageLabel: 'Urdu', lines: ['[00:01] Ali: hi'] }, { fetchFn });
    assert.equal(out.summary, 'S');
    const [url, opts] = fetchFn.calls[0];
    assert.match(url, /models\/flash-model:generateContent$/);
    assert.equal(opts.headers['x-goog-api-key'], 'test-key');
    const body = JSON.parse(opts.body);
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.match(body.systemInstruction.parts[0].text, /Urdu/);
    assert.match(body.contents[0].parts[0].text, /Ali: hi/);
  });

  test('TC-TX-26 rate limits are retryable; a bad request is not; no key fails fast', async () => {
    stub(config, 'GEMINI_API_KEY', 'test-key');
    const input = { title: 'T', languageLabel: 'English', lines: [] };
    await assert.rejects(gemini.generate(input, { fetchFn: reply(429, { error: { message: 'quota' } }) }), (e) => e.retryable === true);
    await assert.rejects(gemini.generate(input, { fetchFn: reply(500, { error: { message: 'server' } }) }), (e) => e.retryable === true);
    await assert.rejects(gemini.generate(input, { fetchFn: reply(503, { error: { message: 'unavailable' } }) }), (e) => e.retryable === true);
    await assert.rejects(gemini.generate(input, { fetchFn: reply(502, { error: { message: 'bad gateway' } }) }), (e) => e.retryable === false);
    await assert.rejects(gemini.generate(input, { fetchFn: reply(400, { error: { message: 'bad' } }) }), (e) => e.retryable === false);
    stub(config, 'GEMINI_API_KEY', null);
    await assert.rejects(gemini.generate(input, { fetchFn: reply(200, {}) }), /GEMINI_API_KEY/);
  });

  test('TC-TX-27 a blocked or empty reply is reported, not saved as minutes', async () => {
    stub(config, 'GEMINI_API_KEY', 'test-key');
    const fetchFn = reply(200, { promptFeedback: { blockReason: 'SAFETY' } });
    await assert.rejects(gemini.generate({ title: 'T', languageLabel: 'English', lines: [] }, { fetchFn }), /SAFETY/);
  });
});
