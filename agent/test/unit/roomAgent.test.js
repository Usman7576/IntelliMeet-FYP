/**
 * Unit tests — agent/src/roomAgent.js
 * Listener-driven translation routing: which speakers get a recogniser,
 * which translated tracks are published, and when they are torn down.
 */
const {
  log,
  reset,
  quiet,
  tick,
  rtc,
  FakeTranscribeStreamingClient,
  FakePollyClient,
  FakeTranslateClient,
} = require('./_fakes');
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const { RoomAgent, trackNameFor } = require('../../src/roomAgent');

let agent;
let unquiet;
beforeEach(async () => {
  reset();
  unquiet = quiet();
  config.TARGET_LANGUAGES = [];
  config.SOURCE_LANGUAGE = 'en';
  config.ROOM_NAME = 'abc-defg-hij';
  agent = new RoomAgent();
  await agent.connect('wss://unit.test', 'agent-token');
});
afterEach(async () => {
  await agent.shutdown();
  unquiet();
});

const room = () => agent.room;
const presence = (identity, body) =>
  room().emit(rtc.RoomEvent.DataReceived, Buffer.from(JSON.stringify(body)), { identity }, 0, 'ai-presence');
const micTrack = { kind: rtc.TrackKind.KIND_AUDIO };
const micPub = (name = 'microphone') => ({ source: rtc.TrackSource.SOURCE_MICROPHONE, name });
const speaker = (identity) => room().emit(rtc.RoomEvent.TrackSubscribed, micTrack, micPub(), { identity });
const settle = async () => {
  await agent.reconciling;
  await tick(5);
  await agent.reconciling;
};

// ============================================================
describe('Connecting and identifying itself', () => {
  test('TC-RA-01 joins the room with auto-subscribe on', () => {
    assert.equal(room().connectedWith.url, 'wss://unit.test');
    assert.equal(room().connectedWith.token, 'agent-token');
    assert.equal(room().connectedWith.opts.autoSubscribe, true);
  });

  test('TC-RA-02 recognises its own identity (and numbered copies) as the agent', () => {
    assert.equal(agent.isAgent('translator'), true);
    assert.equal(agent.isAgent('translator-2'), true);
    assert.equal(agent.isAgent('alice'), false);
    assert.equal(agent.isAgent(undefined), false);
  });

  test('TC-RA-03 translated track names follow translation:<speaker>:<lang>', () => {
    assert.equal(trackNameFor('alice', 'ur'), 'translation:alice:ur');
  });
});

// ============================================================
describe('Presence messages (each listener says what they speak and want to hear)', () => {
  test('TC-RA-04 a presence message is recorded with speak / hear / on', () => {
    presence('bob', { on: true, speak: 'en', hear: 'ur' });
    const p = agent.presence.get('bob');
    assert.deepEqual({ on: p.on, speak: p.speak, hear: p.hear }, { on: true, speak: 'en', hear: 'ur' });
  });

  test('TC-RA-05 the older "lang" field is still accepted as the spoken language', () => {
    presence('bob', { on: true, lang: 'fr' });
    assert.equal(agent.presence.get('bob').speak, 'fr');
  });

  test('TC-RA-06 malformed or non-object presence is ignored', () => {
    room().emit(rtc.RoomEvent.DataReceived, Buffer.from('{oops'), { identity: 'bob' }, 0, 'ai-presence');
    room().emit(rtc.RoomEvent.DataReceived, Buffer.from('42'), { identity: 'bob' }, 0, 'ai-presence');
    assert.equal(agent.presence.has('bob'), false);
  });

  test('TC-RA-07 data on other topics, or from the agent itself, is ignored', () => {
    room().emit(rtc.RoomEvent.DataReceived, Buffer.from('{"on":true}'), { identity: 'bob' }, 0, 'chat');
    room().emit(rtc.RoomEvent.DataReceived, Buffer.from('{"on":true}'), { identity: 'translator' }, 0, 'ai-presence');
    assert.equal(agent.presence.size, 0);
  });

  test("TC-RA-08 a speaker's language comes from presence, else the configured default", () => {
    presence('alice', { on: true, speak: 'ur' });
    assert.equal(agent.speakLanguageOf('alice'), 'ur');
    presence('carol', { on: true, speak: 'klingon' });
    assert.equal(agent.speakLanguageOf('carol'), 'en');
    assert.equal(agent.speakLanguageOf('nobody'), 'en');
  });
});

// ============================================================
describe('Which translations a speaker needs', () => {
  test('TC-RA-09 one language per listener who has AI on', () => {
    presence('alice', { on: true, speak: 'en', hear: 'en' });
    presence('bob', { on: true, speak: 'ur', hear: 'ur' });
    presence('carol', { on: true, speak: 'fr', hear: 'fr' });
    assert.deepEqual([...agent.targetLanguagesFor('alice')].sort(), ['fr', 'ur']);
  });

  test('TC-RA-10 never translates a speaker into their own language, or for themselves', () => {
    presence('alice', { on: true, speak: 'ur', hear: 'fr' });
    presence('bob', { on: true, speak: 'ur', hear: 'ur' });
    assert.deepEqual([...agent.targetLanguagesFor('alice')], []);
  });

  test('TC-RA-11 listeners with AI off are ignored', () => {
    presence('bob', { on: false, hear: 'ur' });
    assert.deepEqual([...agent.targetLanguagesFor('alice')], []);
  });

  test('TC-RA-12 listeners silent for over 25 s are ignored', () => {
    presence('bob', { on: true, hear: 'ur' });
    agent.presence.get('bob').seen = Date.now() - 26_000;
    assert.deepEqual([...agent.targetLanguagesFor('alice')], []);
  });

  test('TC-RA-13 unsupported "hear" languages are ignored; static targets are always added', () => {
    config.TARGET_LANGUAGES = ['de'];
    presence('bob', { on: true, hear: 'klingon' });
    assert.deepEqual([...agent.targetLanguagesFor('alice')], ['de']);
  });

  test('TC-RA-13a the backend language catalog enables dynamic AWS Translate targets', () => {
    agent.setSupportedLanguages(['pt-PT']);
    presence('bob', { on: true, hear: 'pt-PT' });
    assert.deepEqual([...agent.targetLanguagesFor('alice')], ['pt-PT']);
    assert.equal(agent.isLanguageSupported('klingon'), false);
  });
});

// ============================================================
describe('Speaker tracks', () => {
  test('TC-RA-14 a participant microphone track starts being listened to', () => {
    speaker('alice');
    assert.equal(agent.streams.has('alice'), true);
  });

  test("TC-RA-15 video, non-microphone, the agent's own and translated tracks are NOT listened to", () => {
    room().emit(rtc.RoomEvent.TrackSubscribed, { kind: rtc.TrackKind.KIND_VIDEO }, micPub(), { identity: 'a' });
    room().emit(rtc.RoomEvent.TrackSubscribed, micTrack, { source: rtc.TrackSource.SOURCE_CAMERA }, { identity: 'b' });
    room().emit(rtc.RoomEvent.TrackSubscribed, micTrack, micPub(), { identity: 'translator' });
    room().emit(rtc.RoomEvent.TrackSubscribed, micTrack, micPub('translation:x:ur'), { identity: 'c' });
    assert.equal(agent.streams.size, 0);
  });

  test('TC-RA-16 a speaker nobody needs translated gets no recogniser (saves AWS cost)', async () => {
    speaker('alice');
    await settle();
    assert.equal(agent.recognizers.size, 0);
    assert.equal(log.published.length, 0);
  });

  test('TC-RA-16a a failed Transcribe stream is recreated with bounded backoff', async () => {
    agent.transcribeRetryBaseMs = 1;
    agent.transcribeMaxRetries = 2;
    agent.retryRandom = () => 0;
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    const failed = log.transcribeClients[0];
    failed.failStream(new Error('no new audio received for 15 seconds'));

    await tick(20);
    assert.equal(log.transcribeClients.length, 2);
    assert.equal(agent.recognizers.get('alice').sourceLanguage, 'en');
    assert.equal(failed.destroyed, true);

    log.transcribeClients[1].failStream(new Error('no new audio received for 15 seconds'));
    await tick(20);
    assert.equal(log.transcribeClients.length, 3);
    log.transcribeClients[2].failStream(new Error('no new audio received for 15 seconds'));
    await tick(20);
    assert.equal(log.transcribeClients.length, 3, 'retry attempts stop at the configured maximum');
    assert.equal(agent.recognizers.has('alice'), false);
  });

  test('TC-RA-16b an AI preference change cancels a pending Transcribe restart', async () => {
    agent.transcribeRetryBaseMs = 40;
    agent.transcribeMaxRetries = 2;
    agent.retryRandom = () => 0;
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    log.transcribeClients[0].failStream(new Error('Transcribe timeout'));
    await tick(1);
    presence('bob', { on: false, speak: 'fr', hear: 'fr' });
    await settle();
    await tick(30);

    assert.equal(agent.recognizers.has('alice'), false);
    assert.equal(log.transcribeClients.length, 1);
  });

  test('TC-RA-16c a source-language change replaces the pending retry using the new language', async () => {
    agent.transcribeRetryBaseMs = 40;
    agent.transcribeMaxRetries = 2;
    agent.retryRandom = () => 0;
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    log.transcribeClients[0].failStream(new Error('Transcribe timeout'));
    await tick(1);
    presence('alice', { on: true, speak: 'hi', hear: 'hi' });
    await settle();
    await tick(30);

    assert.equal(log.transcribeClients.length, 2);
    assert.equal(log.transcribeClients[1].command.input.LanguageCode, 'hi-IN');
    assert.equal(agent.recognizers.get('alice').sourceLanguage, 'hi');
  });

  test('keeps Transcribe alive while raw silent frames are rejected by the speech gate', async () => {
    presence('bob', { on: true, hear: 'fr' });
    speaker('alice');
    await settle();

    const stream = agent.streams.get('alice');
    const transcribeAudio = log.transcribeClients[0].command.input.AudioStream;
    const chunks = [];
    transcribeAudio.on('data', (event) => chunks.push(event.AudioEvent.AudioChunk));

    const feeder = setInterval(() => stream.push({ data: new Int16Array(160) }), 20);
    try {
      await tick(350);
    } finally {
      clearInterval(feeder);
    }

    assert.ok(chunks.length > 0, 'silence keepalive is sent even while live audio frames continue');
  });
});

// ============================================================
describe('Starting, switching and stopping translations', () => {
  test('TC-RA-17 an Urdu listener starts recognition but has no Polly audio track', async () => {
    presence('alice', { on: true, speak: 'en', hear: 'en' });
    presence('bob', { on: true, speak: 'ur', hear: 'ur' });
    speaker('alice');
    await settle();
    const rec = agent.recognizers.get('alice');
    assert.ok(rec);
    assert.equal(rec.sourceLanguage, 'en');
    assert.equal(log.transcribeClients[0].command.input.LanguageCode, 'en-US');
    assert.deepEqual(log.published, []);
  });

  test('TC-RA-18 a second listener language reuses recognition without publishing silent tracks', async () => {
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    presence('carol', { on: true, hear: 'fr' });
    await settle();
    assert.equal(log.transcribeClients.length, 1, 'one Transcribe stream per speaker');
    assert.deepEqual(log.published, [], 'tracks wait until translated audio exists');

    log.transcribeClients[0].emitFinal('Hello');
    await tick(30);
    assert.deepEqual(log.published, ['translation:alice:fr']);
  });

  test('TC-RA-18a Polly failure before first audio leaves the original track untouched', async () => {
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    FakePollyClient.failNext = true;
    log.transcribeClients[0].emitFinal('Hello');
    await tick(30);

    assert.deepEqual(log.published, []);
    assert.deepEqual(log.unpublished, []);
    assert.equal(agent.pipelines.has('alice:fr'), false);
  });

  test('TC-RA-18b a Polly first-chunk timeout aborts synthesis without publishing', async () => {
    agent.pollyFirstChunkTimeoutMs = 5;
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    FakePollyClient.hangNext = true;
    log.transcribeClients[0].emitFinal('Hello');
    await tick(30);

    assert.deepEqual(log.published, []);
    assert.equal(agent.pipelines.has('alice:fr'), false);
    assert.equal(log.pollyClients[0].destroyed, true);
  });

  test('TC-RA-18c a Polly stream failure after publishing unpublishes translated audio', async () => {
    presence('bob', { on: true, speak: 'fr', hear: 'fr' });
    speaker('alice');
    await settle();
    FakePollyClient.failAfterFirstChunk = true;
    log.transcribeClients[0].emitFinal('Hello');
    await tick(40);

    assert.deepEqual(log.published, ['translation:alice:fr']);
    assert.deepEqual(log.unpublished, ['TR_1']);
    assert.equal(agent.pipelines.has('alice:fr'), false);
  });

  test('TC-RA-19 a listener switching language closes the old track and opens the new one', async () => {
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    presence('bob', { on: true, hear: 'de' });
    await settle();
    assert.equal(agent.pipelines.has('alice:ur'), false);
    assert.equal(agent.pipelines.has('alice:de'), true);
    assert.equal(log.unpublished.length, 0);
    assert.equal(log.transcribeClients.length, 1, 'target changes do not restart transcription');
  });

  test('TC-RA-19a a listener can switch to a dynamic AWS language during a session', async () => {
    agent.setSupportedLanguages(['pt-PT']);
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    const recognizer = agent.recognizers.get('alice');

    presence('bob', { on: true, hear: 'pt-PT' });
    await settle();
    assert.equal(agent.recognizers.get('alice'), recognizer, 'changing the target keeps the active recogniser');

    FakeTranslateClient.responses['pt-PT'] = 'Olá';
    log.transcribeClients[0].emitFinal('Hello');
    await tick(30);
    const packet = JSON.parse(log.dataPublished[0].data.toString('utf8'));
    assert.equal(packet.translations['pt-PT'], 'Olá');
    assert.equal(log.translations[0].TargetLanguageCode, 'pt-PT');
    assert.equal(log.transcribeClients.length, 1);
  });

  test('TC-RA-19b two users can update spoken and target languages during a meeting', async () => {
    presence('alice', { on: true, speak: 'en', hear: 'es' });
    presence('bob', { on: true, speak: 'fr', hear: 'de' });
    speaker('alice');
    speaker('bob');
    await settle();

    presence('alice', { on: true, speak: 'de', hear: 'es' });
    presence('bob', { on: true, speak: 'fr', hear: 'zh' });
    await settle();

    assert.equal(agent.recognizers.get('alice').sourceLanguage, 'de');
    assert.equal(agent.recognizers.get('bob').sourceLanguage, 'fr');
    assert.equal(log.transcribeClients.length, 3, 'only Alice changing her spoken language restarts recognition');

    FakeTranslateClient.responses.es = 'Hola';
    FakeTranslateClient.responses.zh = '你好';
    log.transcribeClients[1].emitFinal('Bonjour');
    log.transcribeClients[2].emitFinal('Guten Tag');
    await tick(30);

    const packets = log.dataPublished.map(({ data }) => JSON.parse(data.toString('utf8')));
    assert.ok(packets.some((packet) =>
      packet.speakerIdentity === 'alice' && packet.lang === 'de' && packet.translations.zh === '你好'
    ));
    assert.ok(packets.some((packet) =>
      packet.speakerIdentity === 'bob' && packet.lang === 'fr' && packet.translations.es === 'Hola'
    ));
  });

  test('TC-RA-20 when the last listener turns AI off, everything for that speaker is released', async () => {
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    const transcribe = log.transcribeClients[0];
    presence('bob', { on: false, hear: 'ur' });
    await settle();
    assert.equal(agent.recognizers.size, 0);
    assert.equal(agent.pipelines.size, 0);
    assert.equal(transcribe.command.input.AudioStream.writableEnded, true);
  });

  test('TC-RA-21 a speaker changing their own language gets a fresh recogniser', async () => {
    presence('alice', { on: true, speak: 'en' });
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    presence('alice', { on: true, speak: 'fr' });
    await settle();
    assert.equal(log.transcribeClients.length, 2);
    assert.equal(log.transcribeClients[0].command.input.LanguageCode, 'en-US');
    assert.equal(log.transcribeClients[1].command.input.LanguageCode, 'fr-FR');
    assert.equal(agent.recognizers.get('alice').sourceLanguage, 'fr');
  });

  test('TC-RA-22 if AWS Transcribe fails to start, the recogniser is discarded and retried later', async () => {
    presence('bob', { on: true, hear: 'ur' });
    await settle();
    FakeTranscribeStreamingClient.failNextStart = true;
    speaker('alice');
    await settle();
    assert.equal(agent.recognizers.has('alice'), false, 'failed recogniser is not kept');
    assert.equal(log.transcribeClients.length, 1);
    await agent.scheduleReconcile('sweep'); // the 10-second sweep
    await settle();
    assert.equal(agent.recognizers.has('alice'), true, 'next sweep retries');
    assert.equal(log.transcribeClients.length, 2);
  });

  test('TC-RA-23 a finished sentence is spoken into each listener language track', async () => {
    FakeTranslateClient.responses = { ur: 'ہیلو', fr: 'Bonjour' };
    presence('bob', { on: true, hear: 'ur' });
    presence('carol', { on: true, hear: 'fr' });
    speaker('alice');
    await settle();
    log.transcribeClients[0].emitFinal('Hello');
    await tick(30);
    const spoken = log.pollyClients.flatMap((client) => client.spoken).sort();
    assert.deepEqual(spoken, ['Bonjour']);
    assert.deepEqual(log.published, ['translation:alice:fr']);
    assert.ok(log.frames.length > 0, 'audio frames were pushed to LiveKit');
    assert.ok(log.frames.every((f) => f.rate === 16000 && f.channels === 1));
    const packet = JSON.parse(log.dataPublished[0].data.toString('utf8'));
    assert.deepEqual(packet.translations, { ur: 'ہیلو', fr: 'Bonjour' });
  });

  test('TC-RA-24 Urdu targets receive text but do not publish an unavailable Polly voice', async () => {
    FakeTranslateClient.responses = { ur: 'ہیلو' };
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    log.transcribeClients[0].emitFinal('Hello');
    await tick(20);
    assert.deepEqual(log.published, []);
    assert.equal(JSON.parse(log.dataPublished[0].data.toString('utf8')).translations.ur, 'ہیلو');
  });

  test('TC-RA-25 a speaker leaving the call releases their recogniser, tracks and presence', async () => {
    presence('alice', { on: true, speak: 'en' });
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    room().emit(rtc.RoomEvent.ParticipantDisconnected, { identity: 'alice' });
    await tick(10);
    await settle();
    assert.equal(agent.streams.has('alice'), false);
    assert.equal(agent.recognizers.has('alice'), false);
    assert.equal(agent.pipelines.size, 0);
    assert.equal(agent.presence.has('alice'), false);
  });

  test('TC-RA-26 the only listener leaving also stops the translation', async () => {
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    room().emit(rtc.RoomEvent.ParticipantDisconnected, { identity: 'bob' });
    await tick(10);
    await settle();
    assert.equal(agent.recognizers.size, 0);
    assert.equal(agent.streams.has('alice'), true, 'still listening in case someone wants it later');
  });

  test('TC-RA-27 shutdown detaches every speaker and leaves the room', async () => {
    presence('bob', { on: true, hear: 'ur' });
    speaker('alice');
    await settle();
    await agent.shutdown();
    assert.equal(agent.streams.size, 0);
    assert.equal(agent.recognizers.size, 0);
    assert.equal(room().disconnected, true);
  });
});

describe('Leaving an empty room (so the room can close and the meeting can end)', () => {
  let other;
  let idle;
  let originalGrace;
  beforeEach(() => {
    originalGrace = config.EMPTY_ROOM_GRACE_MS;
    config.EMPTY_ROOM_GRACE_MS = 20;
    idle = [];
  });
  afterEach(async () => {
    config.EMPTY_ROOM_GRACE_MS = originalGrace;
    if (other) await other.shutdown();
    other = null;
  });
  const start = async (people = []) => {
    other = new RoomAgent({ onIdle: (reason) => idle.push(reason) });
    for (const identity of people) other.room.remoteParticipants.set(identity, { identity });
    await other.connect('wss://unit.test', 'agent-token');
    return other.room;
  };

  test('TC-RA-28 leaves after the grace period when nobody joins', async () => {
    await start();
    await tick(40);
    assert.deepEqual(idle, ['room empty']);
  });

  test('TC-RA-29 stays while a person is in the room, and leaves after they go', async () => {
    const r = await start(['alice']);
    await tick(40);
    assert.deepEqual(idle, []);
    r.remoteParticipants.delete('alice');
    r.emit(rtc.RoomEvent.ParticipantDisconnected, { identity: 'alice' });
    await tick(40);
    assert.deepEqual(idle, ['room empty']);
  });

  test('TC-RA-30 someone joining during the grace period cancels leaving', async () => {
    const r = await start();
    r.remoteParticipants.set('bob', { identity: 'bob' });
    r.emit(rtc.RoomEvent.ParticipantConnected, { identity: 'bob' });
    await tick(40);
    assert.deepEqual(idle, []);
  });

  test('TC-RA-31 another agent does not count as a person', async () => {
    await start([`${config.AGENT_IDENTITY}-2`]);
    await tick(40);
    assert.deepEqual(idle, ['room empty']);
  });

  test('TC-RA-32 the room closing reports idle once; a normal shutdown does not', async () => {
    const r = await start(['alice']);
    r.emit(rtc.RoomEvent.Disconnected);
    r.emit(rtc.RoomEvent.Disconnected);
    assert.deepEqual(idle, ['disconnected from room']);

    idle = [];
    const quietAgent = new RoomAgent({ onIdle: (reason) => idle.push(reason) });
    quietAgent.room.remoteParticipants.set('alice', { identity: 'alice' });
    await quietAgent.connect('wss://unit.test', 'agent-token');
    await quietAgent.shutdown();
    quietAgent.room.emit(rtc.RoomEvent.Disconnected);
    assert.deepEqual(idle, []);
  });
});
