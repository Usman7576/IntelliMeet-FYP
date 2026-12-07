# IntelliMeet AWS Translation Agent

The server-side LiveKit agent listens to speakers who have listeners requesting
translation. It uses AWS Transcribe Streaming for speech recognition, AWS
Translate for text, and AWS Polly for translated audio. The agent publishes
transcripts and language-specific audio tracks to the LiveKit room.

Urdu remains available for text translation, but AWS Transcribe Streaming and
Polly do not support Urdu speech recognition or spoken output. Urdu is therefore
text-only.

## Run locally

Install dependencies and configure the environment:

```powershell
cd agent
npm install
node src/index.js --room <meeting-id>
```

The agent reads `agent/.env` and then `backend/.env`. See `.env.example`.
Configure LiveKit and `AWS_REGION`; AWS credentials are resolved through the
AWS SDK credential provider chain. Use an IAM role in AWS, or local AWS
credentials for development. Do not commit credentials or expose them to the
frontend.

The backend can start one agent process per active meeting when
`AGENT_AUTOSTART=true`. Set `AGENT_AUTOSTART=false` to manage the process
yourself.

## Language routing

Each browser periodically publishes its AI preference on the `ai-presence`
data topic:

```json
{ "on": true, "speak": "en", "hear": "fr" }
```

For each speaker, the agent recognizes the speaker's announced language and
produces only the languages requested by other participants with AI enabled.
Raw microphone tracks are not muted or unpublished. The listener's client
chooses between the original track and the translated track for that speaker.

The agent publishes final transcript packets on the `transcript` topic. Each
packet contains the speaker identity, original text, and available target
translations. It also publishes translated speech as
`translation:<speaker>:<language>` audio tracks when Polly supports that target.

Speaker audio passes through WebRTC voice-activity detection before reaching
Transcribe. The gate keeps 200 ms of pre-roll and a 300 ms silence tail to avoid
clipping words. Final results are suppressed only when every available spoken
word has confidence data and every score is below 0.35; results with missing
confidence data are kept.
The `webrtcvad` dependency includes a native addon, so installing agent
dependencies requires a compatible build environment.

## Integration harnesses

The unit tests use AWS and LiveKit fakes and do not make network calls:

```powershell
npm test
```

For a live fan-out test, start the agent and run the test harness in a second
terminal:

```powershell
node src/index.js --room fanout-test
node test/fanout.js --room fanout-test
```

The harness uses AWS Polly to publish sample English and French speech as
microphone tracks. It requires working AWS credentials with Polly,
Transcribe Streaming, and Translate permissions, plus a reachable LiveKit
project. `test/fakeSpeaker.js` provides a simpler single-speaker check.

## Operational notes

- One agent process serves one room. The backend limits concurrent processes
  with `AGENT_MAX_ROOMS`.
- Recognition runs only while at least one listener wants a speaker's
  translation. Polly output is generated only for requested, supported voices.
- AWS usage is billed separately for transcription, translation, and speech
  synthesis.
- Validate the selected AWS region and service permissions before deploying.
