/**
 * Unit tests — services/livekitService.js and translationService.js.
 * Network calls (LiveKit server API, AWS, Google) are replaced with stubs.
 */
const { config, stub, restoreAll, spy } = require('./_setup');
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const jsonwebtoken = require('jsonwebtoken');
const { RoomServiceClient, TrackSource } = require('livekit-server-sdk');

const livekit = require('../../services/livekitService');
const translation = require('../../services/translationService');

afterEach(() => {
  restoreAll();
  translation._clearLanguageCache();
});

const configureLiveKit = () => {
  stub(config, 'LIVEKIT_URL', 'wss://example.livekit.cloud');
  stub(config, 'LIVEKIT_API_KEY', 'APIkey');
  stub(config, 'LIVEKIT_API_SECRET', 'secret-secret-secret-secret-secret');
};
const unconfigureLiveKit = () => {
  stub(config, 'LIVEKIT_URL', null);
  stub(config, 'LIVEKIT_API_KEY', null);
  stub(config, 'LIVEKIT_API_SECRET', null);
};
const quiet = () => stub(console, 'error', () => {});

/** Fake fetch returning a canned response; records every call. */
const fakeFetch = ({ ok = true, status = 200, json, text, throws } = {}) =>
  stub(
    globalThis,
    'fetch',
    spy(async () => {
      if (throws) throw throws;
      return {
        ok,
        status,
        json: async () => {
          if (json instanceof Error) throw json;
          return json;
        },
        text: async () => text,
      };
    })
  );

// ============================================================
describe('LiveKit service — configuration and tokens', () => {
  test('TC-LK-01 isConfigured needs URL, key and secret together', () => {
    unconfigureLiveKit();
    assert.equal(livekit.isConfigured(), false);
    configureLiveKit();
    assert.equal(livekit.isConfigured(), true);
  });

  test('TC-LK-02 creating a token without configuration gives 503 LIVEKIT_NOT_CONFIGURED', async () => {
    unconfigureLiveKit();
    await assert.rejects(
      livekit.createParticipantToken({ roomName: 'r', identity: 'u', name: 'U', role: 'HOST' }),
      (e) => e.statusCode === 503 && e.code === 'LIVEKIT_NOT_CONFIGURED'
    );
  });

  test('TC-LK-03 a token joins exactly one room, expires in 3 minutes, and carries the role', async () => {
    configureLiveKit();
    const jwt = await livekit.createParticipantToken({ roomName: 'abc-defg-hij', identity: 'u1', name: 'Usman', role: 'HOST' });
    const claims = jsonwebtoken.verify(jwt, config.LIVEKIT_API_SECRET);
    assert.equal(claims.sub, 'u1');
    assert.equal(claims.name, 'Usman');
    assert.equal(claims.exp - claims.nbf, 180);
    assert.deepEqual(JSON.parse(claims.metadata), { role: 'HOST' });
    assert.equal(claims.video.room, 'abc-defg-hij');
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.canPublishData, true);
  });

  test('TC-LK-04 nobody gets room-admin rights or can rewrite their own metadata', async () => {
    configureLiveKit();
    const claims = jsonwebtoken.decode(
      await livekit.createParticipantToken({ roomName: 'r', identity: 'u', name: 'U', role: 'HOST' })
    );
    assert.notEqual(claims.video.roomAdmin, true);
    assert.notEqual(claims.video.canUpdateOwnMetadata, true);
  });

  test('TC-LK-05 when screen sharing is host-only, a participant may not publish a screen', async () => {
    configureLiveKit();
    const decode = async (role) =>
      jsonwebtoken.decode(
        await livekit.createParticipantToken({ roomName: 'r', identity: 'u', name: 'U', role, screenShareHostOnly: true })
      ).video.canPublishSources;
    const participant = await decode('PARTICIPANT');
    const hostSources = await decode('HOST');
    assert.deepEqual(participant.sort(), ['camera', 'microphone']);
    assert.ok(hostSources.includes('screen_share'));
    assert.ok(hostSources.includes('screen_share_audio'));
  });

  test('TC-LK-06 by default everyone may share their screen', async () => {
    configureLiveKit();
    const claims = jsonwebtoken.decode(
      await livekit.createParticipantToken({ roomName: 'r', identity: 'u', name: 'U', role: 'PARTICIPANT' })
    );
    assert.ok(claims.video.canPublishSources.includes('screen_share'));
  });

  test('TC-LK-07 webhookReceiver is unavailable when LiveKit is not configured', () => {
    unconfigureLiveKit();
    assert.equal(livekit.webhookReceiver(), null);
  });

  test('TC-LK-08 recording needs LiveKit AND all four S3 settings', () => {
    configureLiveKit();
    stub(config, 'MEETING_RECORDINGS_S3_BUCKET', 'b');
    stub(config, 'MEETING_RECORDINGS_S3_REGION', 'r');
    stub(config, 'MEETING_RECORDINGS_S3_ACCESS_KEY', 'k');
    stub(config, 'MEETING_RECORDINGS_S3_SECRET', null);
    assert.equal(livekit.isRecordingConfigured(), false);
    stub(config, 'MEETING_RECORDINGS_S3_SECRET', 's');
    assert.equal(livekit.isRecordingConfigured(), true);
    assert.equal(livekit.recordingBucket(), 'b');
  });
});

// ============================================================
describe('LiveKit service — room administration', () => {
  test('TC-LK-09 ensureRoom pins empty timeout, departure grace and a 50-person cap', async () => {
    configureLiveKit();
    const create = stub(RoomServiceClient.prototype, 'createRoom', spy(async (o) => o));
    await livekit.ensureRoom('abc-defg-hij');
    assert.deepEqual(create.calls[0][0], {
      name: 'abc-defg-hij',
      emptyTimeout: 300,
      departureTimeout: 300,
      maxParticipants: 50,
    });
  });

  test('TC-LK-10 a "not found" from LiveKit is treated as already-done (returns null)', async () => {
    configureLiveKit();
    stub(RoomServiceClient.prototype, 'deleteRoom', async () => {
      throw Object.assign(new Error('room not found'), { status: 404 });
    });
    assert.equal(await livekit.deleteRoom('gone'), null);
  });

  test('TC-LK-11 any other LiveKit failure becomes 502 LIVEKIT_ERROR', async () => {
    configureLiveKit();
    quiet();
    stub(RoomServiceClient.prototype, 'deleteRoom', async () => {
      throw new Error('connection refused');
    });
    await assert.rejects(livekit.deleteRoom('r'), (e) => e.statusCode === 502 && e.code === 'LIVEKIT_ERROR');
  });

  test('TC-LK-12 listParticipants returns [] when the room does not exist', async () => {
    configureLiveKit();
    stub(RoomServiceClient.prototype, 'listParticipants', async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    assert.deepEqual(await livekit.listParticipants('r'), []);
  });

  test('TC-LK-13 muteTrack mutes the matching live track by its sid', async () => {
    configureLiveKit();
    stub(RoomServiceClient.prototype, 'getParticipant', async () => ({
      tracks: [
        { sid: 'TR_mic', source: TrackSource.MICROPHONE, muted: false },
        { sid: 'TR_cam', source: TrackSource.CAMERA, muted: false },
      ],
    }));
    const mute = stub(RoomServiceClient.prototype, 'mutePublishedTrack', spy(async () => ({})));
    await livekit.muteTrack('r', 'u', 'camera');
    assert.deepEqual(mute.calls[0], ['r', 'u', 'TR_cam', true]);
    await livekit.muteTrack('r', 'u', 'microphone');
    assert.equal(mute.calls[1][2], 'TR_mic');
  });

  test('TC-LK-14 muting someone who left gives 404 PARTICIPANT_NOT_FOUND', async () => {
    configureLiveKit();
    stub(RoomServiceClient.prototype, 'getParticipant', async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    await assert.rejects(livekit.muteTrack('r', 'u', 'microphone'), (e) => e.code === 'PARTICIPANT_NOT_FOUND');
  });

  test('TC-LK-15 muting an already-muted track gives 404 TRACK_NOT_FOUND', async () => {
    configureLiveKit();
    stub(RoomServiceClient.prototype, 'getParticipant', async () => ({
      tracks: [{ sid: 'TR_mic', source: TrackSource.MICROPHONE, muted: true }],
    }));
    await assert.rejects(
      livekit.muteTrack('r', 'u', 'microphone'),
      (e) => e.code === 'TRACK_NOT_FOUND' && /microphone is already off/.test(e.message)
    );
  });

  test('TC-LK-16 recording calls do nothing when recording is not configured', async () => {
    unconfigureLiveKit();
    assert.equal(livekit.startRecording('r', 'abc-defg-hij'), null);
    assert.equal(livekit.stopRecording('EG_1'), null);
    assert.equal(livekit.stopRecording(null), null);
  });
});

// ============================================================
describe('Translation service', () => {
  const useAws = () => {
    stub(config, 'AWS_REGION', 'ap-southeast-2');
    stub(config, 'GOOGLE_TRANSLATE_API_KEY', null);
  };
  const useGoogle = () => {
    stub(config, 'AWS_REGION', null);
    stub(config, 'GOOGLE_TRANSLATE_API_KEY', 'g-key');
  };
  const useNone = () => {
    stub(config, 'AWS_REGION', null);
    stub(config, 'GOOGLE_TRANSLATE_API_KEY', null);
  };
  const awsLanguages = [
    { LanguageCode: 'en', LanguageName: 'English' },
    { LanguageCode: 'ur', LanguageName: 'Urdu' },
    { LanguageCode: 'fr', LanguageName: 'French' },
    { LanguageCode: 'zh', LanguageName: 'Chinese' },
    { LanguageCode: 'hi', LanguageName: 'Hindi' },
  ];

  test('TC-TR-01 provider: AWS is preferred, Google is the fallback, else none', () => {
    useAws();
    assert.equal(translation.provider(), 'aws');
    stub(config, 'GOOGLE_TRANSLATE_API_KEY', 'g-key');
    assert.equal(translation.provider(), 'aws');
    useGoogle();
    assert.equal(translation.provider(), 'google');
    useNone();
    assert.equal(translation.provider(), null);
    assert.equal(translation.isConfigured(), false);
  });

  test('TC-TR-02 not configured → 503 TRANSLATION_NOT_CONFIGURED', async () => {
    useNone();
    await assert.rejects(translation.translateText('hi', 'en', 'ur'), (e) => e.code === 'TRANSLATION_NOT_CONFIGURED');
  });

  test('TC-TR-03 empty text → 400 TRANSLATION_EMPTY_TEXT', async () => {
    useAws();
    await assert.rejects(translation.translateText('  ', 'en', 'ur'), (e) => e.code === 'TRANSLATION_EMPTY_TEXT');
  });

  test('TC-TR-04 text over 1000 characters → 400 TRANSLATION_TEXT_TOO_LONG', async () => {
    useAws();
    await assert.rejects(
      translation.translateText('a'.repeat(1001), 'en', 'ur'),
      (e) => e.code === 'TRANSLATION_TEXT_TOO_LONG'
    );
  });

  test('TC-TR-05 unsupported language → 400 LANGUAGE_UNSUPPORTED', async () => {
    useAws();
    stub(translation._client, 'send', async (sent) =>
      sent.input.DisplayLanguageCode ? { Languages: awsLanguages } : { TranslatedText: 'unexpected' }
    );
    await assert.rejects(translation.translateText('hi', 'en', 'xx'), (e) => e.code === 'LANGUAGE_UNSUPPORTED');
  });

  test('TC-TR-06 same source and target returns the text without calling a provider', async () => {
    useAws();
    const send = spy(async () => {
      throw new Error('the provider should not have been called');
    });
    stub(translation._client, 'send', send);
    assert.equal(await translation.translateText('Hello', 'en', 'EN'), 'Hello');
    assert.equal(send.calls.length, 0);
  });

  test('TC-TR-07 AWS request uses Translate language codes and returns the text', async () => {
    useAws();
    let command;
    stub(translation._client, 'send', async (sent) => {
      if (sent.input.DisplayLanguageCode) return { Languages: awsLanguages };
      command = sent;
      return { TranslatedText: 'ہیلو' };
    });
    assert.equal(await translation.translateText('  Hello ', 'en', 'ur'), 'ہیلو');
    assert.deepEqual(command.input, {
      Text: 'Hello',
      SourceLanguageCode: 'en',
      TargetLanguageCode: 'ur',
    });
  });

  test('TC-TR-08 Chinese uses AWS Translate code zh', async () => {
    useAws();
    let command;
    stub(translation._client, 'send', async (sent) => {
      if (sent.input.DisplayLanguageCode) return { Languages: awsLanguages };
      command = sent;
      return { TranslatedText: '你好' };
    });
    await translation.translateText('Hello', 'en', 'zh');
    assert.equal(command.input.TargetLanguageCode, 'zh');
  });

  test('TC-TR-09 a selected Hindi target uses AWS Translate code hi', async () => {
    useAws();
    let command;
    stub(translation._client, 'send', async (sent) => {
      if (sent.input.DisplayLanguageCode) return { Languages: awsLanguages };
      command = sent;
      return { TranslatedText: 'नमस्ते' };
    });
    assert.equal(await translation.translateText('Hello', 'en', 'hi'), 'नमस्ते');
    assert.equal(command.input.TargetLanguageCode, 'hi');
  });

  test('TC-TR-10 Google request sends q/source/target/format=text', async () => {
    useGoogle();
    const f = fakeFetch({ json: { data: { translations: [{ translatedText: 'Bonjour' }] } } });
    assert.equal(await translation.translateText('Hello', 'en', 'fr'), 'Bonjour');
    const [url, opts] = f.calls[0];
    assert.match(url, /^https:\/\/translation\.googleapis\.com\/language\/translate\/v2\?key=g-key$/);
    assert.deepEqual(JSON.parse(opts.body), { q: 'Hello', source: 'en', target: 'fr', format: 'text' });
  });

  test('TC-TR-11 provider HTTP error → 503 TRANSLATION_UNAVAILABLE', async () => {
    useAws();
    quiet();
    stub(translation._client, 'send', async () => {
      throw Object.assign(new Error('access denied'), { name: 'AccessDeniedException' });
    });
    await assert.rejects(translation.translateText('Hi', 'en', 'ur'), (e) => e.code === 'TRANSLATION_UNAVAILABLE');
  });

  test('TC-TR-12 provider unreachable / timed out → 503 TRANSLATION_UNAVAILABLE', async () => {
    useAws();
    quiet();
    stub(translation._client, 'send', async () => {
      throw new Error('network timeout');
    });
    await assert.rejects(translation.translateText('Hi', 'en', 'ur'), (e) => e.code === 'TRANSLATION_UNAVAILABLE');
  });

  test('TC-TR-13 an unexpected response shape → 503, never undefined text', async () => {
    useGoogle();
    fakeFetch({ json: { data: {} } });
    await assert.rejects(translation.translateText('Hi', 'en', 'ur'), (e) => e.code === 'TRANSLATION_UNAVAILABLE');
    useAws();
    stub(translation._client, 'send', async (sent) =>
      sent.input.DisplayLanguageCode ? { Languages: awsLanguages } : {}
    );
    await assert.rejects(translation.translateText('Hi', 'en', 'ur'), (e) => e.code === 'TRANSLATION_UNAVAILABLE');
  });

  test('TC-TR-14 AWS language discovery follows pagination and caches the result', async () => {
    useAws();
    const calls = [];
    stub(translation._client, 'send', async (sent) => {
      calls.push(sent.input);
      return sent.input.NextToken
        ? { Languages: [{ LanguageCode: 'pt-PT', LanguageName: 'Portuguese' }] }
        : {
            Languages: [{ LanguageCode: 'en', LanguageName: 'English' }],
            NextToken: 'next-page',
          };
    });

    const first = await translation.getSupportedLanguages();
    const second = await translation.getSupportedLanguages();
    assert.deepEqual(first.map(({ code }) => code), ['en', 'pt-PT']);
    assert.equal(first.find(({ code }) => code === 'pt-PT').targetSupported, true);
    assert.strictEqual(second, first);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(({ NextToken }) => NextToken || null), [null, 'next-page']);
  });

  test('TC-TR-15 AWS Translate accepts a catalog language beyond the built-in set', async () => {
    useAws();
    let textCommand;
    stub(translation._client, 'send', async (sent) => {
      if (sent.input.DisplayLanguageCode) {
        return {
          Languages: [
            { LanguageCode: 'en', LanguageName: 'English' },
            { LanguageCode: 'pt-PT', LanguageName: 'Portuguese' },
          ],
        };
      }
      textCommand = sent;
      return { TranslatedText: 'Olá' };
    });

    assert.equal(await translation.translateText('Hello', 'en', 'pt-PT'), 'Olá');
    assert.equal(textCommand.input.TargetLanguageCode, 'pt-PT');
  });
});
