// The FFmpeg plugin (src/plugins/catalog.js): NurelCode's own FFmpeg (./install.js), for finished
// videos. It is ready when NURELCODE_FFMPEG names one or NurelCode's pinned build is installed (add
// installs it, remove removes it). With it, workflow_video_compose (./compose.js) is main's in
// src/media-plugin.js and each coder's in src/team-tool-hooks.js, and every video tool reads frames,
// places videos and measures their sound with it instead of Blender (src/plugins/video).
import path from "node:path"
import { pluginHome } from "../homes.js"

export const ffmpeg = {
  id: "ffmpeg",
  title: "FFmpeg",
  description: "Finished videos from the project's clips: joins, crossfades, exact text over video, sound mixed and levelled, web and Godot encodes; and every generated video's sound checked against its picture",
  provides: "video editing with FFmpeg",
  needs: { install: "the pinned FFmpeg 9.0.2 static build with ffprobe and the Inter font, checked against their SHA-256 (about 65 MB to download, 140 MB unpacked)" },
  lock: async ({ env = process.env } = {}) => path.join(pluginHome("ffmpeg", env), "install"),
  // Where FFmpeg runs from: NurelCode's own, or the folder of NURELCODE_FFMPEG.
  installs: ({ env = process.env } = {}) => [pluginHome("ffmpeg", env), ...env.NURELCODE_FFMPEG ? [path.dirname(env.NURELCODE_FFMPEG)] : []],
  async state({ env = process.env, platform = process.platform, arch = process.arch } = {}) {
    const { FFMPEG, ffmpegDetail, ffmpegTarget, findFFmpeg, readFFmpeg } = await import("./install.js")
    if (env.NURELCODE_FFMPEG) return findFFmpeg({ env }).then((found) => ({ state: "ready", detail: `Uses ${found.label}.${found.fonts ? "" : " Text is drawn with a system font: nurelcode plugin add ffmpeg installs NurelCode's."}` }),
      (error) => ({ state: "broken", detail: error.message }))
    const supported = Boolean(FFMPEG.builds[`${platform}-${arch}`])
    const record = supported ? await readFFmpeg({ env, platform, arch }) : undefined
    if (record) return { state: "ready", detail: ffmpegDetail(record), installed: true }
    return { state: "not-installed", detail: supported ? `NurelCode's ${FFMPEG.label} is not installed: nurelcode plugin add ffmpeg installs it into ${ffmpegTarget({ env, platform, arch }).folder} (about 65 MB, no root).`
      : `NurelCode has no FFmpeg build for ${platform}-${arch} (it installs macOS arm64, Linux x64 and Linux arm64); set NURELCODE_FFMPEG to an ffmpeg executable.` }
  },
  async add({ env = process.env, progress, signal } = {}) {
    return (await import("./install.js")).installFFmpeg({ env, progress, signal })
  },
  async remove({ env = process.env } = {}) {
    return (await import("./install.js")).removeFFmpeg({ env })
  },
  async health({ env = process.env } = {}) {
    return (await import("./install.js")).ffmpegHealth({ env })
  },
  tools: { main: ["workflow_video_compose", "workflow_video_check"], coder: ["workflow_video_compose", "workflow_video_check"] },
  guidance: {
    main: "For existing footage and Blender, Godot or other renders, run workflow_video_check with the intended behavior before delivery. Use measured failures to repair only the affected source and recheck changed bytes. Use clips[].patch with a reusable mask to change hue or overlay a positioned effect. Keep the source and recipe. Finish with workflow_video_compose from project videos: takes joined (cut or crossfade) past one take's length, exact words drawn over it (titles, prices, signs), fades, music or a voice-over mixed under it, encoded for web or godot. Words a viewer must read go on here, never into a video model's prompt. FFmpeg is NurelCode's: never install it or run your own.",
    with: { video: "A video longer than one take is shots joined here with deliberate cuts; the review checks whether motion carries across each cut, and a cut that jolts needs another angle or take." },
    team: "Coders have workflow_video_check and workflow_video_compose too: give them the clips, the words and timing, and the output path.",
  },
  artifacts: [{ kind: "video", label: "frames of each composed video and a picture of its sound, measured against its picture, under the task that made it" }],
}
