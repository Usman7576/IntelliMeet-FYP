/**
 * ============================================================
 * Room agent — per-listener fan-out of translated speech
 * ============================================================
 * For every human speaker it:
 *   1. subscribes to that speaker's RAW microphone track (never mutes it),
 *   2. reads it as 16 kHz mono PCM,
 *   3. runs ONE AWS Transcribe stream for that speaker, then translates each
 *      completed utterance into the languages listeners currently want,
 *   4. speaks each translation through a warm, STREAMING voice and publishes it
 *      as `translation:{speakerIdentity}:{lang}`.
 *
 * WHICH LANGUAGES, AND WHY THEY COME FROM LISTENERS
 * ------------------------------------------------
 * Each participant's browser announces, on the `ai-presence` data topic:
 *     { on, speak, hear }
 * For speaker S the agent produces exactly:
 *     { L.hear  for every OTHER participant L with on = true }  minus S's language.
 * Each speaker is recognised in their OWN `speak` language.
 *
 * LATENCY DESIGN (see translator.js for the measurements)
 *   - One streaming recogniser per speaker; AWS Translate runs only for requested
 *     target languages.
 *   - Polly audio is streamed to LiveKit as it arrives.
 *   - Urdu remains text-translatable but has no AWS Transcribe or Polly voice.
 * ============================================================
 */

const {
  Room,
  RoomEvent,
  TrackSource,
  TrackKind,
  AudioStream,
  AudioSource,
  AudioFrame,
  LocalAudioTrack,
  TrackPublishOptions,
} = require('@livekit/rtc-node');

const config = require('./config');
const {
  SUPPORTED_CODES,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
} = require('./languages');
const {
  createSpeakerRecognizer,
  createStreamingVoice,
  translateText,
  SAMPLE_RATE,
} = require('./translator');
const { SpeechGate } = require('./speechGate');

/** 10 ms frames, the cadence the rtc-node tests themselves use. */
const FRAME_SAMPLES = SAMPLE_RATE / 100;

/** Must match frontend/src/hooks/useAiTranslation.ts AI_PRESENCE_TOPIC. */
const PRESENCE_TOPIC = 'ai-presence';
const TRANSCRIPT_TOPIC = 'transcript';

/**
 * Presence older than this is ignored. Clients heartbeat every 10 s, so this is
 * two missed beats.
 */
const PRESENCE_STALE_MS = 25_000;

/** How often to re-evaluate, so stale presence actually closes sessions. */
const SWEEP_MS = 10_000;

/**
 * Keep the PCM stream active across quiet stretches so Transcribe can finalize
 * the current utterance instead of waiting indefinitely for another audio frame.
 */
const PUMP_INTERVAL_MS = 100;
const PUMP_IDLE_MS = 150;
const SILENCE_100MS = new Int16Array(SAMPLE_RATE / 10);
const POLLY_FIRST_CHUNK_TIMEOUT_MS = 10000;

/** Wall-clock time, for latency measurement against the 3 s NFR. */
const stamp = () => new Date().toISOString().slice(11, 23);

/** Name a translated track so a client finds it without a side-channel. */
const trackNameFor = (identity, lang) => `translation:${identity}:${lang}`;

class RoomAgent {
  /**
   * @param {object}   [opts]
   * @param {Function} [opts.onIdle] Called once, with a reason, when the agent
   *        should leave: the room has had no people for EMPTY_ROOM_GRACE_MS,
   *        or the room itself was closed. The caller shuts the process down.
   */
  constructor({
    onIdle,
    onTranscript,
    transcribeRetryBaseMs = 1000,
    transcribeMaxRetries = 3,
    retryRandom = Math.random,
    pollyFirstChunkTimeoutMs = POLLY_FIRST_CHUNK_TIMEOUT_MS,
  } = {}) {
    this.room = new Room();
    this.onIdle = typeof onIdle === 'function' ? onIdle : null;
    /** Receives one record per finished sentence while transcription is on. */
    this.onTranscript = typeof onTranscript === 'function' ? onTranscript : null;
    /** Set from the backend: { enabled, language }. */
    this.transcript = { enabled: false, language: null };
    this.supportedLanguageCodes = new Set(SUPPORTED_CODES);
    this.sentenceCounter = 0;
    this.emptyTimer = null;
    this.idleReported = false;
    /** identity -> speaker recogniser (one per speaker) */
    this.recognizers = new Map();
    this.recognizerRetries = new Map();
    this.recognizerRetryAttempts = new Map();
    this.recognizerRetryGenerations = new Map();
    this.transcribeRetryBaseMs = transcribeRetryBaseMs;
    this.transcribeMaxRetries = transcribeMaxRetries;
    this.retryRandom = retryRandom;
    this.pollyFirstChunkTimeoutMs = pollyFirstChunkTimeoutMs;
    /** identity -> serial queue of final utterances */
    this.finalQueues = new Map();
    /** `${identity}:${lang}` -> { voice, source, track, lang, audio } */
    this.pipelines = new Map();
    /** identity -> AudioStream */
    this.streams = new Map();
    /** identity -> { timer, lastFrameAt } */
    this.pumps = new Map();
    /** identity -> { on, speak, hear, seen } */
    this.presence = new Map();
    this.stopping = false;
    /** Serialises reconciliation so concurrent events never double-start anything. */
    this.reconciling = Promise.resolve();
    this.sweepTimer = null;
  }

  isAgent(identity) {
    return typeof identity === 'string' && identity.startsWith(config.AGENT_IDENTITY);
  }

  /** People (not agents) currently in the room, optionally ignoring one who is leaving. */
  humanCount(leavingIdentity = null) {
    const participants = this.room.remoteParticipants;
    if (!participants || typeof participants.values !== 'function') return 0;
    let count = 0;
    for (const p of participants.values()) {
      if (!p || this.isAgent(p.identity) || p.identity === leavingIdentity) continue;
      count += 1;
    }
    return count;
  }

  /** Leave soon if nobody is here; cancel that if somebody is. */
  checkOccupancy(leavingIdentity = null) {
    if (this.stopping || this.idleReported) return;
    if (this.humanCount(leavingIdentity) > 0) {
      if (this.emptyTimer) {
        clearTimeout(this.emptyTimer);
        this.emptyTimer = null;
      }
      return;
    }
    if (this.emptyTimer) return;
    this.emptyTimer = setTimeout(() => {
      this.emptyTimer = null;
      if (this.humanCount() === 0) this.reportIdle('room empty');
    }, config.EMPTY_ROOM_GRACE_MS);
    if (typeof this.emptyTimer.unref === 'function') this.emptyTimer.unref();
  }

  reportIdle(reason) {
    if (this.idleReported || this.stopping) return;
    this.idleReported = true;
    console.log(`[agent] ${stamp()} leaving: ${reason}`);
    if (this.onIdle) this.onIdle(reason);
  }

  async connect(url, token) {
    // Handlers are registered BEFORE connect(), or participants already in the
    // room when the agent joins are missed.
    this.room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      if (publication.source !== TrackSource.SOURCE_MICROPHONE) return;
      // Another agent's output is a translation, not a speaker.
      if (this.isAgent(participant.identity)) return;
      if (String(publication.name || '').startsWith('translation:')) return;
      this.attachSpeaker(track, participant.identity);
    });

    this.room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      if (topic !== PRESENCE_TOPIC || !participant || this.isAgent(participant.identity)) return;
      this.onPresence(participant.identity, payload);
    });

    this.room.on(RoomEvent.ParticipantConnected, () => this.checkOccupancy());

    this.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      this.presence.delete(participant.identity);
      void this.detachSpeaker(participant.identity).then(() => this.scheduleReconcile('leave'));
      this.checkOccupancy(participant.identity);
    });

    this.room.on(RoomEvent.TrackUnsubscribed, (_track, publication, participant) => {
      if (publication.source !== TrackSource.SOURCE_MICROPHONE) return;
      if (String(publication.name || '').startsWith('translation:')) return;
      void this.detachSpeaker(participant.identity);
    });

    // The room was closed under us (host ended it, or the agent was removed):
    // there is nothing left to serve.
    this.room.on(RoomEvent.Disconnected, () => {
      console.log(`[agent] ${stamp()} disconnected`);
      this.reportIdle('disconnected from room');
    });

    // autoSubscribe and dynacast are non-optional in this SDK's RoomOptions.
    await this.room.connect(url, token, { autoSubscribe: true, dynacast: false });
    console.log(`[agent] ${stamp()} connected to "${config.ROOM_NAME}" as "${config.AGENT_IDENTITY}"`);

    this.sweepTimer = setInterval(() => this.scheduleReconcile('sweep'), SWEEP_MS);
    // The backend starts the agent when someone asks to join, so the room may
    // still be empty here. Start the grace clock now; a connect cancels it.
    this.checkOccupancy();
  }

  onPresence(identity, payload) {
    let body;
    try {
      body = JSON.parse(Buffer.from(payload).toString('utf8'));
    } catch {
      console.warn(`[agent] ${stamp()} malformed presence from ${identity}`);
      return;
    }
    if (typeof body !== 'object' || body === null) return;

    const next = {
      on: body.on === true,
      // Older clients send only `lang` (their spoken language).
      speak: typeof body.speak === 'string' ? body.speak : typeof body.lang === 'string' ? body.lang : null,
      hear: typeof body.hear === 'string' ? body.hear : null,
      seen: Date.now(),
    };
    const prev = this.presence.get(identity);
    this.presence.set(identity, next);

    if (!prev || prev.on !== next.on || prev.speak !== next.speak || prev.hear !== next.hear) {
      console.log(
        `[agent] ${stamp()} presence ${identity}: speaks=${next.speak} hears=${next.hear} ai=${next.on ? 'ON' : 'OFF'}`
      );
      this.scheduleReconcile('presence');
    }
  }

  /**
   * Turn transcription on/off, or change its language. While on, EVERY
   * speaker is recognised (even if no listener has AI on), and each
   * sentence is also translated into the transcript language.
   */
  setTranscript({ enabled, language } = {}) {
    const next = {
      enabled: enabled === true && this.isLanguageSupported(language),
      language: enabled === true && this.isLanguageSupported(language) ? language : null,
    };
    if (next.enabled === this.transcript.enabled && next.language === this.transcript.language) return;
    this.transcript = next;
    console.log(
      `[agent] ${stamp()} transcript ${next.enabled ? `ON (${next.language})` : 'OFF'}`
    );
    this.scheduleReconcile('transcript');
  }

  setSupportedLanguages(codes = []) {
    const supported = new Set([
      ...SUPPORTED_CODES,
      ...(Array.isArray(codes) ? codes.filter((code) => typeof code === 'string') : []),
    ]);
    if (
      supported.size === this.supportedLanguageCodes.size &&
      [...supported].every((code) => this.supportedLanguageCodes.has(code))
    ) return;
    this.supportedLanguageCodes = supported;
    this.scheduleReconcile('language-catalog');
  }

  isLanguageSupported(code) {
    return typeof code === 'string' && this.supportedLanguageCodes.has(code);
  }

  /** Text translations requested by listeners, plus the optional transcript language. */
  translationTargetsFor(speakerIdentity, listenerLanguages) {
    const targets = new Set(listenerLanguages);
    const { enabled, language } = this.transcript;
    if (enabled && language !== this.speakLanguageOf(speakerIdentity)) targets.add(language);
    return targets;
  }

  /** A participant's recognition language: what THEY speak. */
  speakLanguageOf(identity) {
    const p = this.presence.get(identity);
    const lang = p && p.speak;
    return lang && this.isLanguageSupported(lang) ? lang : config.SOURCE_LANGUAGE;
  }

  /** The languages to produce for one speaker, derived from the OTHER listeners. */
  targetLanguagesFor(speakerIdentity) {
    const speak = this.speakLanguageOf(speakerIdentity);
    const now = Date.now();
    const wanted = new Set(config.TARGET_LANGUAGES);

    for (const [identity, p] of this.presence) {
      if (identity === speakerIdentity) continue; // never translate me for me
      if (!p.on) continue; // that listener has AI off
      if (now - p.seen > PRESENCE_STALE_MS) continue; // gone quiet
      if (p.hear && this.isLanguageSupported(p.hear)) wanted.add(p.hear);
    }

    wanted.delete(speak); // a no-op pair would just re-read the same words
    return wanted;
  }

  attachSpeaker(track, identity) {
    if (this.streams.has(identity)) return;

    // Ask for the format AWS Transcribe Streaming accepts; the native side resamples.
    const stream = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
    const speechGate = new SpeechGate();
    this.streams.set(identity, stream);
    console.log(`[agent] ${stamp()} listening to ${identity}`);

    const pump = { lastAudioAt: Date.now(), timer: null };
    pump.timer = setInterval(() => {
      if (Date.now() - pump.lastAudioAt < PUMP_IDLE_MS) return;
      const recognizer = this.recognizers.get(identity);
      if (!recognizer) return;
      try {
        recognizer.write(SILENCE_100MS);
        pump.lastAudioAt = Date.now();
      } catch {
        /* a closing recogniser; the next tick will not find it */
      }
    }, PUMP_INTERVAL_MS);
    this.pumps.set(identity, pump);

    // AudioStream has NO backpressure — it enqueues every frame unconditionally —
    // so this loop only performs synchronous frame filtering and buffer writes.
    void (async () => {
      try {
        for await (const frame of stream) {
          const recognizer = this.recognizers.get(identity);
          if (!recognizer) continue; // nobody wants this speaker translated yet
          const speechFrames = speechGate.process(frame.data);
          for (const speechFrame of speechFrames) {
            try {
              recognizer.write(speechFrame);
              pump.lastAudioAt = Date.now();
            } catch (err) {
              // One bad write must never kill the whole speaker's stream.
              console.error(`[agent] ${stamp()} write for ${identity} failed:`, err.message);
            }
          }
        }
      } catch (err) {
        if (!this.stopping) console.error(`[agent] ${stamp()} audio stream for ${identity} ended:`, err.message);
      }
    })();

    this.scheduleReconcile('speaker-joined');
  }

  pipelineKeysFor(identity) {
    const prefix = `${identity}:`;
    return [...this.pipelines.keys()].filter((key) => key.startsWith(prefix));
  }

  scheduleReconcile(reason) {
    if (this.stopping) return this.reconciling;
    this.reconciling = this.reconciling
      .then(() => this.reconcile(reason))
      .catch((err) => console.error(`[agent] ${stamp()} reconcile (${reason}) failed:`, err.message));
    return this.reconciling;
  }

  cancelRecognizerRetry(identity) {
    const retry = this.recognizerRetries.get(identity);
    if (retry) clearTimeout(retry.timer);
    this.recognizerRetries.delete(identity);
    this.recognizerRetryAttempts.delete(identity);
    this.recognizerRetryGenerations.set(identity, (this.recognizerRetryGenerations.get(identity) || 0) + 1);
  }

  createRecognizer(identity, sourceLanguage) {
    let recognizer;
    recognizer = createSpeakerRecognizer({
      speakerIdentity: identity,
      sourceLanguage,
      onFinal: (event) => this.onFinal(identity, event),
      onError: (err) => this.handleRecognizerFailure(identity, recognizer, err),
    });
    return recognizer;
  }

  handleRecognizerFailure(identity, recognizer, err) {
    if (this.stopping || this.recognizers.get(identity) !== recognizer) return;
    this.recognizers.delete(identity);
    const attempt = (this.recognizerRetryAttempts.get(identity) || 0) + 1;
    this.recognizerRetryAttempts.set(identity, attempt);
    void recognizer.close().catch((closeError) =>
      console.error(`[agent] ${stamp()} failed recogniser cleanup for ${identity}:`, closeError.message)
    );

    if (attempt > this.transcribeMaxRetries) {
      this.recognizerRetryAttempts.delete(identity);
      console.error(
        `[agent] ${stamp()} exhausted Transcribe retries for ${identity} after ${attempt - 1} attempts:`,
        err.message
      );
      return;
    }

    const generation = this.recognizerRetryGenerations.get(identity) || 0;
    const backoff = this.transcribeRetryBaseMs * 2 ** (attempt - 1);
    const delay = Math.max(1, Math.round(backoff * (0.5 + this.retryRandom())));
    console.warn(
      `[agent] ${stamp()} restarting Transcribe for ${identity} in ${delay}ms ` +
        `(attempt ${attempt}/${this.transcribeMaxRetries}): ${err.message}`
    );
    const timer = setTimeout(async () => {
      this.recognizerRetries.delete(identity);
      if (
        this.stopping ||
        (this.recognizerRetryGenerations.get(identity) || 0) !== generation ||
        !this.streams.has(identity) ||
        this.recognizers.has(identity) ||
        (!this.transcript.enabled && this.targetLanguagesFor(identity).size === 0)
      ) {
        return;
      }

      const sourceLanguage = this.speakLanguageOf(identity);
      if (!isSpeechRecognitionSupported(sourceLanguage)) return;
      const replacement = this.createRecognizer(identity, sourceLanguage);
      this.recognizers.set(identity, replacement);
      try {
        await replacement.started;
        if (this.recognizers.get(identity) === replacement) {
          console.log(`[agent] ${stamp()} recogniser recovered for ${identity} (${sourceLanguage})`);
        }
      } catch (startError) {
        this.handleRecognizerFailure(identity, replacement, startError);
      }
    }, delay);
    this.recognizerRetries.set(identity, { timer, generation });
  }

  /** Make recognisers and voices match what listeners currently want. */
  async reconcile(reason) {
    for (const identity of [...this.streams.keys()]) {
      // Any preference/transcription change takes precedence over a stale retry.
      if (this.recognizerRetries.has(identity)) this.cancelRecognizerRetry(identity);
      const speak = this.speakLanguageOf(identity);
      // `wanted` contains every listener target, including text-only languages.
      const wanted = this.targetLanguagesFor(identity);
      const transcribing = this.transcript.enabled;
      let recognizer = this.recognizers.get(identity);

      if (!isSpeechRecognitionSupported(speak)) {
        if (recognizer || this.pipelineKeysFor(identity).length) {
          await this.releaseSpeaker(identity, 'source language has no AWS Transcribe support');
        }
        continue;
      }

      // The recognition language is fixed per session: rebuild on change.
      if (recognizer && recognizer.sourceLanguage !== speak) {
        await this.releaseSpeaker(identity, 'speaker changed language');
        recognizer = null;
      }

      // Nobody wants this speaker translated and nothing is being transcribed:
      // release everything, so an idle speaker costs no continuously billed
      // recognition session.
      if (wanted.size === 0 && !transcribing) {
        if (recognizer || this.pipelineKeysFor(identity).length) {
          await this.releaseSpeaker(identity, 'no listener wants a translation');
        }
        continue;
      }

      // Drop audio tracks no listener wants any more.
      for (const key of this.pipelineKeysFor(identity)) {
        const { lang } = this.pipelines.get(key);
        if (wanted.has(lang)) continue;
        await this.stopPipeline(key, 'no listener wants it');
      }

      // Start the recogniser (if this is the speaker's first wanted language) and
      // the requested Polly voices IN PARALLEL: recognition startup and track
      // publication do not depend on one another.
      let recognizerStarting = null;
      if (!recognizer) {
        recognizer = this.createRecognizer(identity, speak);
        // Registered now, so the audio loop starts buffering the speaker into
        // the push stream immediately — nothing said while connecting is lost.
        this.recognizers.set(identity, recognizer);
        recognizerStarting = recognizer.started;
      }

      const voicesStarting = (async () => {
        for (const lang of wanted) {
          if (!isSpeechSynthesisSupported(lang)) continue;
          if (!this.pipelines.has(`${identity}:${lang}`)) await this.startPipeline(identity, lang);
        }
      })();

      const [recognizerResult] = await Promise.allSettled([recognizerStarting, voicesStarting]);
      if (recognizerStarting && recognizerResult.status === 'rejected') {
        console.error(`[agent] ${stamp()} recogniser failed to start for ${identity}:`, recognizerResult.reason);
        this.handleRecognizerFailure(identity, recognizer, recognizerResult.reason);
        continue;
      }
      if (recognizerStarting) {
        console.log(`[agent] ${stamp()} recogniser ready for ${identity} (${speak}, ${reason})`);
      }

    }
  }

  /** Translate one final sentence, publish its text, and queue its Polly audio. */
  onFinal(identity, event) {
    const previous = this.finalQueues.get(identity) || Promise.resolve();
    const current = previous
      .then(() => this.processFinal(identity, event))
      .catch((err) => console.error(`[agent] ${stamp()} sentence processing failed for ${identity}:`, err.message));
    this.finalQueues.set(identity, current);
    return current;
  }

  async processFinal(identity, { text, finalAt, speechStartAt }) {
    const original = typeof text === 'string' ? text.trim() : '';
    if (!original) return;

    const recognizer = this.recognizers.get(identity);
    const sourceLanguage = (recognizer && recognizer.sourceLanguage) || this.speakLanguageOf(identity);
    const targets = this.translationTargetsFor(identity, this.targetLanguagesFor(identity));
    const translations = new Map();
    await Promise.all([...targets].map(async (targetLanguage) => {
      try {
        translations.set(targetLanguage, await translateText(original, sourceLanguage, targetLanguage));
      } catch (err) {
        console.error(
          `[agent] ${stamp()} translation failed for ${identity} (${sourceLanguage}->${targetLanguage}):`,
          err.message
        );
      }
    }));

    for (const key of this.pipelineKeysFor(identity)) {
      const pipeline = this.pipelines.get(key);
      const translated = pipeline && translations.get(pipeline.lang);
      if (pipeline && pipeline.voice && translated) {
        pipeline.voice.speak(translated, {
          onStart: () => {
            if (pipeline.published || pipeline.firstAudioTimer) return;
            pipeline.firstAudioTimer = setTimeout(() => {
              pipeline.firstAudioTimer = null;
              if (this.pipelines.get(key) !== pipeline || pipeline.published) return;
              console.error(`[agent] ${stamp()} Polly produced no first audio chunk for ${key}`);
              void this.stopPipeline(key, 'Polly first audio timeout');
            }, this.pollyFirstChunkTimeoutMs);
          },
          onFirstChunk: () => {
            if (pipeline.firstAudioTimer) clearTimeout(pipeline.firstAudioTimer);
            pipeline.firstAudioTimer = null;
          },
        });
      }
    }

    const participant = this.room.remoteParticipants && this.room.remoteParticipants.get(identity);
    const packet = {
      speakerIdentity: identity,
      speakerName: (participant && participant.name) || '',
      text: original,
      lang: sourceLanguage,
      translations: Object.fromEntries(translations),
    };
    try {
      await this.room.localParticipant.publishData(Buffer.from(JSON.stringify(packet)), {
        reliable: true,
        topic: TRANSCRIPT_TOPIC,
      });
    } catch (err) {
      console.error(`[agent] ${stamp()} transcript broadcast failed for ${identity}:`, err.message);
    }

    this.recordSentence(identity, {
      text: original,
      translations,
      finalAt,
      speechStartAt,
    });
  }

  /** Hand one finished sentence to the transcript sink, in the transcript language. */
  recordSentence(identity, { text, translations, finalAt, speechStartAt }) {
    const { enabled, language } = this.transcript;
    const original = typeof text === 'string' ? text.trim() : '';
    if (!enabled || !this.onTranscript || !original) return;

    const recognizer = this.recognizers.get(identity);
    const sourceLanguage = (recognizer && recognizer.sourceLanguage) || this.speakLanguageOf(identity);
    // Same language: the recognised text IS the transcript. Otherwise use the
    // translation; if AWS Translate did not return one, keep the original and label
    // it with the language it is actually in.
    const translated = language === sourceLanguage ? original : translations && translations.get(language);
    const participant = this.room.remoteParticipants && this.room.remoteParticipants.get(identity);
    const endedAt = Number.isFinite(finalAt) ? finalAt : Date.now();
    const startedAt = Number.isFinite(speechStartAt) ? Math.min(speechStartAt, endedAt) : endedAt;

    this.sentenceCounter += 1;
    this.onTranscript({
      clientId: `${config.AGENT_IDENTITY}:${identity}:${startedAt}:${this.sentenceCounter}`,
      speakerId: identity,
      speakerName: (participant && participant.name) || '',
      sourceLanguage,
      originalText: original,
      language: translated ? language : sourceLanguage,
      text: translated || original,
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
    });
  }

  /** One (speaker x language) output: a streaming voice and its published track. */
  async startPipeline(identity, lang) {
    const key = `${identity}:${lang}`;
    if (this.pipelines.has(key)) return;

    // queueSize is MILLISECONDS (default 1000), not a frame count.
    const source = new AudioSource(SAMPLE_RATE, 1, 1000);
    const name = trackNameFor(identity, lang);
    // The NAME is set here: TrackPublishOptions has no name field.
    const track = LocalAudioTrack.createAudioTrack(name, source);
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;

    // Reserve the slot first so a concurrent event cannot start a duplicate.
    const pipeline = {
      voice: null,
      source,
      track,
      options,
      name,
      lang,
      published: false,
      firstAudioTimer: null,
      audio: Promise.resolve(),
    };
    this.pipelines.set(key, pipeline);

    try {
      // Prepare the voice now, but don't publish a silent track. Listeners keep
      // hearing the speaker's original until the first translated audio arrives.
      pipeline.voice = createStreamingVoice({
        language: lang,
        label: `${identity}->${lang}`,
        onChunk: (pcm) => this.enqueueAudio(key, pcm),
        onError: (err) => {
          if (this.pipelines.get(key) === pipeline) {
            console.error(`[agent] ${stamp()} stopping ${key} after Polly failure:`, err.message);
            void this.stopPipeline(key, 'Polly synthesis failed');
          }
        },
      });
    } catch (err) {
      console.error(`[agent] ${stamp()} failed to start ${key}:`, err.message);
      this.pipelines.delete(key);
      await this.releasePipeline(pipeline);
    }
  }

  /**
   * Queue a streamed chunk for publishing. Chunks arrive faster than real time;
   * chaining keeps them in order, and each `captureFrame` resolves once its frame
   * is consumed, which paces playback at normal speed.
   */
  enqueueAudio(key, pcm) {
    const pipeline = this.pipelines.get(key);
    if (!pipeline) return;
    pipeline.audio = pipeline.audio
      .then(async () => {
        if (!this.pipelines.has(key)) return;
        if (!pipeline.published) {
          await this.room.localParticipant.publishTrack(pipeline.track, pipeline.options);
          pipeline.published = true;
          console.log(`[agent] ${stamp()} published "${pipeline.name}" (first audio)`);
          if (!this.pipelines.has(key)) {
            await this.room.localParticipant.unpublishTrack(pipeline.track.sid, true);
            pipeline.published = false;
            return;
          }
        }
        await this.pushFrames(key, pipeline.source, pcm);
      })
      .catch((err) => console.error(`[agent] ${stamp()} audio publish failed for ${key}:`, err.message));
  }

  async pushFrames(key, source, pcm) {
    for (let offset = 0; offset < pcm.length; offset += FRAME_SAMPLES) {
      if (!this.pipelines.has(key)) return; // torn down mid-sentence
      const slice = pcm.subarray(offset, Math.min(offset + FRAME_SAMPLES, pcm.length));
      // Copy so the Int16Array owns its buffer at offset 0: AudioFrame hands
      // `data.buffer` straight to the FFI, and a view would send wrong bytes.
      const owned = new Int16Array(slice.length);
      owned.set(slice);
      await source.captureFrame(new AudioFrame(owned, SAMPLE_RATE, 1, owned.length));
    }
  }

  async stopPipeline(key, why) {
    const pipeline = this.pipelines.get(key);
    if (!pipeline) return;
    this.pipelines.delete(key);
    await this.releasePipeline(pipeline);
    console.log(`[agent] ${stamp()} closed "${pipeline.name}" (${why})`);
  }

  async releasePipeline(pipeline) {
    if (pipeline.firstAudioTimer) clearTimeout(pipeline.firstAudioTimer);
    pipeline.firstAudioTimer = null;
    try {
      if (pipeline.voice) await pipeline.voice.close();
    } catch (err) {
      console.error(`[agent] ${stamp()} voice close failed:`, err.message);
    }
    await pipeline.audio;
    try {
      if (pipeline.published && pipeline.track && pipeline.track.sid) {
        await this.room.localParticipant.unpublishTrack(pipeline.track.sid, true);
        pipeline.published = false;
      }
    } catch (err) {
      console.error(`[agent] ${stamp()} unpublish failed:`, err.message);
    }
    try {
      await pipeline.source.close();
    } catch (err) {
      console.error(`[agent] ${stamp()} source close failed:`, err.message);
    }
  }

  /** Close a speaker's recogniser and every one of their language outputs. */
  async releaseSpeaker(identity, why) {
    this.cancelRecognizerRetry(identity);
    for (const key of this.pipelineKeysFor(identity)) await this.stopPipeline(key, why);
    const recognizer = this.recognizers.get(identity);
    if (recognizer) {
      this.recognizers.delete(identity);
      await recognizer.close().catch((err) =>
        console.error(`[agent] ${stamp()} recogniser close failed:`, err.message)
      );
    }
  }

  async detachSpeaker(identity) {
    const pump = this.pumps.get(identity);
    if (pump) {
      clearInterval(pump.timer);
      this.pumps.delete(identity);
    }
    const stream = this.streams.get(identity);
    if (stream) {
      this.streams.delete(identity);
      // room.disconnect() does NOT tear down AudioStreams; cancel explicitly.
      try {
        await stream.cancel();
      } catch {
        /* already cancelled */
      }
    }
    await this.releaseSpeaker(identity, 'speaker left');
    await this.finalQueues.get(identity);
    this.finalQueues.delete(identity);
    if (stream) console.log(`[agent] ${stamp()} stopped listening to ${identity}`);
  }

  async shutdown() {
    this.stopping = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
    await this.reconciling;
    for (const identity of [...this.streams.keys()]) await this.detachSpeaker(identity);
    await Promise.all(this.finalQueues.values());
    await this.room.disconnect();
  }
}

module.exports = { RoomAgent, trackNameFor };
