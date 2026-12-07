/**
 * Unit tests — AWS-backed agent configuration, languages, Transcribe, Translate
 * and Polly.
 */
const {
  log,
  reset,
  quiet,
  tick,
  FakeTranscribeStreamingClient,
  FakePollyClient,
  FakeTranslateClient,
} = require('./_fakes');
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createSpeakerRecognizer, createStreamingVoice, translateText, SAMPLE_RATE } = require('../../src/translator');
const config = require('../../src/config');
const {
  LANGUAGES,
  getLanguage,
  isSupported,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  SUPPORTED_CODES,
} = require('../../src/languages');

let unquiet;
let originalConfidence;
beforeEach(() => {
  reset();
  unquiet = quiet();
  originalConfidence = config.MIN_TRANSCRIPT_CONFIDENCE;
});
afterEach(() => {
  config.MIN_TRANSCRIPT_CONFIDENCE = originalConfidence;
  unquiet();
});

function loadConfig(env) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key];
  const exit = process.exit;
  let exitCode = null;
  process.exit = (code) => {
    exitCode = code;
    throw new Error('exit');
  };
  delete require.cache[require.resolve('../../src/config')];
  let cfg = null;
  try {
    cfg = require('../../src/config');
  } catch (err) {
    if (err.message !== 'exit') throw err;
  } finally {
    process.exit = exit;
    process.env = saved;
    delete require.cache[require.resolve('../../src/config')];
  }
  return { cfg, exitCode };
}

describe('Agent configuration', () => {
  test('TC-AG-01 requires LiveKit configuration and AWS_REGION', () => {
    for (const missing of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'AWS_REGION']) {
      assert.equal(loadConfig({ [missing]: undefined }).exitCode, 1, missing);
    }
  });

  test('TC-AG-02 defaults to one room agent and 16 kHz mono audio', () => {
    const { cfg } = loadConfig({
      AGENT_IDENTITY: undefined,
      AGENT_SOURCE_LANGUAGE: undefined,
      AGENT_TARGET_LANGUAGES: undefined,
      AGENT_ROOM: undefined,
      MIN_TRANSCRIPT_CONFIDENCE: undefined,
    });
    assert.equal(cfg.AGENT_IDENTITY, 'translator');
    assert.equal(cfg.SOURCE_LANGUAGE, 'en');
    assert.deepEqual(cfg.TARGET_LANGUAGES, []);
    assert.equal(cfg.ROOM_NAME, null);
    assert.equal(cfg.AUDIO_SAMPLE_RATE, 16000);
    assert.equal(cfg.AUDIO_CHANNELS, 1);
    assert.equal(cfg.MIN_TRANSCRIPT_CONFIDENCE, 0.35);
  });

  test('TC-AG-03 static target languages are parsed into a clean lower-case list', () => {
    assert.deepEqual(loadConfig({ AGENT_TARGET_LANGUAGES: ' UR, fr ,, ZH ' }).cfg.TARGET_LANGUAGES, [
      'ur',
      'fr',
      'zh',
    ]);
    assert.equal(loadConfig({ MIN_TRANSCRIPT_CONFIDENCE: '0.6' }).cfg.MIN_TRANSCRIPT_CONFIDENCE, 0.6);
    assert.equal(loadConfig({ MIN_TRANSCRIPT_CONFIDENCE: '1.1' }).exitCode, 1);
  });
});

describe('AWS language mappings', () => {
  test('TC-AG-04 keeps the same eight app languages and maps AWS language codes', () => {
    assert.deepEqual(SUPPORTED_CODES, ['en', 'ur', 'ar', 'fr', 'es', 'de', 'zh', 'hi']);
    assert.equal(LANGUAGES.length, 8);
    assert.equal(getLanguage('zh').translator, 'zh');
    assert.equal(getLanguage('zh').speech, 'zh-CN');
    assert.equal(getLanguage('hi').translator, 'hi');
    assert.equal(getLanguage('hi').speech, 'hi-IN');
  });

  test('TC-AG-05 Urdu remains text-translatable but has no AWS speech support', () => {
    assert.equal(getLanguage('ur').translator, 'ur');
    assert.equal(isSpeechRecognitionSupported('ur'), false);
    assert.equal(isSpeechSynthesisSupported('ur'), false);
    assert.equal(isSpeechRecognitionSupported('en'), true);
    assert.equal(isSpeechSynthesisSupported('en'), true);
  });

  test('TC-AG-06 lookups reject unsupported app languages', () => {
    assert.equal(getLanguage('xx'), null);
    assert.equal(getLanguage(undefined), null);
    assert.equal(isSupported('hi'), true);
    assert.equal(isSupported('pt'), false);
  });
});

describe('AWS Transcribe Streaming recognizer', () => {
  const make = (overrides = {}) => {
    const finals = [];
    const recognizer = createSpeakerRecognizer({
      speakerIdentity: 'alice',
      sourceLanguage: 'en',
      onFinal: (event) => finals.push(event),
      ...overrides,
    });
    return { recognizer, finals, client: log.transcribeClients.at(-1) };
  };

  test('TC-AG-07 unsupported source languages are rejected before opening a stream', () => {
    assert.throws(() => make({ sourceLanguage: 'ur' }), /does not support source language/);
    assert.throws(() => make({ sourceLanguage: 'xx' }), /does not support source language/);
    assert.equal(log.transcribeClients.length, 0);
  });

  test('TC-AG-08 starts an AWS PCM stream using the selected language and region', async () => {
    const { recognizer, client } = make();
    await recognizer.started;
    assert.equal(client.options.region, 'ap-southeast-2');
    assert.equal(client.command.input.LanguageCode, 'en-US');
    assert.equal(client.command.input.MediaEncoding, 'pcm');
    assert.equal(client.command.input.MediaSampleRateHertz, SAMPLE_RATE);
    assert.equal(recognizer.sourceLanguage, 'en');
    await recognizer.close();

    const hindi = make({ sourceLanguage: 'hi' });
    await hindi.recognizer.started;
    assert.equal(hindi.client.command.input.LanguageCode, 'hi-IN');
    await hindi.recognizer.close();
  });

  test('TC-AG-09 a Transcribe startup failure rejects and is surfaced', async () => {
    FakeTranscribeStreamingClient.failNextStart = true;
    const { recognizer } = make();
    await assert.rejects(recognizer.started, /AWS Transcribe refused/);
  });

  test('TC-AG-10 emits only final transcript results with their speech start time', async () => {
    const { recognizer, finals, client } = make();
    await recognizer.started;
    client.emitPartial('hello');
    client.emitFinal(' hello world ');
    await tick(5);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].text, 'hello world');
    assert.ok(finals[0].finalAt >= finals[0].speechStartAt);
    assert.ok(finals[0].speechStartAt > 0);
    await recognizer.close();
  });

  test('TC-AG-10a suppresses only results whose available word confidences are all very low', async () => {
    const { recognizer, finals, client } = make();
    await recognizer.started;
    config.MIN_TRANSCRIPT_CONFIDENCE = 0.4;
    const lines = [];
    console.log = (...args) => lines.push(args.join(' '));
    client.emitFinal('uncertain words', [0.2, 0.3]);
    client.emitFinal('threshold boundary', [0.4]);
    client.emitFinal('mostly certain words', [0.2, 0.8]);
    client.emitFinal('confidence unavailable');
    await tick(5);

    assert.deepEqual(finals.map((final) => final.text), [
      'threshold boundary',
      'mostly certain words',
      'confidence unavailable',
    ]);
    assert.match(lines[0], /language=en-US confidence=0\.20-0\.30 threshold=0\.4 textLength=15/);
    await recognizer.close();
  });

  test('TC-AG-11 writes only the selected typed-array bytes to the AWS audio stream', async () => {
    const { recognizer, client } = make();
    await recognizer.started;
    const samples = new Int16Array([7, 1, -1, 300]);
    recognizer.write(samples.subarray(1));
    const event = client.command.input.AudioStream.read();
    const audio = Buffer.from(event.AudioEvent.AudioChunk);
    assert.equal(audio.length, 6);
    assert.deepEqual([audio.readInt16LE(0), audio.readInt16LE(2), audio.readInt16LE(4)], [1, -1, 300]);
    await recognizer.close();
  });

  test('TC-AG-12 close is idempotent and prevents later audio writes', async () => {
    const { recognizer, client } = make();
    await recognizer.started;
    await recognizer.close();
    await recognizer.close();
    recognizer.write(new Int16Array([1]));
    assert.equal(client.command.input.AudioStream.writableEnded, true);
    assert.equal(client.command.input.AudioStream.read(), null);
  });
});

describe('AWS Translate', () => {
  test('TC-AG-13 uses AWS language codes and avoids a same-language request', async () => {
    FakeTranslateClient.responses.zh = '你好';
    assert.equal(await translateText('Hello', 'en', 'zh'), '你好');
    assert.deepEqual(log.translations[0], {
      Text: 'Hello',
      SourceLanguageCode: 'en',
      TargetLanguageCode: 'zh',
    });
    FakeTranslateClient.responses.hi = 'नमस्ते';
    assert.equal(await translateText('Hello', 'en', 'hi'), 'नमस्ते');
    assert.equal(log.translations[1].TargetLanguageCode, 'hi');
    FakeTranslateClient.responses['pt-PT'] = 'Olá';
    assert.equal(await translateText('Hello', 'en', 'pt-PT'), 'Olá');
    assert.equal(log.translations[2].TargetLanguageCode, 'pt-PT');
    const before = log.translations.length;
    assert.equal(await translateText('Hello', 'en', 'en'), 'Hello');
    assert.equal(log.translations.length, before);
  });
});

describe('Amazon Polly synthesis', () => {
  const make = (language = 'en') => {
    const chunks = [];
    const voice = createStreamingVoice({
      language,
      label: `alice->${language}`,
      onChunk: (pcm) => chunks.push(pcm),
    });
    return { voice, chunks, client: log.pollyClients.at(-1) };
  };

  test('TC-AG-14 rejects languages without an AWS Polly voice', () => {
    assert.throws(() => make('ur'), /does not support voice language/);
    assert.throws(() => make('xx'), /does not support voice language/);
  });

  test('TC-AG-15 requests PCM from the mapped Polly voice and streams 16-bit samples', async () => {
    const { voice, chunks, client } = make('fr');
    voice.speak('Bonjour');
    await tick(20);
    assert.deepEqual(client.spoken, ['Bonjour']);
    assert.deepEqual(
      {
        Engine: client.requests[0].Engine,
        LanguageCode: client.requests[0].LanguageCode,
        OutputFormat: client.requests[0].OutputFormat,
        SampleRate: client.requests[0].SampleRate,
        VoiceId: client.requests[0].VoiceId,
      },
      {
        Engine: 'neural',
        LanguageCode: 'fr-FR',
        OutputFormat: 'pcm',
        SampleRate: '16000',
        VoiceId: 'Lea',
      }
    );
    assert.deepEqual([...chunks[0]], [1, 2]);
  });

  test('TC-AG-16 a Hindi target uses the AWS Polly Hindi voice and locale', async () => {
    const { voice, client } = make('hi');
    voice.speak('नमस्ते');
    await tick(20);
    assert.deepEqual(
      {
        Engine: client.requests[0].Engine,
        LanguageCode: client.requests[0].LanguageCode,
        VoiceId: client.requests[0].VoiceId,
      },
      { Engine: 'standard', LanguageCode: 'hi-IN', VoiceId: 'Aditi' }
    );
    await voice.close();
  });

  test('TC-AG-17 a sample split across network chunks is stitched back together', async () => {
    FakePollyClient.nextChunks = [Buffer.from([0x10, 0x00, 0x20]), Buffer.from([0x00])];
    const { voice, chunks } = make();
    voice.speak('Hello');
    await tick(20);
    assert.deepEqual(chunks.map((chunk) => [...chunk]), [[0x10], [0x20]]);
  });

  test('TC-AG-18 sentences are synthesized serially and empty text is ignored', async () => {
    const { voice, client } = make();
    voice.speak('');
    voice.speak('one');
    voice.speak('two');
    voice.speak('three');
    await tick(30);
    assert.deepEqual(client.spoken, ['one', 'two', 'three']);
    await voice.close();
  });
});
