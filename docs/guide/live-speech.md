# Live Talk and Nurel Connect

Talk currently sends completed speech turns and optional short previews. During
a spoken reply, the recording device has both audio streams. It aligns a local
copy of the reply with the microphone signal, estimates direct and reflected
sound, and passes the residual to speech detection. The phone also requests
browser echo cancellation. The same terminal audio path runs on the microphone
side of an SSH connection.

A tentative interruption pauses the player. Continued speech confirms the
interruption. Otherwise the same reply resumes. This does not cancel Main or
its tools. Explicit mic release, stopping Talk and leaving the session take
priority over interruption. While Main works, Talk handles one request at a
time and does not submit ambient conversation as another request.

## Proposed Connect extension

The following capabilities are a proposal for the inference team. The current
client does not require them. Advertise each independently through discovery.

- **Streaming transcription.** Accept mono 16 kHz PCM in ordered chunks with
  a project, session, turn ID and capture sample offset. Return revisioned
  partials with stable word spans, confidence, start and end sample offsets,
  and one idempotent final. Reject gaps explicitly. Drop stale revisions.
- **Turn prediction.** Return calibrated end-of-turn probability and a
  suggested wait based on audio and partial syntax. Include backchannel and
  interruption probabilities when qualified. Evaluate short commands,
  unfinished clauses, pauses, accents and acknowledgments during playback.
  Preserve a manual send option. A partial must never trigger a tool call.
- **Playback timing.** Return word boundaries in decoded PCM samples, keyed
  by reply ID. Use the actual player cursor for overlap checks. Ignore words
  beyond a skip or pause. A repeated phrase alone cannot identify a speaker.
- **Cancellation and privacy.** Support independent cancellation of TTS and
  transcription streams. Closing either leaves the model turn intact.
  Scope data to the project and honor project deletion. Do not retain raw
  microphone or reference audio for diagnostics by default.

Measure end-of-speech to final text, first audible response, false interruptions,
missed interruptions and accidental sends separately. Test with independent
voices, room reflections, clock drift, route changes and speech beginning in
the last word of a reply. Include a real speaker and microphone loop in device
qualification.
