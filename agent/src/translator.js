const { PassThrough } = require('stream');
const {
  StartStreamTranscriptionCommand,
  TranscribeStreamingClient,
} = require('@aws-sdk/client-transcribe-streaming');
const { PollyClient, SynthesizeSpeechCommand } = require('@aws-sdk/client-polly');
const { TranslateClient, TranslateTextCommand } = require('@aws-sdk/client-translate');
const config = require('./config');
const { getLanguage } = require('./languages');

const SAMPLE_RATE = 16000;
const REQUEST_TIMEOUT_MS = 8000;
const LOW_CONFIDENCE_WORD_THRESHOLD = 0.35;

const translateClient = new TranslateClient({ region: config.AWS_REGION });

const stamp = () => new Date().toISOString().slice(11, 23);

function hasOnlyLowConfidenceWords(result) {
  const items = result.Alternatives?.[0]?.Items;
  if (!Array.isArray(items)) return false;

  const words = items.filter((item) => String(item.Type).toLowerCase() === 'pronunciation');
  if (!words.length || words.some((item) => !Number.isFinite(item.Confidence))) return false;
  return words.every((item) => item.Confidence < LOW_CONFIDENCE_WORD_THRESHOLD);
}

function createSpeakerRecognizer({ speakerIdentity, sourceLanguage, onFinal }) {
  const source = getLanguage(sourceLanguage);
  if (!source || !source.speech) {
    throw new Error(`AWS Transcribe does not support source language ${sourceLanguage}`);
  }

  const audioStream = new PassThrough({ objectMode: true });
  const transcribeClient = new TranscribeStreamingClient({ region: config.AWS_REGION });
  let closed = false;
  let speechStartAt = 0;
  let completion = Promise.resolve();

  const started = transcribeClient
    .send(
      new StartStreamTranscriptionCommand({
        LanguageCode: source.speech,
        MediaEncoding: 'pcm',
        MediaSampleRateHertz: SAMPLE_RATE,
        EnablePartialResultsStabilization: true,
        PartialResultsStability: 'medium',
        AudioStream: audioStream,
      })
    )
    .then(({ TranscriptResultStream }) => {
      if (!TranscriptResultStream) throw new Error('AWS Transcribe returned no transcript stream');

      completion = (async () => {
        for await (const event of TranscriptResultStream) {
          const results = event.TranscriptEvent?.Transcript?.Results || [];
          for (const result of results) {
            const text = result.Alternatives?.[0]?.Transcript?.trim();
            if (!text) continue;

            if (result.IsPartial) {
              if (!speechStartAt) speechStartAt = Date.now();
              continue;
            }

            const finalAt = Date.now();
            const startedAt = speechStartAt || finalAt;
            speechStartAt = 0;
            if (hasOnlyLowConfidenceWords(result)) {
              console.log(`[agent] ${stamp()} suppressed low-confidence transcript for ${speakerIdentity}`);
              continue;
            }
            Promise.resolve(onFinal({ text, finalAt, speechStartAt: startedAt })).catch((err) => {
              console.error(`[agent] ${stamp()} final transcript handler failed for ${speakerIdentity}:`, err.message);
            });
          }
        }
      })().catch((err) => {
        if (!closed) console.error(`[agent] ${stamp()} Transcribe stream failed for ${speakerIdentity}:`, err.message);
      });

      return true;
    })
    .catch((err) => {
      console.error(`[agent] ${stamp()} Transcribe failed to start for ${speakerIdentity}:`, err.message);
      throw err;
    });

  return {
    sourceLanguage: source.code,
    started,

    write(int16) {
      if (closed) return;
      const bytes = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
      audioStream.write({ AudioEvent: { AudioChunk: bytes } });
    },

    async close() {
      if (closed) return;
      closed = true;
      audioStream.end();
      await started.catch(() => {});
      await completion;
    },
  };
}

async function translateText(text, sourceLanguage, targetLanguage) {
  const source = getLanguage(sourceLanguage);
  const knownTarget = getLanguage(targetLanguage);
  const target = knownTarget || (
    typeof targetLanguage === 'string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(targetLanguage)
      ? { code: targetLanguage, translator: targetLanguage }
      : null
  );
  if (!source || !target) throw new Error(`Unsupported language pair ${sourceLanguage} -> ${targetLanguage}`);
  if (source.code === target.code) return text;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await translateClient.send(
      new TranslateTextCommand({
        Text: text,
        SourceLanguageCode: source.translator,
        TargetLanguageCode: target.translator,
      }),
      { abortSignal: controller.signal }
    );
    if (typeof response.TranslatedText !== 'string') {
      throw new Error('AWS Translate returned no translated text');
    }
    return response.TranslatedText;
  } catch (err) {
    console.error(`[agent] ${stamp()} AWS Translate failed (${source.code}->${target.code}):`, err.message);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function createStreamingVoice({ language, label, onChunk }) {
  const lang = getLanguage(language);
  if (!lang || !lang.voice || !lang.voiceEngine || !lang.voiceLanguage) {
    throw new Error(`AWS Polly does not support voice language ${language}`);
  }

  let closed = false;
  let queue = Promise.resolve();
  let carry = null;
  const pollyClient = new PollyClient({ region: config.AWS_REGION });

  const pushBytes = (chunk) => {
    let bytes = Buffer.from(chunk);
    if (carry !== null) {
      bytes = Buffer.concat([Buffer.from([carry]), bytes]);
      carry = null;
    }
    if (bytes.length % 2 === 1) {
      carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const pcm = new Int16Array(bytes.length / 2);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = bytes.readInt16LE(i * 2);
    if (pcm.length) onChunk(pcm);
  };

  const speakNow = async (text) => {
    carry = null;
    const response = await pollyClient.send(
      new SynthesizeSpeechCommand({
        Engine: lang.voiceEngine,
        LanguageCode: lang.voiceLanguage,
        OutputFormat: 'pcm',
        SampleRate: String(SAMPLE_RATE),
        Text: text,
        TextType: 'text',
        VoiceId: lang.voice,
      })
    );
    if (!response.AudioStream || typeof response.AudioStream[Symbol.asyncIterator] !== 'function') {
      throw new Error('AWS Polly returned no audio stream');
    }
    for await (const chunk of response.AudioStream) {
      if (closed) break;
      pushBytes(chunk);
    }
    if (carry !== null) {
      carry = null;
      throw new Error('AWS Polly returned an incomplete PCM sample');
    }
  };

  return {
    speak(text) {
      if (closed || !text) return;
      queue = queue
        .then(() => (closed ? undefined : speakNow(text)))
        .catch((err) => console.error(`[agent] ${stamp()} Polly synthesis failed for ${label}:`, err.message));
    },

    async close() {
      if (closed) return;
      closed = true;
      await queue;
    },
  };
}

module.exports = { createSpeakerRecognizer, createStreamingVoice, translateText, SAMPLE_RATE };
