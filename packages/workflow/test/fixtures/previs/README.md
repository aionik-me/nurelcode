# Motion-guided video trial

A synthetic 3D shot tests whether a sphere can move, hold at the center, and continue to the right while the camera slowly moves closer. Three amber lamps test whether a local color correction leaks into the background. Everything in the fixture is original. The C++ compiler is used only to build this test scene.

## Run the local control

From `packages/workflow` in a NurelCode checkout, use Node 22+, a C++17 compiler, and the FFmpeg and ffprobe binaries supplied with the FFmpeg plugin on your path. The following commands use a new directory. Export `LAB` first if you need that path in a second terminal.

```sh
set -eu
LAB="$(mktemp -d)"
SCRIPTS="$PWD/test/fixtures/previs"
c++ -O3 -std=c++17 "$SCRIPTS/shot.cpp" -o "$LAB/shot"
(
  cd "$LAB"
  ./shot draft 2>track.csv | ffmpeg -v error -f rawvideo -pix_fmt rgb24 -s 640x352 -r 24 -i - -c:v libx264 -crf 14 -pix_fmt yuv420p draft.mp4
  ./shot still 2>/dev/null | ffmpeg -v error -f rawvideo -pix_fmt rgb24 -s 640x352 -r 24 -i - -frames:v 1 -update 1 look.png
  ./shot render 2>/dev/null | ffmpeg -v error -f rawvideo -pix_fmt rgb24 -s 640x352 -r 24 -i - -c:v libx264 -crf 14 -pix_fmt yuv420p render.mp4
)
printf 'Working directory %s\n' "$LAB"
```

The CSV columns are frame index, projected sphere center x and y, projected radius, lamp center x, and half the rail spacing, in pixels. The video is 73 frames at 24 fps. Frame 72 begins at 3 seconds.

## Opt in to inference

Each command sends one synthetic image or video job to the primary Nurel Connect gateway. Video review can also call configured readers. Run one at a time when capacity permits. The harness uses a temporary registry. The media, gallery and local reports stay under `LAB`. Use a new directory for another run. The provider's available models and accepted sources can change.

```sh
REGISTRY="$PWD/../../.nurel/workflow.json"
node "$SCRIPTS/infer.mjs" --registry "$REGISTRY" --workspace "$LAB" --generate baseline
node "$SCRIPTS/infer.mjs" --registry "$REGISTRY" --workspace "$LAB" --generate guided
node "$SCRIPTS/infer.mjs" --registry "$REGISTRY" --workspace "$LAB" --generate still
node "$SCRIPTS/infer.mjs" --registry "$REGISTRY" --workspace "$LAB" --generate baseline --painted
node "$SCRIPTS/infer.mjs" --registry "$REGISTRY" --workspace "$LAB" --generate guided --painted
```

The baseline uses `workflow_video` and one starting picture. The guided route uses `workflow_video_edit` with the same picture, visual prompt and seed, plus `draft.mp4`. It requests a comparison sheet with `previs: true`. The optional second pair uses a generated still conditioned on the rendered image. The still itself can vary. Save it for repeated comparisons. To sample new video seeds give each member of a pair the same `--seed`.

## Measure and revise without a new generation

The tracker finds the densest band of orange pixels below the lamps and above the floor. It estimates horizontal position from the color centroid before consulting the projected coordinates. Report missing detections. Compare equal frame counts at 24 fps. The measures apply to this scene only.

```sh
(
  cd "$LAB"
  for name in draft render baseline-7349 guided-7349 baseline-7349-painted guided-7349-painted; do
    test -f "$name.mp4" || continue
    ffprobe -v error -select_streams v:0 -show_entries stream=nb_frames,r_frame_rate,width,height -of csv=p=0 "$name.mp4"
    ffmpeg -v error -i "$name.mp4" -pix_fmt rgb24 -f rawvideo - | node "$SCRIPTS/measure.mjs" --report "$name-track.json"
  done
  ffmpeg -v error -i guided-7349.mp4 -pix_fmt rgb24 -f rawvideo - | node "$SCRIPTS/measure.mjs" --mask --report mask-report.json |
    ffmpeg -v error -f rawvideo -pix_fmt gray -s 640x352 -r 24 -i - -c:v ffv1 mask.mkv
)
```

Use `--recolor` in place of `--mask` to emit a blue version in RGB24. For repeatable edits, keep the lossless grayscale mask beside its original take. This example is a `workflow_video_compose` request in that project.

```json
{
  "clips": [{ "file": "guided-7349.mp4", "patch": { "mask": "mask.mkv", "hue": -115 } }],
  "normalize": false,
  "output": "violet.mp4"
}
```

For a moving graphic, replace `hue` with `file` naming a full-frame replacement layer that already follows the surface. Use black in the mask where a foreground object should occlude the graphic. The compositor validates dimensions, frame rate and duration. It does not infer the track. Always check the joins, occlusion boundaries and the encoded result.

## Observed sample

The comparison used a single seed, 7349, for both routes at 640 × 352. The horizontal error is the mean absolute distance from the projected center over 73 frames. Drift is the range of x positions over frames 29–41. The planned rail spacing increases by 35 px. These are end-to-end route comparisons with different models.

| Reference | Route | Mean error | Hold drift | Rail increase | Time to video |
| --- | --- | ---: | ---: | ---: | ---: |
| Render | LTX 2.5 | 54.9 px | 69.8 px | 0 px | 64.9 s |
| Render | LTX Layout Restyle | 2.4 px | 0.6 px | 35 px | 154.3 s |
| Generated | LTX 2.5 | 32.5 px | 66.4 px | 0 px | 45.2 s |
| Generated | LTX Layout Restyle | 2.0 px | 0.5 px | 32.5 px | 187.0 s |

The generated reference took 15.8 s separately. These times include delivery and frame reading, excluding background review. The detailed deterministic control measured 2.7 px error and the rough one 0.9 px. Lighting changes move the measured centroid.

The original two guided jobs returned no usable gateway motion analysis. Follow-up local review with the new scale check recognized the push-in on both, but the vision reviewer disputed one real hold. Another read with timed instructions yielded no usable verdict on the guided take. Use the gallery evidence and quantitative checks together. This trial does not establish general reliability for long scenes, occlusion, precise lettering or complex subjects.
