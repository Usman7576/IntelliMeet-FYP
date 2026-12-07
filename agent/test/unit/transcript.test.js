/**
 * Unit tests — transcript capture in the agent
 *   src/roomAgent.js     (recognise every speaker while transcribing; record sentences)
 *   src/backendClient.js (read settings; upload sentences)
 */
const { log, reset, quiet, tick, rtc, FakeTranslateClient } = require('./_fakes');
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const { RoomAgent } = require('../../src/roomAgent');
const { fetchTranscriptConfig, createTranscriptUploader } = require('../../src/backendClient');

const micTrack = { kind: rtc.TrackKind.KIND_AUDIO };
const micPub = { source: rtc.TrackSource.SOURCE_MICROPHONE, name: 'microphone' };

describe('Transcript capture (host turned transcription on)', () => {
  let agent;
  let sentences;
  let unquiet;
  beforeEach(async () => {
    reset();
    unquiet = quiet();
    config.TARGET_LANGUAGES = [];
    config.SOURCE_LANGUAGE = 'en';
    config.ROOM_NAME = 'abc-defg-hij';
    sentences = [];
    agent = new RoomAgent({ onTranscript: (s) => sentences.push(s) });
    agent.room.remoteParticipants.set('alice', { identity: 'alice', name: 'Alice' });
    await agent.connect('wss://unit.test', 'agent-token');
  });
  afterEach(async () => {
    await agent.shutdown();
    unquiet();
  });
  const settle = async () => {
    await agent.reconciling;
    await tick(5);
    await agent.reconciling;
  };
  const speak = (identity) => agent.room.emit(rtc.RoomEvent.TrackSubscribed, micTrack, micPub, { identity });

  test('TC-TS-01 with transcription on, a speaker nobody listens to is still recognised', async () => {
    agent.setTranscript({ enabled: true, language: 'ur' });
    speak('alice');
    await settle();
    assert.equal(agent.recognizers.size, 1);
    assert.equal(log.published.length, 0, 'the transcript language gets text only, no voice track');
  });

  test('TC-TS-02 a finished sentence is recorded in the transcript language with speaker and times', async () => {
    FakeTranslateClient.responses = { ur: 'ہم جمعہ کو بھیجیں گے' };
    agent.setTranscript({ enabled: true, language: 'ur' });
    speak('alice');
    await settle();
    await agent.onFinal('alice', {
      text: 'We ship on Friday',
      finalAt: Date.parse('2026-11-17T10:00:05Z'),
      speechStartAt: Date.parse('2026-11-17T10:00:02Z'),
    });
    assert.equal(sentences.length, 1);
    const { clientId, ...rest } = sentences[0];
    assert.match(clientId, /^translator:alice:/);
    assert.deepEqual(rest, {
      speakerId: 'alice',
      speakerName: 'Alice',
      sourceLanguage: 'en',
      originalText: 'We ship on Friday',
      language: 'ur',
      text: 'ہم جمعہ کو بھیجیں گے',
      startedAt: '2026-11-17T10:00:02.000Z',
      endedAt: '2026-11-17T10:00:05.000Z',
    });
  });

  test("TC-TS-03 in the speaker's own language the recognised text is used directly", async () => {
    agent.setTranscript({ enabled: true, language: 'en' });
    speak('alice');
    await settle();
    assert.equal(agent.recognizers.size, 1);
    await agent.onFinal('alice', { text: 'Hello all', translations: new Map(), finalAt: Date.now(), speechStartAt: Date.now() - 900 });
    assert.equal(sentences[0].text, 'Hello all');
    assert.equal(sentences[0].language, 'en');
  });

  test('TC-TS-04 a missing translation keeps the original, labelled in its own language', async () => {
    agent.setTranscript({ enabled: true, language: 'ur' });
    speak('alice');
    await settle();
    agent.recordSentence('alice', {
      text: 'Okay',
      translations: new Map(),
      finalAt: Date.now(),
      speechStartAt: Date.now(),
    });
    assert.equal(sentences[0].text, 'Okay');
    assert.equal(sentences[0].language, 'en');
  });

  test('TC-TS-05 transcription off: nothing is recorded and idle speakers are released', async () => {
    agent.setTranscript({ enabled: true, language: 'ur' });
    speak('alice');
    await settle();
    agent.setTranscript({ enabled: false });
    await settle();
    assert.equal(agent.recognizers.size, 0);
    agent.onFinal('alice', { text: 'Hi', translations: new Map(), finalAt: Date.now(), speechStartAt: Date.now() });
    assert.equal(sentences.length, 0);
  });

  test('TC-TS-06 an unsupported transcript language leaves transcription off', () => {
    agent.setTranscript({ enabled: true, language: 'xx' });
    assert.deepEqual(agent.transcript, { enabled: false, language: null });
  });
});

// ------------------------------------------------------------
const fakeFetch = (responder) => {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
    const { status = 200, json = { success: true } } = (await responder(calls.length)) || {};
    return { ok: status < 400, status, json: async () => json };
  };
  fn.calls = calls;
  return fn;
};
const sentence = (n) => ({ clientId: `c${n}`, speakerId: 'u', originalText: `s${n}` });

describe('Backend client', () => {
  let unquiet;
  beforeEach(() => {
    unquiet = quiet();
    config.AGENT_INTERNAL_SECRET = 'secret';
    config.BACKEND_INTERNAL_URL = 'http://backend.test/api';
  });
  afterEach(() => unquiet());

  test('TC-TS-07 reads enabled + language, sending the shared secret', async () => {
    const fetchFn = fakeFetch(() => ({
      json: {
        data: {
          transcript: { enabled: true, language: 'ur' },
          supportedLanguages: ['en', 'ur', 'pt-PT'],
        },
      },
    }));
    assert.deepEqual(await fetchTranscriptConfig('abc-defg-hij', { fetchFn }), {
      enabled: true,
      language: 'ur',
      supportedLanguages: ['en', 'ur', 'pt-PT'],
    });
    assert.equal(fetchFn.calls[0].url, 'http://backend.test/api/internal/meetings/abc-defg-hij');
    assert.equal(fetchFn.calls[0].opts.headers.Authorization, 'Bearer secret');
  });

  test('TC-TS-08 any failure means transcription off, with a reason', async () => {
    const down = async () => {
      throw new Error('ECONNREFUSED');
    };
    assert.equal((await fetchTranscriptConfig('r', { fetchFn: down })).enabled, false);
    assert.equal((await fetchTranscriptConfig('r', { fetchFn: fakeFetch(() => ({ status: 404 })) })).reason, 'HTTP 404');
    config.AGENT_INTERNAL_SECRET = null;
    assert.match((await fetchTranscriptConfig('r', { fetchFn: down })).reason, /AGENT_INTERNAL_SECRET/);
  });

  test('TC-TS-09 buffered sentences are posted in one batch on close', async () => {
    const fetchFn = fakeFetch(() => ({ status: 201 }));
    const up = createTranscriptUploader('abc-defg-hij', { fetchFn, flushMs: 60_000 });
    up.add(sentence(1));
    up.add(sentence(2));
    await up.close();
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(fetchFn.calls[0].url, 'http://backend.test/api/internal/meetings/abc-defg-hij/transcript');
    assert.deepEqual(fetchFn.calls[0].body.segments.map((s) => s.clientId), ['c1', 'c2']);
    assert.equal(up.pending, 0);
  });

  test('TC-TS-10 a failed upload is kept and retried', async () => {
    const fetchFn = fakeFetch((n) => (n === 1 ? { status: 503 } : { status: 201 }));
    const up = createTranscriptUploader('r', { fetchFn, flushMs: 60_000 });
    up.add(sentence(1));
    await up.flush();
    assert.equal(fetchFn.calls.length, 1, 'first attempt failed, no progress, stop for now');
    assert.equal(up.pending, 1);
    await up.flush();
    assert.equal(up.pending, 0);
    assert.deepEqual(fetchFn.calls[1].body.segments.map((s) => s.clientId), ['c1']);
    await up.close();
  });

  test('TC-TS-11 a permanent refusal (meeting over) drops the batch instead of retrying forever', async () => {
    const fetchFn = fakeFetch(() => ({ status: 409 }));
    const up = createTranscriptUploader('r', { fetchFn, flushMs: 60_000 });
    up.add(sentence(1));
    await up.close();
    assert.equal(up.pending, 0);
    assert.equal(fetchFn.calls.length, 1);
  });

  test('TC-TS-12 large backlogs go out in batches of at most 20', async () => {
    const fetchFn = fakeFetch(() => ({ status: 201 }));
    const up = createTranscriptUploader('r', { fetchFn, flushMs: 60_000 });
    for (let i = 0; i < 45; i += 1) up.add(sentence(i));
    await up.flush(10);
    await up.close();
    assert.equal(up.pending, 0);
    assert.ok(fetchFn.calls.every((c) => c.body.segments.length <= 20));
    assert.equal(fetchFn.calls.reduce((n, c) => n + c.body.segments.length, 0), 45);
  });
});
