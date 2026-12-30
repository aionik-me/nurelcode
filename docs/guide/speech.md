# Voice a scene with Connect

For paired Chat dictation and concise replies, see [Talk to Main](../mobile/voice.md).
For hands-free conversation and the proposed Connect streaming interface, see [Live Talk](live-speech.md).

Nurel Studio can turn a cast and script into WAV files, subtitles and mouth movement cues. This example requires a Studio installation and a Connect gateway with speech enabled. For terminal dictation and reading a reply aloud, open [Voice](../../packages/workflow/README.md#voice-in-a-terminal-session) with `/voice`. Studio handles scripted scene audio separately.

Run these commands from the repository root with a trusted Studio installation and a private output directory. Use the gateway account that owns the project. Keep credentials out of scripts, chat and source control.

```sh
nurel-studio voices
nurel-studio speech docs/guide/speech-scene.json -o game/audio
```

Start with the [one-line scene](speech-scene.json). Check that the gateway advertises the chosen voice. Keep a stable voice ID and seed per actor, and a unique line ID for each take. Put performance direction in `instructions` so it stays separate from spoken text. Use `draft` for auditions and `standard` for final audio. Split long lines at natural pauses.

Studio writes `dialogue.json` and one WAV per take. It checks the request fingerprint, engine and voice revisions, and file digest before reusing a take. An edit generates a new filename. Old takes remain on disk. Keep the manifest and WAVs together inside the project. A normal project clear preserves files outside `.nurel`. See [project deletion](project-clear.md) for full removal.

Drive captions and mouth movement from the actual audio playback clock. The two values at each 30 Hz sample approximate jaw opening and fricative activity. Check pronunciation, speaker identity, expression, sync after pausing or seeking, and transitions in the running scene. In a local check, the example produced a 4.031 second take with 121 samples. The second run reused it. Duration can change with the selected engine and voice revisions.

## Connect integration for scripted scenes

1. Discover `GET /v1/audio/speech/capabilities` on the authenticated Connect origin. Read voice IDs, revisions, formats, controls, limits and current availability. Avoid model-specific prompt instructions. Offer the tool for narration, voiced dialogue or explicit audio requests. Keep unrelated sessions free of speech discovery calls.
2. Send `POST /v1/audio/speech` with the advertised model, input, voice, seed, instructions, quality and response format. The tested VoxCPM2 deployment accepts `@speech` or `voxcpm2`, registered synthetic voices, up to 420 input characters and 120 direction characters, and returns mono 48 kHz 16-bit PCM WAV. Check MIME type, WAV structure and duration before saving. Reject HTML error pages. Respect retry hints on 429 or 503 with a bounded wait. Surface failed takes individually.
3. Carry the launcher-issued project UUID in `X-Nurel-Project` on every request, including retries and delegated work. Use a scope-aware Studio build with `NUREL_PROJECT_SCOPE` and an explicit `NUREL_API_KEY` for this path. Never hand a bearer key to a model. Earlier Studio versions and standalone calls without project identity can leave untagged records. Verify the deployment before relying on remote deletion.
4. Preserve approved cast, environment, camera direction and reference hashes across targeted edits. Share immutable inputs with delegated checkouts and verify their digests before rendering. Review the final integrated scene against the approved baseline with audio enabled. For 3D assets, check imported materials, skeletal bindings, root motion and playback in the target engine.
5. Keep capacity checks fresh. Coalesce simultaneous discovery only within the same authenticated scope and capability. Report queue time, time to first token and generation time separately so a slow review can be diagnosed without logging script text.

## Connect integration for terminal voice

The [**Dictate a draft** page in `/voice`](../../packages/workflow/README.md#voice-in-a-terminal-session) discovers dictation and playback independently. Use the same authenticated gateway and project header as scripted speech. A missing capability leaves the other direction available. Opening an ordinary chat makes no voice requests.

**Playback** uses the speech routes above. Advertise the model, a positive `max_chars`, `response_formats` including `wav`, and an array of `voices` with stable `id` values. Return 16-bit PCM WAV. The panel sends one section at a time and allows cancellation between sections.

**Dictation** starts with `GET /v1/audio/transcriptions/capabilities`. A compatible response might look like this.

```json
{
  "available": true,
  "model": "deployment-assigned-id",
  "input_formats": ["audio/webm", "audio/mp4"],
  "max_bytes": 8388608,
  "response_formats": ["json"]
}
```

- Advertise formats the worker can actually decode. WebM with Opus and MP4 with AAC cover different browser recorders. The panel checks the browser for a compatible format.
- Accept `POST /v1/audio/transcriptions` as multipart form data with fields `model` and `file`. Return JSON such as `{"text":"Make the water calmer."}`. Limit a take to the advertised size. The panel also caps it at 8 MiB and 60 seconds.
- Preserve `X-Nurel-Project` through the worker and any stored history. Apply the project's deletion policy to recordings, transcripts and generated speech. Keep credentials and audio out of operational logs. Return a short `Retry-After` for temporary capacity limits and set `X-Nurel-Dispatched` to indicate whether work started. Only an explicit `false` allows the panel to retry an upload or speech request.
- For acceptance, test one confirmed take from each supported browser, cancellation before upload, cancellation during inference, and rejection of unsupported media. Check that retrying draft insertion produces a single editable draft. Verify deletion against the same project identity.

Browser recognition may use the browser vendor's service. The Connect deletion policy cannot cover recordings sent to other providers.
