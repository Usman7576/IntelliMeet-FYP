/**
 * Fakes for the AWS services and LiveKit used by agent unit tests.
 * Require this file first so tests never open real AWS or LiveKit sessions.
 */
const Module = require('module');
const { Readable } = require('stream');

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://unit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'secret';
process.env.AWS_REGION = process.env.AWS_REGION || 'ap-southeast-2';

const log = {
  transcribeClients: [],
  pollyClients: [],
  translateClients: [],
  published: [],
  dataPublished: [],
  unpublished: [],
  frames: [],
};

class FakeCommand {
  constructor(input) {
    this.input = input;
  }
}

class FakeTranscriptResultStream {
  constructor() {
    this.queue = [];
    this.waiters = [];
    this.ended = false;
  }

  push(event) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.queue.push(event);
  }

  end() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  fail(err) {
    this.error = err;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.queue.length) {
        yield this.queue.shift();
        continue;
      }
      if (this.error) throw this.error;
      if (this.ended) return;
      const next = await new Promise((resolve) => this.waiters.push(resolve));
      if (this.error) throw this.error;
      if (next.done) return;
      yield next.value;
    }
  }
}

class FakeTranscribeStreamingClient {
  constructor(options) {
    this.options = options;
    this.events = new FakeTranscriptResultStream();
    log.transcribeClients.push(this);
  }

  async send(command) {
    if (FakeTranscribeStreamingClient.failNextStart) {
      FakeTranscribeStreamingClient.failNextStart = false;
      throw new Error('AWS Transcribe refused');
    }
    this.command = command;
    command.input.AudioStream.on('finish', () => this.events.end());
    return { TranscriptResultStream: this.events };
  }
  failStream(err) {
    this.events.fail(err);
  }
  destroy() {
    this.destroyed = true;
  }
  emitPartial(text) {
    this.events.push({
      TranscriptEvent: {
        Transcript: { Results: [{ IsPartial: true, Alternatives: [{ Transcript: text }] }] },
      },
    });
  }

  emitFinal(text, confidences) {
    const alternative = { Transcript: text };
    if (confidences) {
      alternative.Items = confidences.map((Confidence) => ({ Type: 'pronunciation', Confidence }));
    }
    this.events.push({
      TranscriptEvent: {
        Transcript: { Results: [{ IsPartial: false, Alternatives: [alternative] }] },
      },
    });
  }
}
FakeTranscribeStreamingClient.failNextStart = false;

class FakePollyClient {
  constructor(options) {
    this.options = options;
    this.spoken = [];
    this.requests = [];
    log.pollyClients.push(this);
  }

  async send(command, { abortSignal } = {}) {
    this.spoken.push(command.input.Text);
    this.requests.push(command.input);
    if (FakePollyClient.failNext) {
      FakePollyClient.failNext = false;
      throw new Error('AWS Polly refused');
    }
    if (FakePollyClient.hangNext) {
      FakePollyClient.hangNext = false;
      return new Promise((resolve, reject) => {
        abortSignal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true }
        );
      });
    }
    const chunks = FakePollyClient.nextChunks || [Buffer.from([1, 0, 2, 0])];
    if (FakePollyClient.failAfterFirstChunk) {
      FakePollyClient.failAfterFirstChunk = false;
      return {
        AudioStream: (async function* () {
          yield chunks[0];
          throw new Error('AWS Polly stream broke');
        })(),
      };
    }
    return { AudioStream: Readable.from(chunks) };
  }
  destroy() {
    this.destroyed = true;
  }
}
FakePollyClient.nextChunks = null;
FakePollyClient.failNext = false;
FakePollyClient.hangNext = false;
FakePollyClient.failAfterFirstChunk = false;

class FakeTranslateClient {
  constructor(options) {
    this.options = options;
    log.translateClients.push(this);
  }

  async send(command) {
    log.translations.push(command.input);
    const translated = FakeTranslateClient.responses[command.input.TargetLanguageCode];
    return { TranslatedText: translated || `${command.input.Text}:${command.input.TargetLanguageCode}` };
  }
}
FakeTranslateClient.responses = {};
log.translations = [];

const aws = {
  '@aws-sdk/client-transcribe-streaming': {
    TranscribeStreamingClient: FakeTranscribeStreamingClient,
    StartStreamTranscriptionCommand: FakeCommand,
  },
  '@aws-sdk/client-polly': {
    PollyClient: FakePollyClient,
    SynthesizeSpeechCommand: FakeCommand,
  },
  '@aws-sdk/client-translate': {
    TranslateClient: FakeTranslateClient,
    TranslateTextCommand: FakeCommand,
  },
};

const RoomEvent = {
  TrackSubscribed: 'trackSubscribed',
  TrackUnsubscribed: 'trackUnsubscribed',
  DataReceived: 'dataReceived',
  ParticipantConnected: 'participantConnected',
  ParticipantDisconnected: 'participantDisconnected',
  Disconnected: 'disconnected',
};
const TrackKind = { KIND_AUDIO: 1, KIND_VIDEO: 2 };
const TrackSource = { SOURCE_MICROPHONE: 2, SOURCE_CAMERA: 1 };

class FakeRoom {
  constructor() {
    this.handlers = {};
    this.remoteParticipants = new Map();
    let n = 0;
    this.localParticipant = {
      publishTrack: async (track) => {
        track.sid = `TR_${++n}`;
        log.published.push(track.name);
      },
      publishData: async (data, options) => {
        log.dataPublished.push({ data: Buffer.from(data), options });
      },
      unpublishTrack: async (sid) => log.unpublished.push(sid),
    };
  }

  on(event, fn) {
    this.handlers[event] = fn;
  }

  emit(event, ...args) {
    this.handlers[event]?.(...args);
  }

  async connect(url, token, opts) {
    this.connectedWith = { url, token, opts };
  }

  async disconnect() {
    this.disconnected = true;
  }
}

class FakeAudioStream {
  constructor(track, opts) {
    this.track = track;
    this.opts = opts;
    this.cancelled = false;
    this.frames = [];
    this.waiters = [];
  }

  push(frame) {
    if (this.cancelled) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame);
    else this.frames.push(frame);
  }

  async *[Symbol.asyncIterator]() {
    while (!this.cancelled) {
      if (this.frames.length) {
        yield this.frames.shift();
        continue;
      }
      const frame = await new Promise((resolve) => this.waiters.push(resolve));
      if (frame) yield frame;
    }
  }

  async cancel() {
    this.cancelled = true;
    for (const resolve of this.waiters.splice(0)) resolve(null);
  }
}

const rtc = {
  Room: FakeRoom,
  RoomEvent,
  TrackKind,
  TrackSource,
  AudioStream: FakeAudioStream,
  AudioSource: class {
    constructor(rate, channels) {
      this.rate = rate;
      this.channels = channels;
      this.closed = false;
    }
    async captureFrame(frame) {
      log.frames.push(frame);
    }
    async close() {
      this.closed = true;
    }
  },
  AudioFrame: class {
    constructor(data, rate, channels, samples) {
      Object.assign(this, { data, rate, channels, samples });
    }
  },
  LocalAudioTrack: { createAudioTrack: (name, source) => ({ name, source, sid: null }) },
  TrackPublishOptions: class {},
};

const fakes = { ...aws, '@livekit/rtc-node': rtc, dotenv: { config: () => ({}) } };
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(fakes, request)) return fakes[request];
  return realLoad.call(this, request, parent, isMain);
};

const reset = () => {
  for (const key of Object.keys(log)) log[key].length = 0;
  FakePollyClient.nextChunks = null;
  FakePollyClient.failNext = false;
  FakePollyClient.hangNext = false;
  FakePollyClient.failAfterFirstChunk = false;
  FakeTranscribeStreamingClient.failNextStart = false;
  FakeTranslateClient.responses = {};
};
const quiet = () => {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  return () => Object.assign(console, saved);
};
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = {
  aws,
  rtc,
  log,
  reset,
  quiet,
  tick,
  FakeTranscribeStreamingClient,
  FakePollyClient,
  FakeTranslateClient,
};
