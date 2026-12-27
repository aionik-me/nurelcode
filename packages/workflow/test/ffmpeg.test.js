import { test } from "node:test"
import { settledAll } from "../src/continuity.js"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import zlib from "node:zlib"
import { FFMPEG, ffmpegTarget, findFFmpeg, installFFmpeg, readFFmpeg } from "../src/plugins/ffmpeg/install.js"
import { ffmpeg, ffmpegFrames, metadataSeries, probe, soundReport, soundTable } from "../src/plugins/ffmpeg/run.js"
import { planCompose, runCompose } from "../src/plugins/ffmpeg/compose.js"
import { cameraMotion, continuity, judgeCut, motionTimeline, motionWords } from "../src/plugins/ffmpeg/motion.js"
import { listShots } from "../src/screenshots.js"
import { fitImage } from "../src/image-fit.js"
import { projectVideos, videoUses } from "../src/video-use.js"
import { runVideo } from "../src/plugins/video/run.js"
import { runVideoEdit } from "../src/plugins/video-edit/run.js"
import { pluginState } from "../src/plugins/catalog.js"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { MP4, PNG, connectGateway } from "./fixtures/connect-media.js"

const run = promisify(execFile)
const real = await findFFmpeg().catch(() => undefined)

async function folder(t, prefix = "nurel-ffmpeg-test-") {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  // A take's continuity check runs in the background (src/continuity.js): it ends before the folder goes.
  t.after(() => settledAll().then(() => rm(made, { recursive: true, force: true })))
  return made
}

// A zip of the given { name: bytes } entries, deflated, as the build server and GitHub serve them.
function zip(entries) {
  const locals = []
  const centrals = []
  const state = { offset: 0 }
  for (const [name, bytes] of Object.entries(entries)) {
    const data = zlib.deflateRawSync(bytes)
    const crc = zlib.crc32(bytes)
    const fileName = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(fileName.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(fileName.length, 28)
    central.writeUInt32LE((0o100755 << 16) >>> 0, 38); central.writeUInt32LE(state.offset, 42)
    locals.push(local, fileName, data)
    centrals.push(central, fileName)
    state.offset += 30 + fileName.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(state.offset, 16)
  return Buffer.concat([...locals, directory, end])
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")

test("nurelcode plugin add ffmpeg installs the pinned FFmpeg, ffprobe and font once, checked, and refuses a download that does not match its pin", async (t) => {
  const home = await folder(t)
  const env = { XDG_DATA_HOME: home, HOME: home }
  // Stand-ins that answer as FFmpeg does: its version, an encode that writes its output, ffprobe's JSON.
  const ffmpegScript = Buffer.from(`#!/bin/sh\nfor last; do :; done\nif [ "$3" = "-version" ] || [ "$2" = "-version" ]; then echo "ffmpeg version ${FFMPEG.version}-test"; exit 0; fi\n: > "$last"\n`)
  const ffprobeScript = Buffer.from('#!/bin/sh\necho \'{"streams":[{"codec_name":"h264"},{"codec_name":"aac"}]}\'\n')
  const archives = { ffmpeg: zip({ ffmpeg: ffmpegScript }), ffprobe: zip({ ffprobe: ffprobeScript }),
    font: zip({ "extras/ttf/Inter-Regular.ttf": Buffer.from("regular"), "extras/ttf/Inter-Bold.ttf": Buffer.from("bold"), "LICENSE.txt": Buffer.from("OFL") }) }
  const pin = { ...FFMPEG, builds: { "linux-x64": { folder: "linux/amd64/test", ffmpeg: { bytes: archives.ffmpeg.length, sha256: sha(archives.ffmpeg) }, ffprobe: { bytes: archives.ffprobe.length, sha256: sha(archives.ffprobe) } } },
    font: { ...FFMPEG.font, bytes: archives.font.length, sha256: sha(archives.font) } }
  const asked = []
  const fetcher = async (url) => {
    asked.push(url)
    const name = url.endsWith("ffmpeg.zip") ? "ffmpeg" : url.endsWith("ffprobe.zip") ? "ffprobe" : "font"
    return new Response(archives[name])
  }
  const lines = []
  const installed = await installFFmpeg({ env, pin, platform: "linux", arch: "x64", fetcher, progress: (line) => lines.push(line) })
  assert.equal(installed.already, false)
  assert.deepEqual(asked, ["https://ffmpeg.martin-riedl.de/download/linux/amd64/test/ffmpeg.zip", "https://ffmpeg.martin-riedl.de/download/linux/amd64/test/ffprobe.zip", FFMPEG.font.url])
  const target = ffmpegTarget({ env, pin, platform: "linux", arch: "x64" })
  assert.equal(await readFile(target.fonts.bold, "utf8"), "bold")
  assert.equal((await readFFmpeg({ env, pin, platform: "linux", arch: "x64" })).checked.version, `${FFMPEG.version}-test`)
  assert.equal((await findFFmpeg({ env, pin, platform: "linux", arch: "x64" })).ffprobe, target.ffprobe)
  assert.ok(lines.some((line) => /Checking that FFmpeg encodes video and draws text/.test(line)))
  assert.equal((await installFFmpeg({ env, pin, platform: "linux", arch: "x64", fetcher })).already, true, "a second install does nothing")
  // A changed download is refused, and nothing is recorded.
  const other = await folder(t)
  await assert.rejects(installFFmpeg({ env: { XDG_DATA_HOME: other, HOME: other }, pin: { ...pin, builds: { "linux-x64": { ...pin.builds["linux-x64"], ffmpeg: { ...pin.builds["linux-x64"].ffmpeg, sha256: "0".repeat(64) } } } },
    platform: "linux", arch: "x64", fetcher }), /does not match its pinned checksum.*nothing was installed/)
  assert.equal(await readFFmpeg({ env: { XDG_DATA_HOME: other, HOME: other }, pin, platform: "linux", arch: "x64" }), undefined)
  // NURELCODE_FFMPEG names another one, which needs its ffprobe.
  await assert.rejects(findFFmpeg({ env: { ...env, NURELCODE_FFMPEG: path.join(home, "missing") } }), /NURELCODE_FFMPEG names .* not an executable/)
  await assert.rejects(findFFmpeg({ env: { ...env, NURELCODE_FFMPEG: target.ffmpeg, NURELCODE_FFPROBE: path.join(home, "none") } }), /no ffprobe beside it/)
  assert.equal((await pluginState("ffmpeg", { env: { ...env, NURELCODE_FFMPEG: target.ffmpeg } })).state, "ready")
  assert.match((await pluginState("ffmpeg", { env, platform: "linux", arch: "riscv64" })).detail, /no FFmpeg build for linux-riscv64/)
})

// The instruction was written with the plugin and never reached an agent.
test("a compose without NurelCode's FFmpeg tells the agent not to install FFmpeg, codecs or fonts itself", async () => {
  await assert.rejects(runCompose({ workspace: "/nonexistent", directory: "/nonexistent", ffmpeg: async () => undefined, args: { clips: [{ file: "a.mp4" }] } }),
    /nurelcode plugin add ffmpeg\. Do not install FFmpeg, codecs or fonts yourself \(no apt, brew, pip, npm ffmpeg packages or downloaded binaries\)/)
})

test("the sound table says per stretch how loud, how deep and how tonal the sound is beside how the picture moves, and where it is silent", () => {
  const text = "frame:0    pts:0       pts_time:0\nlavfi.r128.M=-20.5\nframe:1    pts:4800    pts_time:0.1\nlavfi.r128.M=-21\nlavfi.other=3\n"
  assert.deepEqual(metadataSeries(text, "lavfi.r128.M"), [{ time: 0, value: -20.5 }, { time: 0.1, value: -21 }])
  const table = soundTable({ loudness: -18, silent: [{ from: 1, to: 1.5 }], rows: [
    { from: 0, to: 0.5, loudness: -18, bands: { low: 0.8, mid: 0.15, high: 0.05 }, flatness: 0.05, motion: 6 },
    { from: 0.5, to: 1, loudness: -30, bands: { low: 0.1, mid: 0.2, high: 0.7 }, flatness: 0.6, motion: 0.5 },
    { from: 1, to: 1.5, loudness: -120, motion: 12 }] })
  assert.match(table, /about -18 LUFS overall; silent at 1\.0-1\.5 s\./)
  assert.match(table, /0\.0-0\.5 s \| -18 LUFS \(loud\) \| 80% deep 15% mid 5% high, tonal \| picture moving\n/)
  assert.match(table, /0\.5-1\.0 s \| -30 LUFS \(moderate\) \| 70% high 20% mid 10% deep, noisy \| picture still/)
  assert.match(table, /1\.0-1\.5 s \| silent \| picture moving fast or cutting$/)
})

test("the gallery tells the video the project holds from takes, by content, however it got there", async (t) => {
  const workspace = await folder(t)
  let reads = 0
  const draft = await videoUses(workspace, [{ id: "preview", kind: "video" }], async () => { reads++ })
  assert.deepEqual(draft.get("preview"), { state: "take" })
  assert.equal(reads, 0, "a project with no video files does not open the gallery clips")
  await mkdir(path.join(workspace, "assets"))
  await mkdir(path.join(workspace, "node_modules", "x"), { recursive: true })
  await writeFile(path.join(workspace, "assets", "final.mp4"), "the kept take")
  await writeFile(path.join(workspace, "assets", "intro.mp4"), "another video now")
  await writeFile(path.join(workspace, "node_modules", "x", "skip.mp4"), "the kept take")
  const found = await projectVideos(workspace)
  assert.deepEqual([...found.values()], [["assets/final.mp4"], ["assets/intro.mp4"]], "dependencies are not searched")
  const hashOf = (text) => sha(Buffer.from(text))
  const shots = [{ id: "kept", kind: "video", file: "assets/candidate.mp4", sha256: hashOf("the kept take") }, { id: "clip", kind: "video", file: "assets/x.mp4" },
    { id: "replaced", kind: "video", file: "assets/intro.mp4", sha256: hashOf("the first intro") }, { id: "take", kind: "video", file: ".nurel/artifacts/t.mp4", sha256: hashOf("a draft") },
    { id: "shot", kind: "app" }]
  const uses = await videoUses(workspace, shots, async (shot) => shot.id === "clip" ? hashOf("the kept take") : undefined)
  assert.deepEqual(Object.fromEntries(uses), { kept: { state: "in-project", files: ["assets/final.mp4"] }, clip: { state: "in-project", files: ["assets/final.mp4"] },
    replaced: { state: "replaced", file: "assets/intro.mp4" }, take: { state: "take" } })
})

// A real clip made by FFmpeg itself: a moving test picture, and a deep tone for its first two seconds
// then silence.
async function testClip(found, file, { seconds = 3, tone = 2, size = "320x180" } = {}) {
  await run(found.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=24:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=110:duration=${tone},apad=whole_dur=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-y", file])
}

test("a real FFmpeg measures a clip's sound against its picture: a deep tone, then silence", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const directory = await folder(t)
  const clip = path.join(directory, "tone.mp4")
  await testClip(real, clip)
  const read = await probe(real, clip)
  assert.deepEqual([read.video.codec, read.video.width, read.audio.codec], ["h264", 320, "aac"])
  const report = await soundReport({ file: clip, ffmpeg: async () => real })
  assert.equal(report.sound, true)
  assert.equal(report.picture.subarray(1, 4).toString(), "PNG", "the spectrogram is a PNG")
  const first = report.rows[1]
  assert.ok(first.bands.low > 0.9 && first.flatness < 0.1, `a 110 Hz tone reads deep and tonal: ${JSON.stringify(first)}`)
  assert.ok(report.silent.some((span) => span.from >= 1.9 && span.to >= 2.9), `the last second is silent: ${JSON.stringify(report.silent)}`)
  assert.match(report.table, /0\.5-1\.0 s \| -\d+ LUFS .* 100% deep .*tonal \| picture moving/)
  const last = await ffmpegFrames({ file: clip, last: true, ffmpeg: async () => real })
  assert.deepEqual([last.frames.length, last.width, last.times[0]], [1, 320, 3])
})

test("frames of a video that states no length are spread over it, not all taken at 0 s; the check draws text from a data folder with an apostrophe", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const directory = await folder(t)
  const clip = path.join(directory, "stream.webm")
  // Written to a pipe, as a stream is: the muxer cannot go back to write the length.
  const { spawn } = await import("node:child_process")
  const { createWriteStream } = await import("node:fs")
  const encoder = spawn(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=3", "-c:v", "libvpx", "-f", "webm", "-"], { stdio: ["ignore", "pipe", "inherit"] })
  await pipeline(encoder.stdout, createWriteStream(clip))
  assert.equal((await probe(real, clip)).seconds, undefined, "ffprobe states no length")
  const read = await ffmpegFrames({ file: clip, count: 4, ffmpeg: async () => real })
  assert.ok(read.seconds > 2.8 && read.seconds <= 3, `measured ${read.seconds} s`)
  assert.deepEqual(read.times, [0.5, 1.5, 2.5, 3.5].map((share) => Math.round(share * read.seconds / 4 * 100) / 100), "each in the middle of its quarter")
  // NurelCode's own FFmpeg in a data folder whose path has an apostrophe, with its font.
  const font = path.join(path.dirname(path.dirname(real.ffmpeg)), "fonts", "Inter-Regular.ttf")
  if (!(await access(font).then(() => true, () => false))) return t.diagnostic("no font beside this FFmpeg to draw with")
  const data = path.join(directory, "it's data")
  const target = ffmpegTarget({ env: { XDG_DATA_HOME: data, HOME: directory } })
  await mkdir(path.dirname(target.fonts.regular), { recursive: true })
  await mkdir(path.dirname(target.ffmpeg), { recursive: true })
  await symlink(real.ffmpeg, target.ffmpeg)
  await symlink(real.ffprobe, target.ffprobe)
  await writeFile(target.fonts.regular, await readFile(font))
  await writeFile(path.join(target.folder, "install.json"), JSON.stringify({ version: target.version, platform: target.platform }))
  const { ffmpegHealth } = await import("../src/plugins/ffmpeg/install.js")
  const health = await ffmpegHealth({ env: { XDG_DATA_HOME: data, HOME: directory } })
  assert.ok(health.ok, health.detail)
})

test("a sheet's times are the moments its cells show, so the gallery and continuity seek to what was seen", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const directory = await folder(t)
  const clip = path.join(directory, "ramp.mp4")
  // A grey that brightens by 50 a second: a cell's brightness tells the moment it shows.
  await run(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=24:d=4,format=rgb24,geq=r='T*50':g='T*50':b='T*50'",
    "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", "-y", clip])
  const { ffmpegSheet } = await import("../src/plugins/ffmpeg/motion.js")
  const { runTool } = await import("../src/plugins/libraries.js")
  // The stamps' text, as the sheet's FFmpeg is asked to draw it; drawn here without them, as a font is not needed to read the cells.
  const stamps = []
  const recording = (command, args, options) => {
    const filter = args.indexOf("-vf") + 1
    if (!filter) return runTool(command, args, options)
    stamps.push(/%\{pts\\:flt\\:([\d.]+)\}/.exec(args[filter])[1])
    return runTool(command, args.with(filter, args[filter].replace(/,drawtext=[^,]*(?:\\,[^,]*)*/, "")), options)
  }
  const sheet = await ffmpegSheet({ file: clip, count: 4, columns: 4, ffmpeg: async () => ({ ...real, fonts: { bold: clip } }), run: recording })
  const { decodePNG } = await import("../src/png.js")
  const image = decodePNG(sheet.picture)
  // The middle of each of the four cells across (each a quarter of the sheet, less its padding).
  const shown = [0, 1, 2, 3].map((cell) => image.data[(Math.floor(image.height / 2) * image.width + Math.floor((cell + 0.5) * image.width / 4)) * 4] / 50)
  sheet.times.forEach((time, index) => assert.ok(Math.abs(time - shown[index]) < 0.15, `cell ${index + 1} shows ${shown[index].toFixed(2)} s, its time says ${time} s`))
  // Cell k's frame has the time k·span/count there, which its stamp offsets: each stamp prints its cell's time.
  assert.deepEqual(sheet.times, [0, 1, 2, 3].map((index) => Number(stamps[0]) + index))
  const excerpt = await ffmpegSheet({ file: clip, count: 4, columns: 4, from: 1, to: 3, relative: true, ffmpeg: async () => ({ ...real, fonts: { bold: clip } }), run: recording })
  assert.equal(excerpt.seconds, 2)
  assert.equal(Number(stamps[1]), 0.25)
  assert.deepEqual(excerpt.times, [0.25, 0.75, 1.25, 1.75])
  const part = decodePNG(excerpt.picture)
  excerpt.times.forEach((time, index) => {
    const pixel = part.data[(Math.floor(part.height / 2) * part.width + Math.floor((index + 0.5) * part.width / 4)) * 4]
    assert.ok(Math.abs(pixel / 50 - time - 1) < 0.15, "the pictures advance by the source offset, their labels start at the edit")
  })
})

test("a reusable mask isolates a hue change and replacement layer, copying AAC for a picture-only revision", { skip: !real, timeout: 120000 }, async (t) => {
  const workspace = await folder(t)
  const make = (file, source, sound = false) => run(real.ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", source,
    ...(sound ? ["-f", "lavfi", "-i", "sine=frequency=540:sample_rate=48000:duration=3.041667", "-c:a", "aac"] : []),
    "-c:v", file.endsWith(".mkv") ? "ffv1" : "libx264", "-pix_fmt", "yuv420p", path.join(workspace, file)])
  // The 73-frame MP4 has a finer time base than its millisecond mask.
  await make("red.mp4", "color=red:s=128x64:r=24:d=3.041666", true)
  await make("blue.mp4", "color=blue:s=128x64:r=24:d=3.041666")
  await make("matte.mkv", "color=black:s=128x64:r=24:d=3.041666,drawbox=x=0:y=0:w=64:h=64:color=white:t=fill")
  await make("short.mp4", "color=white:s=128x64:r=24:d=0.5")
  const audio = async (file) => (await run(real.ffmpeg, ["-v", "error", "-i", path.join(workspace, file), "-map", "0:a", "-c:a", "copy", "-f", "hash", "-hash", "sha256", "-"])).stdout
  const original = await audio("red.mp4")
  assert.match(original, /^SHA256=/)
  const args = (patch, output = "out.mp4") => ({ clips: [{ file: "red.mp4", patch: { mask: "matte.mkv", ...patch } }], normalize: false, output })
  for (const patch of [{}, { file: "blue.mp4", hue: 15 }, { hue: Infinity }, { hue: "0,negate" }, { hue: 120, mask: "short.mp4" }, { hue: 120, mask: "../missing.mp4" }])
    await assert.rejects(planCompose(workspace, args(patch), real), /exactly one|degrees|must match|no mask|outside/)
  await assert.rejects(runCompose({ workspace, directory: workspace, args: args({ hue: 90 }, "red.mp4") }), /new output path/)
  for (const [file, patch] of [["hue.mp4", { hue: 180 }], ["replace.mp4", { file: "blue.mp4" }]]) {
    const made = await runCompose({ workspace, directory: workspace, native: true, args: args(patch, file) })
    assert.equal(made.audioCopied, true)
    assert.equal(await audio(file), original)
    assert.deepEqual(made.clips[0].patch, { mask: "matte.mkv", ...patch })
    const { stdout } = await run(real.ffmpeg, ["-loglevel", "error", "-i", path.join(workspace, file), "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 })
    assert.equal(stdout.length, 128 * 64 * 73 * 3)
    for (let i = 0; i < 73; i++) {
      const left = (i * 128 * 64 + 32 * 128 + 32) * 3
      const right = left + 64 * 3
      assert.ok(stdout[left] < 80 && stdout[left + 2] > 100, "the left half changes")
      assert.ok(stdout[right] > 220 && stdout[right + 2] < 25, "the right half stays red")
    }
  }
  const trimmed = args({ hue: 40 })
  trimmed.clips[0].start = 0.25
  const plan = await planCompose(workspace, trimmed, real)
  assert.equal(plan.copyAudio, false)
  assert.equal(plan.inputs.filter((item) => item === "0.25").length, 2)
})

test("clip speed retimes trimmed picture, sound, titles and crossfades together", { skip: !real, timeout: 120000 }, async (t) => {
  const project = await folder(t)
  const file = "source.mp4"
  await testClip(real, path.join(project, file))
  const clips = [{ file, start: 0.5, end: 1.5, rate: 0.5 }, { file, end: 2, rate: 2 }]
  for (const rate of [0, -1, 2.1, NaN, "1"]) await assert.rejects(planCompose(project, { clips: [{ file, rate }] }, real), /rate/)
  await assert.rejects(planCompose(project, { clips, transition: "crossfade", transition_seconds: 1 }, real), /longer/)
  await assert.rejects(planCompose(project, { clips: [...clips, clips[0]], transition: "crossfade", transition_seconds: 0.6 }, real), /middle clip/)
  const made = await runCompose({ workspace: project, directory: project, ffmpeg: async () => real,
    args: { clips, text: [{ text: "End", start: 2 }], transition: "crossfade", output: "timed.mp4" } })
  assert.deepEqual(made.clips.map((clip) => clip.rate), [0.5, 2])
  const result = await probe(real, path.join(project, "timed.mp4"))
  assert.ok(Math.abs(result.video.seconds - 2.5) < 0.05, JSON.stringify(result))
  assert.ok(result.audio && Math.abs(result.seconds - 2.5) < 0.06)
  assert.match((await listShots(project))[0].question, /cut 1 at 1.75 s/)
})

test("a real FFmpeg composes takes into one video: parts joined with a crossfade, exact text, fades, a sound mixed in and levelled, for web and Godot", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 600000 }, async (t) => {
  const project = await folder(t)
  await mkdir(path.join(project, "clips"))
  await testClip(real, path.join(project, "clips", "one.mp4"), { seconds: 3 })
  await testClip(real, path.join(project, "clips", "two.mp4"), { seconds: 2, size: "640x360" })
  await run(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=880:duration=10", "-c:a", "aac", "-y", path.join(project, "clips", "music.m4a")])
  const plan = await planCompose(project, { clips: [{ file: "clips/one.mp4", start: 0.5 }, { file: "clips/two.mp4" }], transition: "crossfade", transition_seconds: 0.5 }, real)
  assert.equal(plan.seconds, 4)
  assert.equal(plan.size, "320x180", "the first clip's size")
  assert.match(plan.graph, /xfade=transition=fade:duration=0\.5:offset=2\[vj\]/)
  await assert.rejects(planCompose(project, { clips: [{ file: "../outside.mp4" }] }, real), /no video|outside the project/)
  await assert.rejects(planCompose(project, { clips: [{ file: "clips/one.mp4", start: 5 }] }, real), /give a start before its end/)
  await assert.rejects(planCompose(project, { clips: [{ file: "clips/one.mp4" }], audio: { mode: "mix" } }, real), /needs audio\.file/)
  const titles = []
  const made = await runCompose({ workspace: project, directory: project, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined,
    context: { agent: "nurel", sessionID: "ses_c", metadata: (value) => titles.push(value.title) },
    args: { clips: [{ file: "clips/one.mp4", start: 0.5 }, { file: "clips/two.mp4" }], transition: "crossfade", transition_seconds: 0.5,
      text: [{ text: "FOR SALE · $48,500", position: "lower-third", start: 0.5, end: 3.5 }], fade_in: 0.3, fade_out: 0.3, audio: { mode: "mix", file: "clips/music.m4a", volume: 0.3 }, output: "site/ad.mp4" } })
  assert.deepEqual([made.file, made.target, made.size, made.sound, made.text], ["site/ad.mp4", "web", "320x180", true, ["FOR SALE · $48,500"]])
  assert.ok(Math.abs(made.seconds - 4) < 0.15, `about 4 s: ${made.seconds}`)
  const result = await probe(real, path.join(project, "site", "ad.mp4"))
  assert.deepEqual([result.video.codec, result.audio.codec], ["h264", "aac"])
  assert.match(made.sound_measured, /LUFS overall/)
  assert.ok(titles.some((title) => /composing 2 clips \(4\.0 s\)/.test(title)), titles.join(" | "))
  const [shot] = await listShots(project)
  assert.deepEqual([shot.kind, shot.file, shot.frames.length, shot.clip], ["video", "site/ad.mp4", 7, `${shot.id}.mp4`],
    "the time-stamped sheet, four frames, the cut's frames and the sound's picture, and a clip for the gallery")
  assert.match(shot.question, /^Picture 1 is a sheet of 16 frames .* each stamped with its time in seconds\. Pictures 2-5 are full frames .* Picture 6 has a row per cut/s)
  for (const part of [/How the picture moves, as NurelCode measured it/, /deliberate reversing, strafing and turns/, /Motion across its cuts, as NurelCode measured it/, /cut 1 at 2\.25 s \(clips\/one\.mp4 into clips\/two\.mp4\)/,
    /The sound asked for/, /Is every text fully inside the picture, spelled exactly as given/]) assert.match(shot.question, part)
  assert.equal(made.cuts.length, 1)
  assert.match(shot.motionTable, /^0\.0-0\.5 s: camera/)
  assert.equal(shot.sha256, sha(await readFile(path.join(project, "site", "ad.mp4"))))
  const godot = await runCompose({ workspace: project, directory: project, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined,
    args: { clips: [{ file: "clips/two.mp4" }], audio: { mode: "mute" }, target: "godot", output: "game/intro.ogv" } })
  assert.deepEqual([godot.file, godot.sound], ["game/intro.ogv", false])
  assert.equal((await probe(real, path.join(project, "game", "intro.ogv"))).video.codec, "theora")
  assert.match(godot.preview, /^\.nurel\/artifacts\/intro\.preview\.mp4$/, "an H.264 copy for the gallery")
})

test("compose meets a Godot take's continuity checks when it is given the model's MP4 the take kept, not only its .ogv", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const project = await folder(t)
  await mkdir(path.join(project, ".nurel", "artifacts"), { recursive: true })
  const kept = path.join(project, ".nurel", "artifacts", "video-1-abcdef12.model.mp4")
  await testClip(real, kept, { seconds: 1 })
  // A Godot take as workflow_video records it, that nothing could review.
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const saved = await saveFrames(project, [Buffer.from("png")])
  const id = (await recordShot(project, path.basename(saved.files[0], ".png"), { source: "video", agent: "nurel", kind: "video", file: "game/intro.ogv", sha256: sha(Buffer.from("ogv")),
    mp4: ".nurel/artifacts/video-1-abcdef12.model.mp4", mp4Sha256: sha(await readFile(kept)), plan: { plan: "gp", number: 1, camera: "static" } })).id
  await mkdir(path.join(project, ".nurel", "continuity"), { recursive: true })
  await writeFile(path.join(project, ".nurel", "continuity", "gp.json"), JSON.stringify({ version: 1, plan: "gp", subjects: [], direction: null, look: null, takes: { [id]: { number: 1, file: "game/intro.ogv", checked: "unreviewed", why: "nothing could look at it" } }, findings: [] }))
  // By its path in .nurel/artifacts, and by its content when copied into the project.
  await writeFile(path.join(project, "copy.mp4"), await readFile(kept))
  for (const file of [".nurel/artifacts/video-1-abcdef12.model.mp4", "copy.mp4"])
    await assert.rejects(runCompose({ workspace: project, directory: project, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined,
      args: { clips: [{ file }], output: "final.mp4" } }), (error) => error.message.startsWith("Not composed: ") && error.message.includes(`- unreviewed:${id} (game/intro.ogv)`))
})

test("a cut is judged by the camera's motion either side of it: a reversal or a jump jolts, motion that carries does not", () => {
  assert.deepEqual(judgeCut("cut 1", { pan: 0, tilt: 0, zoom: 4 }, { pan: 0.5, tilt: 0, zoom: 5 }), { line: "cut 1: motion carries across (pushing in 4.0%/s before, pushing in 5.0%/s after)" })
  assert.deepEqual(judgeCut("cut 2", { pan: 0, tilt: 0, zoom: 6 }, { pan: 0, tilt: 0, zoom: -5 }),
    { line: "cut 2: the camera's motion reverses (pushing in 6.0%/s before, pulling back 5.0%/s after): the cut will jolt", problem: true })
  assert.match(judgeCut("cut 3", { pan: 1, tilt: 0, zoom: 0 }, { pan: 14, tilt: 0, zoom: 0 }).line, /jumps \(camera\b|jumps \(panning right 1\.0%\/s before, panning right 14\.0%\/s after\)/)
  assert.match(judgeCut("cut 4", { pan: 0, tilt: 0, zoom: 0, subject: { x: 8, y: 0 } }, { pan: 0, tilt: 0, zoom: 0, subject: { x: -9, y: 1 } }).line,
    /turns the moving subject around \(it moves right 8%\/s before, left 9%\/s after\)/)
  assert.equal(motionWords({ pan: -5, tilt: 0, zoom: -12, subject: { x: -20, y: 0 } }), "camera panning left 5.0%/s, pulling back 12.0%/s; something moves left 20%/s in the picture against the background")
  assert.equal(motionWords({ pan: 0.4, tilt: 0, zoom: 0.5 }), "camera still")
})

test("every file FFmpeg and ffprobe read is read through the file protocol alone; a generated source names none", async () => {
  const asked = []
  const run = async (command, args) => { asked.push([command, args]); return { stdout: JSON.stringify({ format: { duration: "1" }, streams: [] }) } }
  const found = { ffmpeg: "ffmpeg", ffprobe: "ffprobe" }
  await ffmpeg(found, ["-ss", "1", "-i", "a.mp4", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=1", "-i", "b.mp4", "-y", "out.mp4"], { run })
  await probe(found, "c.mp4", { run })
  assert.deepEqual(asked[0][1].slice(4), ["-ss", "1", "-protocol_whitelist", "file", "-i", "a.mp4", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=1", "-protocol_whitelist", "file", "-i", "b.mp4", "-y", "out.mp4"])
  assert.deepEqual(asked[1][1].slice(-3), ["-protocol_whitelist", "file", "c.mp4"])
})

test("a long video's motion timeline is measured on sampled frame pairs, letting the thread go between them, and still covers every stretch", { timeout: 120000 }, async () => {
  // 30 s of 12 fps grey frames, as FFmpeg writes them, of a textured picture panning a pixel a frame.
  const [width, height, count] = [192, 108, 360]
  const texture = Uint8Array.from({ length: (width + count) * height }, (_, index) => (Math.sin(index * 0.7) * 60 + Math.sin(index * 0.013) * 60 + ((index * 2654435761) >>> 24) / 4 + 100) | 0)
  const ticks = { last: 0, widest: 0 }
  const ffmpegStandIn = async (_command, args, { cwd }) => {
    const frames = Buffer.alloc(count * width * height)
    for (let frame = 0; frame < count; frame++) for (let y = 0; y < height; y++) frames.set(texture.subarray(y * (width + count) + frame, y * (width + count) + frame + width), (frame * height + y) * width)
    await writeFile(path.join(cwd, args.at(-1)), frames)
    ticks.last = performance.now()
    return { stdout: "" }
  }
  // The widest gap between ticks of a 5 ms timer once the frames are written: how long the thread was held.
  const timer = setInterval(() => { const now = performance.now(); if (ticks.last) ticks.widest = Math.max(ticks.widest, now - ticks.last); ticks.last = now }, 5)
  const timeline = await motionTimeline({ file: "take.mp4", ffmpeg: async () => ({ ffmpeg: "ffmpeg", label: "stand-in" }), run: ffmpegStandIn }).finally(() => clearInterval(timer))
  assert.equal(timeline.rows.length, 30, timeline.text)
  assert.ok(timeline.rows.every((row) => row.pan > 5 && row.pan < 7.5), timeline.text)
  assert.ok(ticks.widest < 3000, `the thread was held for ${Math.round(ticks.widest)} ms at a stretch`)
})

test("a moving foreground object against a blank backdrop cannot establish a camera tilt", async () => {
  const frames = Buffer.alloc(192 * 108 * 24)
  for (let frame = 0; frame < 24; frame++) {
    for (let y = 0; y < 50; y++) for (let x = 0; x < 34; x++)
      frames[(frame * 108 + y + 32 - frame) * 192 + 79 + x] = (x * 79 + y * 137 + x * y) % 255
  }
  const run = async (_command, args, { cwd }) => writeFile(path.join(cwd, args.at(-1)), frames)
  const result = await motionTimeline({ file: "lift.mp4", checkSlowZoom: true, ffmpeg: async () => ({ ffmpeg: "test" }), run })
  assert.match(result.text, /camera motion uncertain/)
  assert.doesNotMatch(result.text, /tilting|pushing|panning/)
})

test("a guided review picks up slow camera scaling without inventing a move on a locked shot", { skip: !real, timeout: 120000 }, async (t) => {
  const directory = await folder(t)
  for (const rate of [0.033, -0.033, 0]) {
    const file = path.join(directory, `scale-${rate}.mp4`)
    // A smooth grid scales about its centre. At 192px wide a slow push can
    // shift nearby lines by less than half a pixel in a quarter of a second.
    const scale = `(1+T*(${rate}))`
    const scene = `nullsrc=s=384x216:r=12:d=3,geq=lum='128+50*sin((X-192)*0.16/${scale})+50*cos((Y-108)*0.18/${scale})':cb=128:cr=128`
    await run(real.ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", scene, "-c:v", "libx264", "-crf", "12", file])
    const timeline = await motionTimeline({ file, checkSlowZoom: true, ffmpeg: async () => real })
    assert.equal(timeline.rows.length, 6)
    assert.ok(timeline.rows.every((row) => rate ? row.zoom * Math.sign(rate) >= 2 : Math.abs(row.zoom) < 1), timeline.text)
  }
})

test("a real FFmpeg measures a camera's pan and push-in, a timeline of motion, and a cut that reverses", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const directory = await folder(t)
  const make = (name, filter) => run(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=24:duration=3", "-vf", filter,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", path.join(directory, name)])
  // The camera pans right 10% of the picture a second; then it pushes in about 7%, then pulls back.
  await make("pan.mp4", "crop=960:540:x='200+t*96':y=270,scale=960:540")
  await make("in.mp4", "scale=w='trunc(1920*(1+t*0.08)/2)*2':h='trunc(1080*(1+t*0.08)/2)*2':eval=frame,crop=1920:1080,scale=960:540")
  await make("out.mp4", "scale=w='trunc(1920*(1.3-t*0.08)/2)*2':h='trunc(1080*(1.3-t*0.08)/2)*2':eval=frame,crop=1920:1080,scale=960:540")
  const pan = await cameraMotion({ found: real, file: path.join(directory, "pan.mp4"), from: 0.5, to: 2 })
  assert.ok(pan.pan > 8 && pan.pan < 12, `pans right about 10%/s: ${JSON.stringify(pan)}`)
  assert.ok(Math.abs(pan.tilt) < 2, `the vertical bars do not move up or down: ${JSON.stringify(pan)}`)
  const push = await cameraMotion({ found: real, file: path.join(directory, "in.mp4"), from: 0.5, to: 2 })
  assert.ok(push.zoom > 4 && push.zoom < 10, `pushes in about 7%/s: ${JSON.stringify(push)}`)
  const timeline = await motionTimeline({ file: path.join(directory, "pan.mp4"), ffmpeg: async () => real })
  // Stretches with too little detail to measure are left out.
  assert.ok(timeline.rows.length >= 3 && timeline.rows.every((row) => row.pan > 6), timeline.text)
  assert.match(timeline.text, /^0\.0-0\.5 s: camera panning right/)
  const cuts = await continuity({ ffmpeg: async () => real, joins: [{ label: "the cut", before: { file: path.join(directory, "in.mp4") }, after: { file: path.join(directory, "out.mp4"), from: 0, to: 1 } }] })
  assert.equal(cuts.problems, 1)
  assert.match(cuts.joins[0].line, /^the cut: the camera's motion .*reverses \(pushing in [^)]* before, pulling back [^)]* after\).*: the cut will jolt$/)
  assert.equal(cuts.picture.subarray(1, 4).toString(), "PNG", "the frames either side of the cut, for the vision model")
})

test("compose cuts each clip at the end of its picture, so a sound track that runs longer leaves no frozen frame at the cut", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const project = await folder(t)
  // As a generated take: 2 s of picture and 2.1 s of sound.
  for (const name of ["a", "b"]) await run(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=2", "-f", "lavfi", "-i", "sine=frequency=220:duration=2.1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", path.join(project, `${name}.mp4`)])
  await runCompose({ workspace: project, directory: project, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined,
    args: { clips: [{ file: "a.mp4" }, { file: "b.mp4" }], output: "joined.mp4" } })
  const { stdout } = await run(real.ffprobe, ["-v", "error", "-select_streams", "v", "-show_entries", "frame=pts_time", "-of", "csv=p=0", path.join(project, "joined.mp4")])
  const times = stdout.split(/[\s,]+/).filter(Boolean).map(Number)
  const gaps = times.slice(1).map((time, index) => time - times[index])
  assert.equal(times.length, 96)
  assert.ok(Math.max(...gaps) < 0.05, `every frame 1/24 s after the last: the largest gap is ${Math.max(...gaps)} s`)
})

test("workflow_video goes on from a take's last frame, sends the sound with the prompt, and passes on the gateway's warnings", { skip: !real && "NurelCode's FFmpeg is not installed here", timeout: 300000 }, async (t) => {
  const served = await connectGateway({ roles: {}, capabilities: [{ model: "ltx-2.5", role: "@video", engine: "up", audio: "generated", seconds: { min: 1, max: 6.7, auto: true } }],
    warnings: [{ code: "negation", message: "This model ignores negations; describe a static tripod shot instead" }, "", 7] })
  t.after(() => served.close())
  const directory = await folder(t)
  const project = path.join(directory, "project")
  await mkdir(project)
  const file = path.join(directory, "workflow.json")
  const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  example.providers.lan.models.glm.id = "glm"
  example.providers.connect = { kind: "nurel", baseURL: served.url, apiKeyEnv: "MEDIA_CONNECT_KEY", models: {} }
  await saveRegistry(file, validateRegistry(example))
  await testClip(real, path.join(project, "take1.mp4"))
  const env = { ...process.env, MEDIA_CONNECT_KEY: served.key }
  const result = await runVideo({ workspace: project, directory: project, registry: file, env, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined, delayMs: 10,
    args: { prompt: "The biplane rolls forward", sound: "the engine revs up", continue_from: "take1.mp4" } })
  const post = served.requests.find((request) => request.method === "POST" && request.path === "/v1/videos")
  assert.equal(post.body.prompt, "The biplane rolls forward Sound: the engine revs up")
  assert.equal(Buffer.from(post.body.input_reference, "base64").subarray(1, 4).toString(), "PNG", "the last frame of take1 starts it")
  assert.equal(result.continues, "take1.mp4")
  assert.deepEqual(result.gateway_warnings, ["This model ignores negations; describe a static tripod shot instead (negation)"], "the gateway's notes reach the agent with their code; empty ones do not")
  assert.match(result.frames, /^No frames: /, "the fixture's video is not a real one")
  await assert.rejects(runVideo({ workspace: project, directory: project, registry: file, env, ffmpeg: async () => real, args: { prompt: "x", continue_from: "take1.mp4", input_reference: "a.png" } }), /not both/)
  const silent = await runVideo({ workspace: project, directory: project, registry: file, env, ffmpeg: async () => real, find: async () => undefined, browser: async () => undefined, delayMs: 10, args: { prompt: "A quiet field" } })
  assert.match(silent.gateway_warnings.join(" "), /No sound was described, so the model made up its own/)
  assert.ok((await readdir(path.join(project, ".nurel", "artifacts"))).some((name) => name.endsWith(".start.png")))
  assert.ok(await access(path.join(project, "take1.mp4")).then(() => true), "the take it went on from stays")
  assert.ok(MP4.length > 0)
})

test("a longer soundtrack cannot move review frames or a continuation past the picture", { skip: !real, timeout: 120000 }, async (t) => {
  const directory = await folder(t)
  const file = path.join(directory, "tail.mp4")
  await run(real.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24:duration=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264", "-c:a", "aac", file])
  const read = await probe(real, file)
  assert.equal(read.video.seconds, 1)
  assert.ok(read.seconds >= 3)
  const ffmpeg = async () => real
  const frames = await ffmpegFrames({ file, ffmpeg })
  assert.equal(frames.frames?.length, 4, frames.error)
  assert.equal(frames.seconds, 1)
  const last = await ffmpegFrames({ file, last: true, ffmpeg })
  assert.equal(last.frames?.length, 1, last.error)
  assert.equal(last.times[0], 1)
  const { ffmpegSheet } = await import("../src/plugins/ffmpeg/motion.js")
  const sheet = await ffmpegSheet({ file, count: 4, ffmpeg })
  assert.deepEqual(sheet.times, frames.times)
})

test("local video review routes frames to vision, submits text to the reviewer and rechecks only changed footage", { skip: !real, timeout: 120000 }, async (t) => {
  const { createServer } = await import("node:http")
  const { runVideoCheck } = await import("../src/plugins/ffmpeg/compose.js")
  const { checkVideoCandidate, videoReviewHolds } = await import("../src/continuity.js")
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const requests = []
  let fixed = false
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push({ model: body.model, pictures: JSON.stringify(body.messages).includes("data:image/") })
    const content = fixed ? '{"ends":"The ball rolls off screen."}' : '{"severity":"major","at":1.5,"kind":"contact","what":"The ball floats."}'
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  await saveRegistry(registry, { version: 1, main: "lab/main", specialists: {}, providers: { lab: {
    kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "LAB_KEY", models: {
      main: { id: "@main", tools: true, gateway: { role: "main", serves: "deepseek", state: "ready", streams: 2 } },
      vision: { id: "@vision", vision: true, gateway: { role: "vision", serves: "qwen4", state: "ready", streams: 2 } },
      reviewer: { id: "@reviewer", tools: true, gateway: { role: "reviewer", serves: "flashnext", state: "ready", streams: 2 } },
    } } } })
  const env = { ...process.env, LAB_KEY: "fixture" }
  const check = (file) => runVideoCheck({ workspace, directory: workspace, registry, env, native: true,
    args: { file, intent: "Ball stays in contact while rolling." } })
  const clip = path.join(workspace, "render.mp4")
  await testClip(real, clip)
  const failed = await check("render.mp4")
  assert.equal(failed.status, "repair", JSON.stringify(failed))
  assert.equal(failed.findings[0].at, 1.5)
  assert.ok(failed.motion)
  assert.ok(requests.some((item) => item.model === "@vision" && item.pictures))
  assert.ok(requests.some((item) => item.model === "@reviewer"))
  assert.ok(requests.every((item) => item.model === "@vision" || item.model === "@reviewer" && !item.pictures))
  const count = requests.length
  await writeFile(path.join(workspace, "copy.mp4"), await readFile(clip))
  const duplicate = await check("copy.mp4")
  assert.equal(duplicate.reused, true)
  assert.equal(duplicate.status, "repair")
  assert.equal(requests.length, count)
  const reworded = await runVideoCheck({ workspace, directory: workspace, registry, env, native: true,
    args: { file: "copy.mp4", intent: "Keep ball in contact while rolling." } })
  assert.equal(reworded.status, "repair")
  assert.ok(reworded.findings.some((item) => item.related?.some((other) => other.id === failed.findings[0].id)))
  await assert.rejects(checkVideoCandidate(workspace, { worktree: workspace }, ["copy.mp4"]), /1.5 s .*ball floats/)
  fixed = true
  await testClip(real, clip, { seconds: 2 })
  const repaired = await check("render.mp4")
  assert.equal(repaired.status, "checked")
  assert.notEqual(repaired.sha256, failed.sha256)
  const holds = await videoReviewHolds(workspace)
  assert.equal(holds.has(repaired.sha256), false)
  assert.equal(holds.has(failed.sha256), true)
  await assert.rejects(check("../outside.mp4"), /no video|outside the project/)
})

test("a motion guide reaches the video reviewer with the selected source range and stays separate from the take and soundtrack", { skip: !real, timeout: 120000 }, async (t) => {
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const served = await connectGateway({
    roles: { main: ["writer"], vision: ["eyes"], reviewer: ["judge"] },
    capabilities: [{ model: "restyle", role: "@video-edit", engine: "up", modes: ["edit"], frames: { min: 17, max: 97 }, fps: 24 }],
  })
  t.after(() => served.close())
  served.doc.models.forEach((model) => Object.assign(model.caps, { tools: true, vision: true }))
  served.chat = () => '{"ends":"The shapes keep moving."}'
  const { connectModels } = await import("../src/nurel-connect.js")
  const models = Object.fromEntries(connectModels(served.doc).map((entry) => [entry.name, entry.model]))
  await saveRegistry(registry, { version: 1, main: "lab/main", specialists: {}, providers: { lab: { kind: "nurel", baseURL: served.url, apiKeyEnv: "LAB_KEY", models } } })
  await testClip(real, path.join(workspace, "rough.mp4"))
  await testClip(real, path.join(workspace, "result.mp4"), { seconds: 2 })
  served.content = await readFile(path.join(workspace, "result.mp4"))
  await writeFile(path.join(workspace, "frame.png"), PNG)
  const options = { workspace, directory: workspace, registry, env: { ...process.env, LAB_KEY: served.key }, native: true, delayMs: 5, maxDelayMs: 10 }
  const args = { mode: "edit", previs: true, source_video: "rough.mp4", references: [{ image: "frame.png", frame_index: 0 }],
    prompt: "Follow the movement of the shapes.", start_seconds: 1, seconds: 2, shot: { plan: "shapes", camera: "static" } }
  await assert.rejects(runVideoEdit({ ...options, args, ffmpeg: async () => undefined }), /Install FFmpeg/)
  await assert.rejects(runVideoEdit({ ...options, args: { ...args, seconds: 3 } }), /beyond/)
  await assert.rejects(runVideoEdit({ ...options, args: { ...args, output: "rough.mp4" } }), /different output/)
  const { runStoryboard } = await import("../src/plugins/video/storyboard.js")
  const story = { action: "plan", plan: "test range", story: "The shapes move.", style: "solid", cast: [],
    shots: [{ number: 1, beat: "Move", start: "Shapes", camera: "static", seconds: 1, must_see: ["Shapes"], start_frame: "frame.png",
      motion: { file: "rough.mp4", beats: [{ at: 0, action: "Start moving" }] } }] }
  await runStoryboard({ workspace, args: story })
  const prepared = await runStoryboard({ workspace, args: { action: "prepare", plan: story.plan, number: 1 } })
  await assert.rejects(runVideoEdit({ ...options, args: prepared.workflow_video_edit }), /duration differs from the planned shot/)
  assert.equal(served.files.size, 0)
  const result = await runVideoEdit({ ...options, args })
  await settledAll()
  const sent = served.requests.find((item) => item.path === "/v1/videos/edits").body
  assert.deepEqual(sent.source_range, { start_seconds: 1, seconds: "2" })
  assert.equal(sent.previs, undefined, "previs is local review metadata")
  const shot = (await listShots(workspace))[0]
  assert.deepEqual(shot.previs, { from: 1, seconds: 2, outputSeconds: 2, picture: 7 })
  assert.deepEqual(result.previs, shot.previs)
  assert.match(shot.question, /Picture 6 is a spectrogram/)
  assert.match(shot.question, /Picture 7 is the rough motion guide/)
  const guide = await readFile(path.join(workspace, result.frames.files.at(-1)))
  const vision = served.requests.find((item) => item.body?.model === "@vision" && JSON.stringify(item.body.messages).includes("rough motion guide"))
  assert.ok(vision, "the vision reader received instructions to compare the motion guide")
  assert.match(JSON.stringify(vision.body.messages), /Picture 3 is the rough motion guide/)
  const pictures = vision.body.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : [])
  assert.equal(pictures.length, 3)
  assert.ok(pictures[2].image_url.url.endsWith((fitImage(guide)?.bytes ?? guide).toString("base64")), "the third picture is the selected guide at review resolution")
})

test("the opt-in qualification runner exercises both motion jobs and independent review without changing settings", { skip: !real, timeout: 120000 }, async (t) => {
  const { findBlender } = await import("../src/plugins/blender/install.js")
  if (!await findBlender()) return t.skip("requires Blender for mesh inspection")
  const { glb } = await import("./fixtures/glb.js")
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const served = await connectGateway({
    roles: { main: ["deepseek"], coder: ["qwen4"], reviewer: ["flashnext"], vision: ["qwen4"] },
    images: { model: "painter", role: "@image" }, mesh: [{ object: "mesh.engine", model: "sculptor", role: "@mesh", status: "experimental", engine: "sculptor" }],
    capabilities: [{ model: "director", role: "@video", engine: "up", tasks: ["t2v"] }, { model: "editor", role: "@video-edit", engine: "up", frames: { min: 17, max: 49 }, fps: 24 }],
  })
  t.after(() => served.close())
  served.doc.models.forEach((model) => Object.assign(model.caps, { tools: true, vision: true }))
  served.chat = (body) => ["@main", "@coder"].includes(body.model) ? "42" : '{"ends":"The ball rolls away."}'
  served.analysis = { facts: { schema_version: "va-facts/0.1", facts: [{ predicate: "camera_motion", state: "observed", value: { label: "static" } }] } }
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 1]).buffer)
  served.glb = glb({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    bufferViews: [{ buffer: 0, byteLength: positions.length }], buffers: [{ byteLength: positions.length }] }, positions)
  const clip = path.join(workspace, "test.mp4")
  await testClip(real, clip)
  served.content = await readFile(clip)
  await saveRegistry(registry, { version: 1, main: null, specialists: {}, providers: { lab: { kind: "nurel", baseURL: served.url, apiKeyEnv: "LAB_KEY", models: {} } } })
  const before = await readFile(registry, "utf8")
  const probe = (...args) => run(process.execPath, ["bin/qualify-media.mjs", "--registry", registry, ...args], { env: { ...process.env, LAB_KEY: served.key } })
    .catch((error) => assert.fail(error.stdout + error.stderr))
  assert.match((await probe()).stdout, /Discovery only/)
  assert.ok(served.requests.every((item) => item.method === "GET"))
  const result = await probe("--generate")
  assert.match(result.stdout, /Mesh inspected/)
  assert.deepEqual(served.requests.find((item) => item.path === "/v1/videos/edits").body.source_range, { seconds: "2" })
  assert.equal(result.stdout.match(/analysis received/g)?.length, 2)
  assert.equal(served.requests.filter((item) => item.path.endsWith("/analysis")).length, 2)
  assert.equal(await readFile(registry, "utf8"), before)
})

test("the exact approved storyboard range survives a restart and adjacent edits, and only that range can reach the gateway", { skip: !real, timeout: 120000 }, async (t) => {
  const { runStoryboard } = await import("../src/plugins/video/storyboard.js")
  const { galleryAction } = await import("../src/gallery-actions.js")
  const { connectModels } = await import("../src/nurel-connect.js")
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const served = await connectGateway({
    roles: { main: ["writer"] },
    capabilities: [{ model: "restyle", role: "@video-edit", engine: "up", modes: ["edit"], controls: ["layout", "depth"], frames: { min: 17, max: 121 }, fps: 24 }],
  })
  t.after(() => served.close())
  served.route = (body) => ({ resolved: { control: body.control, fps: 24, seconds: 5 } })
  served.doc.models.forEach((model) => { model.caps.tools = true })
  const models = Object.fromEntries(connectModels(served.doc).map((entry) => [entry.name, entry.model]))
  await saveRegistry(registry, { version: 1, main: "lab/main", specialists: {}, providers: { lab: { kind: "nurel", baseURL: served.url, apiKeyEnv: "LAB_KEY", models } } })
  const options = { workspace, directory: workspace, registry, env: { ...process.env, LAB_KEY: served.key }, native: true, delayMs: 5, maxDelayMs: 10 }
  await testClip(real, path.join(workspace, "rough.mp4"), { seconds: 6 })
  await testClip(real, path.join(workspace, "result.mp4"), { seconds: 5 })
  served.content = await readFile(path.join(workspace, "result.mp4"))
  await writeFile(path.join(workspace, "frame.png"), PNG)
  await writeFile(path.join(workspace, "scene.json"), "{}")
  const shot = { number: 1, beat: "Shapes", start: "Centered", camera: "static", must_see: ["Ball"] }
  const motion = { control: "depth", file: "rough.mp4", scene: "scene.json", start_seconds: 1, beats: [{ at: 0, action: "Roll" }] }
  const story = { story: "The shapes move", style: "solid", cast: [], shots: [shot, { ...shot, number: 2, start_frame: "frame.png", seconds: 5, motion }] }
  const run = (action, input) => runStoryboard({ workspace, args: { action, plan: "Shapes", number: 2, ...input } })
  const choose = (id, kind = "approve-motion") => galleryAction({ workspace, body: { id, kind } })
  const edit = (args) => runVideoEdit({ ...options, args })
  await run("plan", story)
  const args = (await run("prepare")).workflow_video_edit
  await assert.rejects(edit(args), /approved motion guide/)
  const project = () => runVideo({ ...options, args: { project: "guided", continuity: "high", prompt: args.prompt, shot: args.shot, output: "held.mp4" } })
  await assert.rejects(project(), /approved motion guide/)
  const preview = await run("preview")
  assert.equal(preview.status, "pending")
  assert.equal((await run("preview")).reused, true)
  await assert.rejects(edit({ ...args, previs: false }), /approved motion guide/)
  await assert.rejects(edit(args), /approved motion guide/)
  await choose(preview.id)
  story.shots[0].camera = "pan"
  await run("plan", story)
  assert.equal((await run("prepare")).preview.status, "approved")
  await assert.rejects(edit({ ...args, start_seconds: 0 }), /approved motion guide/)
  await assert.rejects(edit({ ...args, source_video: "result.mp4", start_seconds: undefined }), /approved motion guide/)
  await assert.rejects(edit({ ...args, control: "layout" }), /approved motion control/)
  await assert.rejects(edit({ ...args, control: undefined }), /approved motion control/)
  assert.equal(served.files.size, 0)
  const result = await edit(args)
  await settledAll()
  assert.equal(result.previs.preview, preview.id)
  assert.deepEqual([result.control, result.seconds, result.fps], ["depth", 5, 24])
  assert.equal((await listShots(workspace)).find((item) => item.id === result.frames.shot).control, "depth")
  assert.equal((await listShots(workspace)).find((item) => item.id === result.frames.shot).previs.preview, preview.id)
  await writeFile(path.join(workspace, "held.mp4"), "previous release")
  const held = await project()
  assert.equal(held.status, "held")
  assert.deepEqual(held.generated, [1])
  assert.equal(await readFile(path.join(workspace, "held.mp4"), "utf8"), "previous release")
  const request = served.requests.filter((item) => item.path === "/v1/videos/edits").at(-1)
  assert.equal(request.body.control, "depth")
  assert.deepEqual(request.body.source_range, { start_seconds: 1, seconds: "5" })
  await choose(preview.id, "withdraw-motion")
  await assert.rejects(project(), /approved motion guide/)
  await assert.rejects(edit(args), /approved motion guide/)
  await choose(preview.id)
  await writeFile(path.join(workspace, "scene.json"), '{"changed":true}')
  assert.equal((await run("prepare")).preview.status, "stale")
  await assert.rejects(choose(preview.id), /out of date/)
  await assert.rejects(run("preview"), /updated motion guide/)
  await testClip(real, path.join(workspace, "rough.mp4"), { seconds: 6, tone: 1 })
  const second = await run("preview")
  assert.notEqual(second.id, preview.id)
  await assert.rejects(choose(preview.id), /out of date/)
  await choose(second.id)
  motion.control = "layout"
  await run("plan", story)
  assert.equal((await run("prepare")).preview.status, "missing")
  await assert.rejects(choose(second.id), /out of date/)
})

test("final Studio cuts use the chosen take even after it was copied", { skip: !real, timeout: 120000 }, async (t) => {
  const { recordMedia } = await import("../src/plugins/media.js")
  const { chooseTake } = await import("../src/storyboard.js")
  const { fileHash } = await import("../src/video-use.js")
  const workspace = await folder(t)
  const original = path.join(workspace, "source.mp4")
  await testClip(real, original)
  const plan = { plan: "Survey", number: 1, camera: "static" }
  const result = await recordMedia({ workspace, clip: original, kind: "video", native: true, frames: [PNG],
    fields: { file: "source.mp4", plan, sha256: await fileHash(original), studioStage: "finish" } })
  await writeFile(path.join(workspace, "copy.mp4"), await readFile(original))
  const compose = () => runCompose({ workspace, directory: workspace, native: true, args: { clips: [{ file: "copy.mp4" }], output: "survey.mp4" } })
  await assert.rejects(compose(), /Choose the Studio take/)
  await chooseTake(workspace, plan.plan, plan.number, result.shot)
  const cut = await compose()
  assert.deepEqual((await listShots(workspace)).find((item) => item.id === cut.frames.shot).takeIDs, [result.shot])
})

test("continuous project recovers after interruption, reuses clips and replaces only seconds 5–10", { skip: !real, timeout: 300000 }, async (t) => {
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const served = await connectGateway({ roles: { main: ["director"], vision: ["reader"] }, capabilities: [
    { role: "@video", model: "camera", tasks: ["t2v", "i2v"], inputs: { first_frame: true, last_frame: true },
      controls: { sampler: { values: ["smooth"] } }, audio: "generated", seconds: { min: 1, max: 6.7, fps: 24 } },
  ] })
  t.after(() => served.close())
  served.doc.models.forEach((model) => Object.assign(model.caps, { tools: true, vision: true }))
  served.chat = () => '{"ends":"The pattern continues."}'
  const { connectModels } = await import("../src/nurel-connect.js")
  const models = Object.fromEntries(connectModels(served.doc).map((entry) => [entry.name, entry.model]))
  await saveRegistry(registry, { version: 1, main: "lab/main", specialists: {}, providers: { lab: { kind: "nurel", baseURL: served.url, apiKeyEnv: "LAB_KEY", models } } })
  const source = path.join(workspace, "input.mp4")
  await testClip(real, source, { seconds: 5, tone: 5, size: "160x96" })
  served.content = await readFile(source)
  const args = { prompt: "A moving pattern. Sound: obsolete music.", sound: "Steady tone.", controls: { sampler: "smooth" },
    beats: [{ at: 0, action: "Travel right" }, { at: 5, action: "Approach the bridge" }, { at: 7, action: "Slow to a stop" }, { at: 12, action: "Turn left" }], project: "pattern", seconds: 15, continuity: "high", quality: "standard", audio: true, output: "pattern.mp4" }
  const options = { workspace, directory: workspace, registry, env: { ...process.env, LAB_KEY: served.key }, native: true, delayMs: 5, maxDelayMs: 10 }
  const posts = () => served.requests.filter((item) => item.path === "/v1/videos" && item.method === "POST")
  const manifest = path.join(workspace, "video-projects/pattern/project.json")
  const state = async () => JSON.parse(await readFile(manifest, "utf8"))
  await assert.rejects(runVideo({ ...options, args: { ...args, project: "bad", controls: { sampler: "unknown" } } }), /Unsupported video control/)
  await assert.rejects(runVideo({ ...options, args: { ...args, beats: [{ at: 7, action: "Start" }] } }), /increasing timed beats/)
  const stopped = new AbortController()
  await assert.rejects(runVideo({ ...options, args, context: { abort: stopped.signal }, ready: async () => {
    if (await state().then((value) => value.segments.length, () => 0) === 1) stopped.abort()
  } }), /abort/i)
  assert.equal(posts().length, 1)
  const first = await runVideo({ ...options, args })
  assert.deepEqual(first.generated, [2, 3])
  assert.equal(first.status, "reviewed", JSON.stringify(first.holds))
  assert.equal(posts().length, 3)
  assert.equal(posts()[1].body.preset, "standard")
  assert.ok(posts()[1].body.input_reference)
  assert.equal(posts()[1].body.extra_body.sampler, "smooth")
  for (const post of posts()) {
    assert.deepEqual(post.body.prompt.match(/Sound:/gi), ["Sound:"])
    assert.match(post.body.prompt, /Sound: Steady tone\.$/)
    assert.doesNotMatch(post.body.prompt, /obsolete music/)
  }
  assert.doesNotMatch(posts()[0].body.prompt, /Approach the bridge/)
  assert.match(posts()[1].body.prompt, /Approach the bridge At 2 s: Slow to a stop/)
  assert.doesNotMatch(posts()[1].body.prompt, /moving pattern|Turn left/)
  assert.match(posts()[2].body.prompt, /Slow to a stop At 2 s: Turn left/)
  assert.equal(first.audio, true)
  assert.ok(Math.abs(first.seconds - 15) < 0.1)
  const before = await state()
  const offline = async () => { throw new Error("Cached projects should not need inference") }
  assert.deepEqual((await runVideo({ ...options, args, transport: offline })).generated, [])
  assert.equal(first.joins.length, 2)
  await assert.rejects(runVideo({ ...options, args: { ...args, redo: { start: 4, end: 10, prompt: "Green" } } }), /Boundaries/)
  const revised = { ...args, redo: { start: 5, end: 10, prompt: "Change the pattern" } }
  const second = await runVideo({ ...options, args: revised })
  assert.deepEqual(second.generated, [2])
  assert.equal(second.status, "reviewed", JSON.stringify(second.holds))
  assert.match(posts()[3].body.prompt, /Preserve identity.*Approach the bridge At 2 s: Slow to a stop.*Change the pattern.*Sound: Steady tone/)
  assert.doesNotMatch(posts()[3].body.prompt, /Turn left|obsolete music/)
  assert.ok(posts()[3].body.last_frame)
  assert.deepEqual((await runVideo({ ...options, args: revised })).generated, [])
  assert.equal(posts().length, 4)
  const after = await state()
  assert.equal(after.revisions.length, 1)
  assert.notEqual(after.cut.file, before.cut.file)
  for (const i of [0, 2]) assert.equal(before.segments[i].job, after.segments[i].job)
})

test("a blocked greeting stops before continuation, retries vision without generation and permits partial redo", { skip: !real, timeout: 180000 }, async (t) => {
  const workspace = await folder(t)
  const registry = path.join(workspace, "registry.json")
  const served = await connectGateway({ roles: { main: ["director"], vision: ["reader"] }, capabilities: [
    { role: "@video", model: "camera", prompt_format: "continuous_prose", tasks: ["t2v", "i2v"], inputs: { first_frame: true }, loras: [{ name: "cinemagraph", revision: "r1" }], seconds: { min: 1, max: 3, fps: 24 } },
  ] })
  t.after(() => served.close())
  served.doc.models.forEach((model) => Object.assign(model.caps, { tools: true, vision: true }))
  const { connectModels } = await import("../src/nurel-connect.js")
  const models = Object.fromEntries(connectModels(served.doc).map((entry) => [entry.name, entry.model]))
  await saveRegistry(registry, { version: 1, main: "lab/main", specialists: {}, providers: { lab: { kind: "nurel", baseURL: served.url, apiKeyEnv: "LAB_KEY", models } } })
  const options = { workspace, directory: workspace, registry, env: { ...process.env, LAB_KEY: served.key }, native: true, delayMs: 5, maxDelayMs: 10 }
  const source = path.join(workspace, "input.mp4")
  await testClip(real, source, { seconds: 3, size: "160x96" })
  served.content = await readFile(source)
  const posts = () => served.requests.filter((item) => item.path === "/v1/videos" && item.method === "POST")
  const args = { project: "station", shot: { plan: "station", camera: "static", scene: "Amber light, clock on the left", ends_on: "Both wave" }, audio: false, sound: "silence", intent: "Two adults meet safely", prompt: "Two adults meet on the platform", seconds: 6, output: "station.mp4" }
  // A contradictory engine receipt must hold immediately, including on resume,
  // even if the visual review would have accepted the images.
  served.route = () => ({ model: "other-engine", resolved: { loras: [] } })
  const mismatch = { ...options, args: { ...args, project: "wrong-engine", output: "wrong-engine.mp4" } }
  const held = await runVideo(mismatch)
  assert.equal(held.status, "held")
  assert.equal(held.segments[0].adapter_mismatch, true)
  assert.equal(held.segments[0].engine, "other-engine")
  assert.equal(held.segments[0].requested_engine, "camera")
  assert.equal((await runVideo(mismatch)).status, "held")
  assert.equal(posts().length, 1)
  await assert.rejects(access(path.join(workspace, "wrong-engine.mp4")), { code: "ENOENT" })
  served.requests.length = 0
  served.route = undefined
  served.chat = () => "unavailable"
  const missing = await runVideo({ ...options, args })
  assert.equal(missing.status, "held")
  assert.equal(missing.holds[0].review.checked, "unreviewed")
  assert.equal(posts().length, 1)
  const file = missing.segments[0].file
  assert.ok((await probe(real, source)).audio)
  assert.equal((await probe(real, path.join(workspace, file))).audio, undefined)
  const accept = [{ id: "unreviewed:" + JSON.parse(await readFile(path.join(workspace, missing.manifest), "utf8")).segments[0].shot, reason: "looks fine" }]
  await assert.rejects(runCompose({ ...options, args: { clips: [{ file }], output: args.output, accept } }), /unreviewed:/)
  served.chat = () => '{"severity":"major","at":1,"kind":"contact","what":"The people collide."}'
  const coordinator = { ...options, requester: "main", context: { sessionID: "test-station" } }
  const rejected = await runVideo({ ...coordinator, args })
  assert.equal(rejected.status, "held")
  assert.equal(rejected.holds[0].review.checked, "checked")
  assert.equal(posts().length, 1)
  await assert.rejects(access(path.join(workspace, args.output)), { code: "ENOENT" })
  await testClip(real, source, { seconds: 3, size: "192x96" })
  served.content = await readFile(source)
  served.chat = () => '{"ends":"They stop and wave."}'
  assert.equal(rejected.published, false)
  assert.equal(rejected.holds[0].file, file)
  assert.deepEqual(rejected.retry.redo, { start: 0, end: 3, prompt: "" })
  const repair = { ...rejected.retry, redo: { ...rejected.retry.redo, prompt: "Stop two steps apart" } }
  await assert.rejects(runVideo({ ...options, args: { ...repair, prompt: "Changed" } }), /template/)
  await assert.rejects(runVideo({ ...options, args: { ...repair, retry_key: "0".repeat(64) } }), /Cannot restore/)
  await assert.rejects(runVideo({ ...options, args: { ...repair, project: "../station" } }), /template/)
  assert.equal(posts().length, 1)
  const compact = { retry_key: repair.retry_key, redo: repair.redo }
  await assert.rejects(runVideo({ ...coordinator, context: { sessionID: "other" }, args: compact }), /template/)
  const fixed = await runVideo({ ...coordinator, args: compact })
  await assert.rejects(runVideo({ ...options, args: { ...repair, redo: { ...repair.redo, prompt: "Try again" } } }), /Already attempted/)
  assert.match(posts()[1].body.prompt, /Amber light, clock on the left.*Two adults meet on the platform.*The camera stays fixed.*Stop two steps apart/)
  assert.doesNotMatch(posts()[1].body.prompt, /Both wave/)
  assert.equal(posts()[2].body.loras, undefined, "a previous take used as a first frame must not activate an automatic adapter")
  assert.match(posts()[2].body.prompt, /Amber light, clock on the left.*The camera stays fixed.*Both wave/)
  assert.doesNotMatch(posts()[2].body.prompt, /Stop two steps apart/)
  assert.equal(fixed.published, true)
  assert.equal(fixed.status, "reviewed", JSON.stringify(fixed.holds))
  assert.equal(posts().length, 3)
  const saved = await readFile(path.join(workspace, args.output))
  served.chat = () => "unavailable"
  const failed = await runCompose({ ...options, args: { clips: [{ file: "input.mp4" }], output: args.output } })
  assert.equal(failed.status, "held")
  assert.notEqual(failed.file, args.output)
  assert.ok(saved.equals(await readFile(path.join(workspace, args.output))))
})
