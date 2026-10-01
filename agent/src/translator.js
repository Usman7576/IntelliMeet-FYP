/**
 * ============================================================
 * Translation engine: one recogniser per speaker, one streaming voice per language
 * ============================================================
 * Two building blocks, split apart for latency:
 *
 *   createSpeakerRecognizer  — ONE TranslationRecognizer per speaker, producing
 *                              TEXT in every language any listener wants.
 *   createStreamingVoice     — ONE warm SpeechSynthesizer per (speaker, language),
 *                              streaming audio out chunk by chunk.
 *
 * WHY NOT LET THE RECOGNISER SPEAK (the previous design)
 * All measured against Azure eastasia with this project's credentials:
 *   - With `voiceName` set, the recogniser returns ONE complete WAV per sentence.
 *     A long sentence therefore waited for all of its audio: 4656 ms from final
 *     text to sound in a live three-participant test.
 *   - It also only ever synthesises ONE language per session, which forced one
 *     full recognition session per (speaker x language). Recognition is billed
 *     by audio time and runs continuously, so that multiplied the cost too.
 *
 * WHAT THIS DOES INSTEAD
 *   - One recogniser per speaker, with target languages added and removed while
 *     it runs (measured: adding fr/de mid-session appeared on the next sentence,
 *     removing ur dropped it). A new listener language needs no new recognition
 *     session and no reconnect.
 *   - A separate synthesiser per language streams audio: ~29 chunks per
 *     sentence, the first ~500 ms after the text regardless of sentence length.
 *   - Every connection is OPENED in advance with Connection.openConnection().
 *     Measured: merely constructing a synthesiser opens nothing — first audio
 *     2682/2861 ms, no better than cold — while openConnection() gave 458/546 ms.
 * ============================================================
 */

const sdk = require('microsoft-cognitiveservices-speech-sdk');
const config = require('./config');
const { getLanguage } = require('./languages');

/** Wall-clock time, for measuring latency against the 3 s NFR. */
const stamp = () => new Date().toISOString().slice(11, 23);

/** 16 kHz mono: what AudioStream delivers and what the voice emits. */
const SAMPLE_RATE = 16000;


/**
 * Open a connection now instead of on first use. Resolves when connected, or
 * after `timeoutMs` — a slow pre-connect must never block the pipeline, it only
 * means the first sentence is cold.
 */
function preconnect(connection, label, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (!ok) console.warn(`[agent] ${stamp()} ${label} | pre-connect did not complete; first use will be cold`);
      resolve();
    };
    connection.connected = () => finish(true);
    connection.openConnection(
      () => {},
      (err) => {
        console.warn(`[agent] ${stamp()} ${label} | pre-connect failed: ${err}`);
        finish(false);
      }
    );
    setTimeout(() => finish(false), timeoutMs);
  });
}

// ============================================================
// Recogniser: speech in, translated TEXT out, for a changing set of languages
// ============================================================

/**
 * @param {object} opts
 * @param {string} opts.speakerIdentity
 * @param {string} opts.sourceLanguage   app-level code the speaker talks in
 * @param {string} opts.firstTarget      app-level code; a translation session
 *                                       needs at least one target to start
 * @param {(e: {text: string, translations: Map<string,string>, finalAt: number, speechStartAt: number}) => void} opts.onFinal
 *        `translations` is keyed by APP-level language code.
 */
function createSpeakerRecognizer({ speakerIdentity, sourceLanguage, firstTarget, onFinal }) {
  const source = getLanguage(sourceLanguage);
  const first = getLanguage(firstTarget);
  if (!source || !first) {
    throw new Error(`Unsupported language pair ${sourceLanguage} -> ${firstTarget}`);
  }

  const speechConfig = sdk.SpeechTranslationConfig.fromSubscription(
    config.AZURE_SPEECH_KEY,
    config.AZURE_SPEECH_REGION
  );
  speechConfig.speechRecognitionLanguage = source.speech;
  speechConfig.addTargetLanguage(first.translator);
  // Deliberately NO voiceName: synthesis is done by createStreamingVoice, which
  // streams. Leaving it unset also stops Azure synthesising audio we would
  // throw away.
  // How long a pause ends a sentence; see AGENT_SEGMENTATION_SILENCE_MS.
  speechConfig.setProperty(sdk.PropertyId.Speech_SegmentationSilenceTimeoutMs, config.SEGMENTATION_SILENCE_MS);

  const pushStream = sdk.AudioInputStream.createPushStream(
    sdk.AudioStreamFormat.getWaveFormatPCM(SAMPLE_RATE, 16, 1)
  );
  const recognizer = new sdk.TranslationRecognizer(speechConfig, sdk.AudioConfig.fromStreamInput(pushStream));

  const label = `${speakerIdentity} (${source.code})`;
  /** app-level code -> translator code, for the languages currently requested. */
  const targets = new Map([[first.code, first.translator]]);
  let closed = false;
  /** Time the current sentence was first heard, for end-to-end latency. */
  let speechStartAt = 0;

  recognizer.recognizing = () => {
    if (!speechStartAt) speechStartAt = Date.now();
  };

  recognizer.recognized = (_s, e) => {
    if (e.result.reason !== sdk.ResultReason.TranslatedSpeech) return;
    const text = (e.result.text || '').trim();
    const startedAt = speechStartAt;
    speechStartAt = 0;
    if (!text) return;

    const translations = new Map();
    for (const [appCode, translatorCode] of targets) {
      const value = (e.result.translations.get(translatorCode) || '').trim();
      if (value) translations.set(appCode, value);
    }

    const finalAt = Date.now();
    console.log(
      `[agent] ${stamp()} ${label} | FINAL "${text}" ` +
        `(${[...translations.keys()].join(',') || 'no targets'}` +
        `${startedAt ? `, ${finalAt - startedAt}ms after speech began` : ''})`
    );
    onFinal({ text, translations, finalAt, speechStartAt: startedAt });
  };

  recognizer.canceled = (_s, e) => {
    if (e.reason === sdk.CancellationReason.Error) {
      console.error(`[agent] ${stamp()} ${label} | recognition error: ${e.errorDetails}`);
    }
  };

  const connection = sdk.Connection.fromRecognizer(recognizer);
  const started = preconnect(connection, label).then(
    () =>
      new Promise((resolve, reject) => recognizer.startContinuousRecognitionAsync(resolve, reject))
  );

  return {
    label,
    sourceLanguage: source.code,
    started,

    /** Targets currently being translated, as app-level codes. */
    targets() {
      return new Set(targets.keys());
    },

    /** Start producing a language — on the RUNNING session, no reconnect. */
    addTarget(appCode) {
      const lang = getLanguage(appCode);
      if (!lang || targets.has(lang.code) || closed) return;
      recognizer.addTargetLanguage(lang.translator);
      targets.set(lang.code, lang.translator);
    },

    /** Stop producing a language — on the running session. */
    removeTarget(appCode) {
      const translatorCode = targets.get(appCode);
      if (!translatorCode || closed) return;
      recognizer.removeTargetLanguage(translatorCode);
      targets.delete(appCode);
    },

    /** Feed 16 kHz mono PCM. */
    write(int16) {
      if (closed) return;
      pushStream.write(int16.buffer.slice(int16.byteOffset, int16.byteOffset + int16.byteLength));
    },

    async close() {
      if (closed) return;
      closed = true;
      try {
        pushStream.close();
      } catch {
        /* already closed */
      }
      await new Promise((resolve) => recognizer.stopContinuousRecognitionAsync(resolve, resolve));
      try {
        recognizer.close();
      } catch {
        /* already closed */
      }
      console.log(`[agent] ${stamp()} ${label} | recogniser closed`);
    },
  };
}

// ============================================================
// Voice: translated text in, streamed PCM out
// ============================================================

/**
 * @param {object} opts
 * @param {string} opts.language   app-level code to speak in
 * @param {string} opts.label      for logs
 * @param {(pcm: Int16Array) => void} opts.onChunk  16 kHz mono PCM, as produced
 */
function createStreamingVoice({ language, label, onChunk }) {
  const lang = getLanguage(language);
  if (!lang) throw new Error(`Unsupported voice language ${language}`);

  const speechConfig = sdk.SpeechConfig.fromSubscription(config.AZURE_SPEECH_KEY, config.AZURE_SPEECH_REGION);
  speechConfig.speechSynthesisVoiceName = lang.voice;
  // Raw PCM: no container to strip, nothing to decode. Also the fastest format
  // measured — first chunk 1665 ms cold vs 2261 ms for the default.
  speechConfig.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Raw16Khz16BitMonoPcm;

  // null output: we take the audio from the events and publish it ourselves.
  const synthesizer = new sdk.SpeechSynthesizer(speechConfig, null);
  const connection = sdk.Connection.fromSynthesizer(synthesizer);
  const ready = preconnect(connection, label);

  let closed = false;
  /**
   * Sentences are spoken strictly one after another. A synthesiser serves one
   * request at a time, and overlapping two sentences into one track would be
   * unintelligible.
   */
  let queue = Promise.resolve();
  /** A 16-bit sample is 2 bytes; carry an odd trailing byte into the next chunk. */
  let carry = null;

  const toInt16 = (arrayBuffer) => {
    let bytes = Buffer.from(arrayBuffer);
    if (carry !== null) {
      bytes = Buffer.concat([Buffer.from([carry]), bytes]);
      carry = null;
    }
    if (bytes.length % 2 === 1) {
      carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    // Own the buffer at offset 0: AudioFrame hands `data.buffer` to the FFI.
    const out = new Int16Array(bytes.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2);
    return out;
  };

  function speakNow(text, timing) {
    return new Promise((resolve) => {
      let firstChunkAt = 0;
      const requestedAt = Date.now();
      carry = null;

      synthesizer.synthesizing = (_s, e) => {
        const data = e.result && e.result.audioData;
        if (!data || data.byteLength === 0) return;
        if (!firstChunkAt) {
          firstChunkAt = Date.now();
          const fromFinal = timing.finalAt ? firstChunkAt - timing.finalAt : -1;
          const fromSpeech = timing.speechStartAt ? firstChunkAt - timing.speechStartAt : -1;
          console.log(
            `[agent] ${stamp()} ${label} | FIRST AUDIO ${firstChunkAt - requestedAt}ms after request, ` +
              `${fromFinal}ms after final text${fromSpeech >= 0 ? `, ${fromSpeech}ms after speech began` : ''}`
          );
        }
        const pcm = toInt16(data);
        if (pcm.length) onChunk(pcm);
      };

      synthesizer.speakTextAsync(
        text,
        (result) => {
          synthesizer.synthesizing = undefined;
          if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
            console.error(`[agent] ${stamp()} ${label} | synthesis failed: ${result.errorDetails}`);
          }
          resolve();
        },
        (err) => {
          synthesizer.synthesizing = undefined;
          console.error(`[agent] ${stamp()} ${label} | synthesis error: ${err}`);
          resolve();
        }
      );
    });
  }

  return {
    ready,

    /**
     * Queue a sentence. Returns immediately; audio streams through onChunk.
     * @param {string} text
     * @param {{finalAt?: number, speechStartAt?: number}} [timing]
     */
    speak(text, timing = {}) {
      if (closed || !text) return;
      queue = queue.then(() => (closed ? undefined : speakNow(text, timing)));
    },

    async close() {
      if (closed) return;
      closed = true;
      try {
        await queue;
      } catch {
        /* a failed sentence is already logged */
      }
      try {
        synthesizer.close();
      } catch {
        /* already closed */
      }
    },
  };
}

module.exports = { createSpeakerRecognizer, createStreamingVoice, SAMPLE_RATE };
