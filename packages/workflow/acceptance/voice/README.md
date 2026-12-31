# Terminal voice trial

This experiment covers Talk and Meeting Advisor on the host running NurelCode. It does not change the phone client or persist a preference. Choose **Talk recognition** in `/voice` to save a Talk setting on the host. Meeting Advisor stays on Connect with automatic language detection. For a one-process test of both Talk and Advisor, set `NURELCODE_VOICE_TRIAL` to one of the explicit modes below. Test in a fresh terminal process with a Connect project, and use draft mode first.

| Process setting | Draft captions | Finished utterance |
| --- | --- | --- |
| Unset | Saved choice or Connect Auto | Saved choice or Connect Auto |
| `connect-en` | Connect, English | Connect, English |
| `hybrid-en` | Local | Connect, English |
| `tiny-en` | Local | Local |

The local recognizer reads English, 16 kHz mono PCM. It runs on the NurelCode host. An SSH helper still forwards audio to that host. Advisor uses completed utterances and sends **text** and applicable project context to Main. Talk can still send text and request speech playback. Connect setup and discovery remain required. Obtain everyone's consent for meeting use.

Only `tiny-en` uses the more sensitive capture settings, and only for direct capture. SSH capture and interruption detection use their existing thresholds. Previews decode bounded rolling windows. They never become final messages. The helper retains its models across requests, discards decoder state between windows, and exits on cancellation or after 30 idle seconds. A local error never triggers a network retry for that audio.

## Build for a local trial

From `packages/workflow`, use Rust with Edition 2024 support and a C11 compiler. The helper uses the [TinyASR C API](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84). The example assumes a separate checkout at that revision in `TINYASR`, on little-endian macOS or Linux. Use a fresh destination. The models and compiled helper stay outside Git.

```sh
set -eu
umask 077
test "$(git -C "$TINYASR" rev-parse HEAD)" = c2e03f26442ab2e4b9e14c3919a85eede2f86d84
trial="${XDG_DATA_HOME:-$HOME/.local/share}/nurelcode/voice-trial"
mkdir -p "$(dirname "$trial")"
mkdir "$trial"
rustc --edition=2024 --crate-type=staticlib --crate-name tinyasr \
  -C opt-level=3 -C panic=abort --cfg 'feature="std"' --cfg 'feature="c-api"' \
  "$TINYASR/src/lib.rs" -o "$trial/libtinyasr.a"
cc -std=c11 -O2 -I"$TINYASR/include" acceptance/voice/recognizer.c \
  "$trial/libtinyasr.a" -lm -lpthread -ldl -o "$trial/recognizer"
gzip -dc "$TINYASR/models/en-es-it-pt.tzf.gz" >"$trial/model"
gzip -dc "$TINYASR/models/silero_vad.onnx.gz" >"$trial/vad"
```

The optional `vocabulary.txt` alongside the binary contains up to 4 KiB of plain text hints. It applies to every project using this helper. Use only nonconfidential terms shared across those projects. The trial never scans a repository to build that file.

## Replay before enabling

```sh
node acceptance/voice/replay.js /path/to/known-speech.wav
```

The offline replay checks one draft per supplied spoken WAV, races a preview against release and prints transcripts and timings to stdout. It accelerates capture. Inspect the text against the reference, especially short negatives, corrections and quantities. It does not score semantic correctness or use the microphone.

From the trial checkout, start a new process with `NURELCODE_VOICE_TRIAL=tiny-en bin/nurelcode` from the repository root. For a different project, use the absolute path to this branch's launcher. Verify the trial notification on Talk startup. Restart without the variable to use the saved preference. Choose Connect · Auto to restore the original mode. Keep auto-send off while evaluating. Assess room echo, simultaneous speakers, false activations, dropped words, excessive segmentation and long-turn recovery on the target device before considering a default change.
