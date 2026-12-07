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

const translateClient = new TranslateClient({ region: config.AWS_REGION });

const stamp = () => new Date().toISOString().slice(11, 23);

const wordConfidences = (result) => {
  const items = result.Alternatives?.[0]?.Items;
  if (!Array.isArray(items)) return [];

  const words = items.filter((item) => String(item.Type).toLowerCase() === 'pronunciation');
  if (!words.length || words.some((item) => !Number.isFinite(item.Confidence))) return [];
  return words.map((item) => item.Confidence);
};

function hasOnlyLowConfidenceWords(result, threshold = config.MIN_TRANSCRIPT_CONFIDENCE) {
  const confidences = wordConfidences(result);
  return confidences.length > 0 && confidences.every((confidence) => confidence < threshold);
}

function createSpeakerRecognizer({ speakerIdentity, sourceLanguage, onFinal, onError }) {
  const source = getLanguage(sourceLanguage);
  if (!source || !source.speech) {
    throw new Error(`AWS Transcribe does not support source language ${sourceLanguage}`);
  }

  const audioStream = new PassThrough({ objectMode: true });
  const transcribeClient = new TranscribeStreamingClient({ region: config.AWS_REGION });
  let closed = false;
  let failed = false;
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
              const confidences = wordConfidences(result);
              const minimum = Math.min(...confidences).toFixed(2);
              const maximum = Math.max(...confidences).toFixed(2);
              console.log(
                `[agent] ${stamp()} suppressed low-confidence transcript for ${speakerIdentity}` +
                  ` language=${source.speech} confidence=${minimum}-${maximum}` +
                  ` threshold=${config.MIN_TRANSCRIPT_CONFIDENCE} textLength=${text.length}`
              );
              continue;
            }
            Promise.resolve(onFinal({ text, finalAt, speechStartAt: startedAt })).catch((err) => {
              console.error(`[agent] ${stamp()} final transcript handler failed for ${speakerIdentity}:`, err.message);
            });
          }
        }
      })().catch((err) => {
        if (closed) return;
        failed = true;
        audioStream.end();
        console.error(`[agent] ${stamp()} Transcribe stream failed for ${speakerIdentity}:`, err.message);
        try {
          if (typeof onError === 'function') onError(err);
        } catch (callbackError) {
          console.error(`[agent] ${stamp()} Transcribe error handler failed for ${speakerIdentity}:`, callbackError.message);
        }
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
      if (closed || failed) return;
      const bytes = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
      audioStream.write({ AudioEvent: { AudioChunk: bytes } });
    },

    async close() {
      if (closed) return;
      closed = true;
      audioStream.end();
      await started.catch(() => {});
      await completion;
      transcribeClient.destroy();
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

function createStreamingVoice({ language, label, onChunk, onError }) {
  const lang = getLanguage(language);
  if (!lang || !lang.voice || !lang.voiceEngine || !lang.voiceLanguage) {
    throw new Error(`AWS Polly does not support voice language ${language}`);
  }

  let closed = false;
  let queue = Promise.resolve();
  let carry = null;
  let activeController = null;
  let activeAudioStream = null;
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
    return pcm.length > 0;
  };

  const speakNow = async (text, { onStart, onFirstChunk } = {}) => {
    carry = null;
    const controller = new AbortController();
    activeController = controller;
    onStart?.();
    let producedAudio = false;
    try {
      const response = await pollyClient.send(
        new SynthesizeSpeechCommand({
          Engine: lang.voiceEngine,
          LanguageCode: lang.voiceLanguage,
          OutputFormat: 'pcm',
          SampleRate: String(SAMPLE_RATE),
          Text: text,
          TextType: 'text',
          VoiceId: lang.voice,
        }),
        { abortSignal: controller.signal }
      );
      activeAudioStream = response.AudioStream;
      if (!response.AudioStream || typeof response.AudioStream[Symbol.asyncIterator] !== 'function') {
        throw new Error('AWS Polly returned no audio stream');
      }
      for await (const chunk of response.AudioStream) {
        if (closed) break;
        if (pushBytes(chunk) && !producedAudio) {
          producedAudio = true;
          onFirstChunk?.();
        }
      }
      if (carry !== null) {
        carry = null;
        throw new Error('AWS Polly returned an incomplete PCM sample');
      }
      if (!closed && !producedAudio) throw new Error('AWS Polly returned no audio frames');
    } finally {
      if (activeController === controller) activeController = null;
      activeAudioStream = null;
    }
  };

  return {
    speak(text, callbacks) {
      if (closed || !text) return;
      queue = queue
        .then(() => (closed ? undefined : speakNow(text, callbacks)))
        .catch((err) => {
          if (closed) return;
          console.error(`[agent] ${stamp()} Polly synthesis failed for ${label}:`, err.message);
          try {
            if (typeof onError === 'function') onError(err);
          } catch (callbackError) {
            console.error(`[agent] ${stamp()} Polly error handler failed for ${label}:`, callbackError.message);
          }
        });
    },

    async close() {
      if (closed) return;
      closed = true;
      activeController?.abort();
      if (activeAudioStream && typeof activeAudioStream.destroy === 'function') activeAudioStream.destroy();
      await queue;
      pollyClient.destroy();
    },
  };
}

module.exports = { createSpeakerRecognizer, createStreamingVoice, translateText, SAMPLE_RATE };
