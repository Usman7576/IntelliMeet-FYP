# IntelliMeet Translation Agent

A server-side LiveKit participant that listens to every speaker and publishes
**synthesised translated speech** in exactly the languages listeners have asked
for.

Routing is **listener-controlled**: a speaker's raw microphone track is never
muted or unpublished. Each listener's own client decides what it hears, by
subscribing to the translated track in its language and unsubscribing that
speaker's raw track (`frontend/src/hooks/useAudioRouting.ts`). Listeners with AI
off are unaffected.

```
speaker's RAW mic ──(agent subscribes, never mutes)──▶ AudioStream, 16 kHz mono
                                                              │
                             silence pump keeps it fed ──────▶│
                                                              ▼
                                  ONE TranslationRecognizer per speaker
                                  text in every language a listener wants
                                         │ final sentence
                        ┌────────────────┼────────────────┐
                        ▼                ▼                ▼
                 streaming voice   streaming voice   streaming voice
                    (ur)              (en)              (fr)
                        │                │                │
            translation:{speaker}:ur   ...:en          ...:fr     ◀── LiveKit tracks
```

## Verified end to end

`test/fanout.js` runs three real participants against real LiveKit Cloud and
real Azure (`eastasia`) — A speaks English, B speaks Urdu, C has AI off:

| Check | Result |
|---|---|
| Agent produces exactly `A:ur` and `B:en`; C (AI off) causes no session | ✅ |
| B receives A's English as Urdu **audio** | ✅ |
| A receives B's Urdu as English **audio** | ✅ |
| C turns on French → `A:fr` and `B:fr` added for every speaker | ✅ |
| C turns off → French outputs closed | ✅ |

**Latency** — speaker stops talking → listener *receives* translated audio,
against NFR 3.3.1 (≤ 3 s):

| Direction | Measured |
|---|---|
| A (English) → B hears Urdu | **1822 ms** |
| B (Urdu) → A hears English | **2273 ms** |

## Running it

One process serves one room. The room name is the meeting ID.

```bash
cd agent
npm install
node src/index.js --room <meeting-id>
```

Configuration lives in `agent/.env` (see `.env.example`). The agent also reads
`../backend/.env`, so LiveKit and Azure credentials set there are reused.

| Variable | Meaning |
|---|---|
| `AGENT_ROOM` | Room to serve; `--room` overrides it |
| `AGENT_IDENTITY` | Identity in the room (default `translator`) |
| `AGENT_SEGMENTATION_SILENCE_MS` | Pause that ends a sentence (default `800`). **Latency lever** — see below |
| `AGENT_TARGET_LANGUAGES` | Optional languages to *always* produce. Normally empty: languages come from listeners |
| `AGENT_SOURCE_LANGUAGE` | Fallback spoken language, used only until a participant announces theirs |

## Where the languages come from

Every participant's browser announces, on the `ai-presence` data topic and every
10 seconds:

```json
{ "on": true, "speak": "ur", "hear": "ur" }
```

For speaker S the agent produces `{ hear of every OTHER participant with on = true }`
minus S's own language, and recognises S in S's own `speak` language.

Preferences travel on the data channel rather than as participant attributes on
purpose. `setAttributes` needs the `canUpdateOwnMetadata` grant, and that grant
would also let a participant rewrite their own metadata — which is where the
HOST role is read from (`frontend/src/lib/livekit.ts` `roleOf`).

## Latency design

Each item below was measured before it was adopted.

| Technique | Why | Measured effect |
|---|---|---|
| **Streaming synthesis** from a separate `SpeechSynthesizer` | With `voiceName`, the recogniser returns ONE complete WAV per sentence, so long sentences wait for all their audio | Final text → first audio: **4656 ms → 330–1008 ms** |
| **Pre-opened connections** (`Connection.openConnection()`) | Constructing a synthesiser opens nothing; the first sentence paid the whole setup | First audio **2682 ms → 458 ms** |
| **One recogniser per speaker**, languages changed on the running session | A new listener language needs no new recognition session | New language live: **3–6 s → 0.1–0.8 s** |
| **Recogniser and voices start in parallel** | Independent round-trips were running one after another | Removes the sum of their setup times |
| **Silence pump** | Azure stalls rather than closing a sentence when input stops, and LiveKit sends nothing while a speaker is quiet | Stall **20–28 s → none** |
| **Raw 16 kHz PCM** output | No container to strip, nothing to decode | Fastest format measured |

### Further levers, not applied by default

- **`AGENT_SEGMENTATION_SILENCE_MS`** — every sentence waits this long after the
  speaker stops. `500`–`600` is faster, but long sentences get split.
- **Region placement** — LiveKit connects via UAE and Azure Speech is in East
  Asia. Moving Azure nearer your users, and running this agent near both, cuts
  every round-trip. Before switching region, confirm it supports Urdu
  recognition (`ur-IN`) and the `ur-PK-UzmaNeural` voice.

## Cost model

- **Recognition** runs one continuous session **per speaker** who has at least one
  listener, and is released when nobody wants that speaker translated.
- **Synthesis** is one voice per (speaker × language), billed only for characters
  actually spoken.

## Urdu note

Azure **rejects `ur-PK`** for speech recognition and speech translation
("Invalid 'language' query parameter"); `ur-IN` recognises Pakistani Urdu
correctly. All three language tables use `ur-IN` for recognition and keep
`ur-PK-UzmaNeural` as the voice.

## Testing without microphones

```bash
# terminal 1
node src/index.js --room fanout-test
# terminal 2
node test/fanout.js --room fanout-test
```

`test/fanout.js` publishes Azure-synthesised speech as real microphone tracks, so
the whole pipeline runs headlessly. It measures from the moment each speaker's
last audio frame has played out (`AudioSource.waitForPlayout()`) to the moment a
listener receives its first non-silent translated frame. Earlier measurements
taken before playout overstated latency by about a second.

`test/fakeSpeaker.js` and `test/verifyListener.js` are simpler single-direction
checks.

## Known limitations

- **Synthetic speech, one machine.** All measurements used synthesised voices,
  with every participant on the same PC. Real microphones, real networks and
  longer sentences will vary.
- **The first sentence after a new language is requested** may be slower while
  its voice connection opens.
- **No automatic dispatch.** You start one process per room. For production,
  LiveKit's agent dispatch (`@livekit/agents`) starts them on demand.
- **Not load tested** beyond three participants and three languages.
