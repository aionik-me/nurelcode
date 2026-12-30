# Talk to Main

In **Chat**, tap **Dictate**, speak, then tap **Finish**. Correct names and numbers in your draft before you press **Send**. **Cancel** discards the recording. You can type while transcription runs. Your edits stay in the draft.

On a secure connection, press and hold **Hold to talk** while speaking. Release to add the words to your draft. With **Auto-send** on, confirm the prompt and release to send the words directly to Main and hear a summary of the reply. Your draft stays intact. Drag away from the button to cancel before release. With a keyboard, activate the button once to start and again to finish.

Between presses the phone keeps the mic track open and disabled. **Hold to talk · muted** means no recording is running. The browser may still show a microphone indicator. Tap **End Talk** to release the device. Switching chats or hiding the page also releases it.

Enable **Speak summary** before sending a message to hear a short summary of Main’s answer. The full reply stays in chat. Type `/voice` in NurelCode on the paired host to choose the Connect voice. The phone uses Auto if the selected voice is unavailable for phone playback. The speaker starts off. It only follows your next sends on this page. **Stop** interrupts playback. Recording also stops playback. If your browser blocks audio, tap **Play reply**. Changing chats, leaving Chat or hiding the page turns spoken replies off.

On a secure connection, tap the **microphone beside Send**. Each pause appends a phrase to your draft. Review it and tap **Send**. The browser requests noise suppression and echo cancellation when available.

For hands-free conversation, turn on **Auto-send** before starting the microphone and confirm the prompt. This is a separate choice on the phone. Switching chats or hiding the page resets it. After you pause, the browser sends your spoken turn to Main without editing your draft. The microphone stays on through silence and during replies. **Talk to interrupt** lets you speak over a reply. Keep speaking for about half a second and continue after playback stops. If speech stops too soon, the reply resumes. Use **Skip reply** to interrupt playback and keep listening, or **Stop live** to turn off the microphone. Moving to another chat, hiding the page or a request that needs your attention pauses the conversation. Tap the mic to resume.

For example, a page of test output might accompany “The fix is ready. Deployment is still blocked. Should I request approval?” You hear the outcome, the blocker and the question. The report stays in chat. The speaker does not grant approval.

## What you need

- [Pair with the project host](README.md) and select a Main provider on Nurel Connect with voice support. Use a key with permission to run both speech services. No speech tools or special instructions in Main’s prompt are needed.
- Direct microphone access needs browser permission and a secure browser context. Use [private HTTPS](README.md#connect-through-a-private-https-gateway) on a phone or loopback on the host. An HTTP link over a private VPN can still lack microphone access. **Choose audio** allows a short recording when capture is unavailable. LAN HTTP is unencrypted.
- Dictate records up to 60 seconds. Hold to talk saves a draft at 118 seconds, leaving two seconds for browser encoding. The limit never triggers Auto-send. If transcription fails, choose **Retry to draft** before leaving the page. The bridge accepts up to 8 MiB per upload. The server returns a completed transcript after upload. Speech playback uses a short buffered MP3. Live conversation detects speech locally and uploads each completed turn. Keep live turns under 25 seconds. There are no partial transcripts.
- Audio goes through your paired host to its configured Connect gateway. The browser uses no third-party recognition service. Treat the transcript as regular project text once you send it. Use headphones around others. A text filter can miss confidential prose.

## Conversation contract for the harness and Connect

| Event | Expected behavior |
| --- | --- |
| Chat opened, restored or refreshed | Stay silent. No capability polling and no microphone request. |
| Explicit recording or file selected | Send audio only after the recording ends or the user picks a file. Return a draft. Silence, cancellation and errors leave the original draft intact. |
| Live conversation enabled | Detect speech boundaries on the device. Each bounded utterance transcribes through the paired host and uses the normal chat send with a reply claim. Compare the microphone signal with the decoded reply to reduce echo during playback. |
| Ordinary text send | Use the usual Main workflow. Do not start a voice job. |
| Send with Speak summary enabled | The bridge records the root chat and the user message receipt returned by the host. A newer send supersedes it. |
| Reasoning, tools, progress, retries, other agents or live text deltas | Keep them out of audio. An approval or tool prompt retains its usual interaction path. |
| Main finishes | Require the selected root session to be idle, a successful final stop, public text and the exact parent receipt. Recheck the host when claiming the reply. Consume the claim once, before synthesis. |
| Choosing the spoken words | Use up to three complete sentences and 240 characters. Prefer the outcome and preserve conditions, blockers and questions. Omit code, commands and links. If selection is ambiguous, point to chat or stay silent. The local selector uses text patterns, with English-oriented sentence selection. There is no extra model call. |
| Interrupted or unavailable | Stop recording and release tracks, cancel pending audio where possible, and discard late responses. Leave chat available. Never resubmit the prompt to recover audio. |

The paired bridge takes a same-origin raw audio POST at `voice/transcribe`. It returns only `{text}`. The normal `send` route accepts optional `speak: true`. A completed eligible message includes `answerTo`. An opt-in client claims `voice/reply` with `{id, receipt}`. A claim yields MP3, 204 for silence, or 409 for a stale or duplicate request. Text supplied to that route never becomes narration.

The host resolves the project’s Main from its own registry and checks its launcher-issued project identity. It sends its bearer key and `X-Nurel-Project` to that Connect origin on discovery and inference. Redirects are refused. The paired browser receives neither the key nor a choice of inference origin.

| Connect API | Agreement |
| --- | --- |
| `GET /v1/audio/transcriptions/capabilities` | Advertise a resident model, `max_bytes` and JSON in `response_formats`. |
| `POST /v1/audio/transcriptions` | Multipart `file` plus advertised `model`. Return JSON with a string `text`. Empty means silence. |
| `GET /v1/audio/speech/capabilities` | Advertise `models` with model IDs, aliases, residency, response formats and size limits. Advertise `interactive: true` for chat playback. A resident fixed standard-quality route is also eligible. |
| `POST /v1/audio/speech` | Send selected model, concise input, `response_format: "mp3"` and `stream: false`. Require MPEG audio. Keep the full text visible. |

The host requests capabilities only for an explicit voice action. A missing route, unsupported format, busy worker or failed request leaves the text workflow usable. Scene production uses its own [cast and take workflow](../guide/speech.md).
