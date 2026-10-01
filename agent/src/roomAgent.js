/**
 * ============================================================
 * Room agent — per-listener fan-out of translated speech
 * ============================================================
 * For every human speaker it:
 *   1. subscribes to that speaker's RAW microphone track (never mutes it),
 *   2. reads it as 16 kHz mono PCM,
 *   3. runs ONE recogniser for that speaker, translating into every language a
 *      listener currently wants,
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
 *   - One recogniser per speaker; languages are added and removed on the RUNNING
 *     session, so a new listener language costs no new recognition session.
 *   - Audio is streamed chunk by chunk from a pre-connected synthesiser, so a
 *     long sentence starts playing as soon as its first chunk exists.
 *   - A silence pump keeps Azure fed while the speaker is quiet, so phrases close
 *     on time instead of stalling.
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
const { isSupported } = require('./languages');
const { createSpeakerRecognizer, createStreamingVoice, SAMPLE_RATE } = require('./translator');

/** 10 ms frames, the cadence the rtc-node tests themselves use. */
const FRAME_SAMPLES = SAMPLE_RATE / 100;

/** Must match frontend/src/hooks/useAiTranslation.ts AI_PRESENCE_TOPIC. */
const PRESENCE_TOPIC = 'ai-presence';

/**
 * Presence older than this is ignored. Clients heartbeat every 10 s, so this is
 * two missed beats.
 */
const PRESENCE_STALE_MS = 25_000;

/** How often to re-evaluate, so stale presence actually closes sessions. */
const SWEEP_MS = 10_000;

/**
 * SILENCE PUMP. Azure's push stream must be fed CONTINUOUSLY: when input stops,
 * recognition stalls instead of closing the phrase. LiveKit stops delivering
 * frames while a speaker is quiet, so without this a translation was measured
 * arriving 20-28 s late. If no frame arrived for this long, feed silence.
 */
const PUMP_INTERVAL_MS = 100;
const PUMP_IDLE_MS = 150;
const SILENCE_100MS = new Int16Array(SAMPLE_RATE / 10);

/** Wall-clock time, for latency measurement against the 3 s NFR. */
const stamp = () => new Date().toISOString().slice(11, 23);

/** Name a translated track so a client finds it without a side-channel. */
const trackNameFor = (identity, lang) => `translation:${identity}:${lang}`;

class RoomAgent {
  constructor() {
    this.room = new Room();
    /** identity -> speaker recogniser (one per speaker) */
    this.recognizers = new Map();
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

    this.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      this.presence.delete(participant.identity);
      void this.detachSpeaker(participant.identity).then(() => this.scheduleReconcile('leave'));
    });

    this.room.on(RoomEvent.TrackUnsubscribed, (_track, publication, participant) => {
      if (publication.source !== TrackSource.SOURCE_MICROPHONE) return;
      if (String(publication.name || '').startsWith('translation:')) return;
      void this.detachSpeaker(participant.identity);
    });

    this.room.on(RoomEvent.Disconnected, () => console.log(`[agent] ${stamp()} disconnected`));

    // autoSubscribe and dynacast are non-optional in this SDK's RoomOptions.
    await this.room.connect(url, token, { autoSubscribe: true, dynacast: false });
    console.log(`[agent] ${stamp()} connected to "${config.ROOM_NAME}" as "${config.AGENT_IDENTITY}"`);

    this.sweepTimer = setInterval(() => this.scheduleReconcile('sweep'), SWEEP_MS);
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

  /** A participant's recognition language: what THEY speak. */
  speakLanguageOf(identity) {
    const p = this.presence.get(identity);
    const lang = p && p.speak;
    return lang && isSupported(lang) ? lang : config.SOURCE_LANGUAGE;
  }

  /** The languages to produce for one speaker, derived from the OTHER listeners. */
  targetLanguagesFor(speakerIdentity) {
    const speak = this.speakLanguageOf(speakerIdentity);
    const now = Date.now();
    const wanted = new Set(config.TARGET_LANGUAGES); // opt-in static languages

    for (const [identity, p] of this.presence) {
      if (identity === speakerIdentity) continue; // never translate me for me
      if (!p.on) continue; // that listener has AI off
      if (now - p.seen > PRESENCE_STALE_MS) continue; // gone quiet
      if (p.hear && isSupported(p.hear)) wanted.add(p.hear);
    }

    wanted.delete(speak); // a no-op pair would just re-read the same words
    return wanted;
  }

  attachSpeaker(track, identity) {
    if (this.streams.has(identity)) return;

    // Ask for exactly the format Azure wants; the native side resamples.
    const stream = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
    this.streams.set(identity, stream);
    console.log(`[agent] ${stamp()} listening to ${identity}`);

    const pump = { lastFrameAt: Date.now(), timer: null };
    pump.timer = setInterval(() => {
      if (Date.now() - pump.lastFrameAt < PUMP_IDLE_MS) return;
      const recognizer = this.recognizers.get(identity);
      if (!recognizer) return;
      try {
        recognizer.write(SILENCE_100MS);
      } catch {
        /* a closing recogniser; the next tick will not find it */
      }
    }, PUMP_INTERVAL_MS);
    this.pumps.set(identity, pump);

    // AudioStream has NO backpressure — it enqueues every frame unconditionally —
    // so this loop only ever does a synchronous buffer copy.
    void (async () => {
      try {
        for await (const frame of stream) {
          pump.lastFrameAt = Date.now();
          const recognizer = this.recognizers.get(identity);
          if (!recognizer) continue; // nobody wants this speaker translated yet
          try {
            recognizer.write(frame.data);
          } catch (err) {
            // One bad write must never kill the whole speaker's stream.
            console.error(`[agent] ${stamp()} write for ${identity} failed:`, err.message);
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

  /** Make recognisers and voices match what listeners currently want. */
  async reconcile(reason) {
    for (const identity of [...this.streams.keys()]) {
      const speak = this.speakLanguageOf(identity);
      const wanted = this.targetLanguagesFor(identity);
      let recognizer = this.recognizers.get(identity);

      // The recognition language is fixed per session: rebuild on change.
      if (recognizer && recognizer.sourceLanguage !== speak) {
        await this.releaseSpeaker(identity, 'speaker changed language');
        recognizer = null;
      }

      // Nobody wants this speaker translated: release everything, so an idle
      // speaker costs no continuously billed recognition session.
      if (wanted.size === 0) {
        if (recognizer || this.pipelineKeysFor(identity).length) {
          await this.releaseSpeaker(identity, 'no listener wants a translation');
        }
        continue;
      }

      // Drop languages no listener wants any more.
      for (const key of this.pipelineKeysFor(identity)) {
        const { lang } = this.pipelines.get(key);
        if (wanted.has(lang)) continue;
        if (recognizer) recognizer.removeTarget(lang);
        await this.stopPipeline(key, 'no listener wants it');
      }

      // Start the recogniser (if this is the speaker's first wanted language) and
      // the language voices IN PARALLEL: recognition connecting, each voice
      // pre-connecting and each track publishing are independent round-trips.
      // Doing them one after another added their times together.
      let recognizerStarting = null;
      if (!recognizer) {
        const firstTarget = [...wanted][0];
        recognizer = createSpeakerRecognizer({
          speakerIdentity: identity,
          sourceLanguage: speak,
          firstTarget,
          onFinal: (event) => this.onFinal(identity, event),
        });
        // Registered now, so the audio loop starts buffering the speaker into
        // the push stream immediately — nothing said while connecting is lost.
        this.recognizers.set(identity, recognizer);
        recognizerStarting = recognizer.started;
      }

      const voicesStarting = (async () => {
        for (const lang of wanted) {
          if (!this.pipelines.has(`${identity}:${lang}`)) await this.startPipeline(identity, lang, reason);
        }
      })();

      const [recognizerResult] = await Promise.allSettled([recognizerStarting, voicesStarting]);
      if (recognizerStarting && recognizerResult.status === 'rejected') {
        console.error(`[agent] ${stamp()} recogniser failed to start for ${identity}:`, recognizerResult.reason);
        this.recognizers.delete(identity);
        await recognizer.close().catch(() => {});
        continue;
      }
      if (recognizerStarting) {
        console.log(`[agent] ${stamp()} recogniser ready for ${identity} (${speak}, ${reason})`);
      }

      // Add new languages to the RUNNING recogniser — no reconnect.
      for (const lang of wanted) recognizer.addTarget(lang); // no-op if present
    }
  }

  /** Fan a finished sentence out to every language voice for that speaker. */
  onFinal(identity, { translations, finalAt, speechStartAt }) {
    for (const key of this.pipelineKeysFor(identity)) {
      const pipeline = this.pipelines.get(key);
      if (!pipeline || !pipeline.voice) continue;
      const text = translations.get(pipeline.lang);
      if (text) pipeline.voice.speak(text, { finalAt, speechStartAt });
    }
  }

  /** One (speaker x language) output: a streaming voice and its published track. */
  async startPipeline(identity, lang, reason) {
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
    const pipeline = { voice: null, source, track, name, lang, audio: Promise.resolve() };
    this.pipelines.set(key, pipeline);

    try {
      // Creating the voice starts its pre-connect immediately; publishing the
      // track runs alongside it, since neither depends on the other.
      pipeline.voice = createStreamingVoice({
        language: lang,
        label: `${identity}->${lang}`,
        onChunk: (pcm) => this.enqueueAudio(key, pcm),
      });
      await this.room.localParticipant.publishTrack(track, options);
      console.log(`[agent] ${stamp()} published "${name}" (${reason})`);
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
      .then(() => this.pushFrames(key, pipeline.source, pcm))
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
    try {
      if (pipeline.voice) await pipeline.voice.close();
    } catch (err) {
      console.error(`[agent] ${stamp()} voice close failed:`, err.message);
    }
    try {
      if (pipeline.track && pipeline.track.sid) {
        await this.room.localParticipant.unpublishTrack(pipeline.track.sid, true);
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
    if (stream) console.log(`[agent] ${stamp()} stopped listening to ${identity}`);
  }

  async shutdown() {
    this.stopping = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.reconciling;
    for (const identity of [...this.streams.keys()]) await this.detachSpeaker(identity);
    await this.room.disconnect();
  }
}

module.exports = { RoomAgent, trackNameFor };
