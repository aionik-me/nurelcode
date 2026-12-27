import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { FRAME_QUESTION, framesFile, measureFrame, recordFrame, toGrid } from "../src/vision-frame.js"
import { describeShot, gridNote } from "../src/app-shot.js"
import { saveRegistry } from "../src/registry.js"
import { decodePNG, encodePNG } from "../src/png.js"
import { visionIdentity } from "../src/vision.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const size = { width: 1280, height: 800 }
const DAY = 24 * 60 * 60 * 1000
const view = { width: 1280, height: 800 }

async function place(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-vision-frame-")))
  removeLast(t, workspace)
  const env = { XDG_STATE_HOME: path.join(workspace, "state") }
  return { workspace, env, file: framesFile(env) }
}

test("the calibration tells each model's position frame apart, and keeps it privately", async (t) => {
  const where = await place(t)
  const models = [
    // Qwen3-VL and Qwen3.5: the grid as asked.
    ["grid", size, async () => "Red disc: (250, 700). Blue square: (800, 200).", { frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: false }],
    // Pixels of the 1280×800 picture it was sent.
    ["pixels", size, async () => "The red disc is centred at (320, 560) and the blue square at (1024, 160).", { frame: "pixels", kx: 1.28, ky: 0.8, cx: 0, cy: 0, swapped: false }],
    // Gemini: [y, x] on the grid, each label after its point.
    ["y-first", size, async () => '[{"point": [700, 250], "label": "red disc"}, {"point": [200, 800], "label": "blue square"}]', { frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: true }],
    // Qwen2.5-VL: pixels of its own resized input (1092×616 for a 1920×1080 picture, which reaches it at 1430×804).
    ["resized", { width: 1920, height: 1080 }, async () => "blue square (874, 123); red disc (273, 431)", { frame: "scaled", kx: 1.0927, ky: 0.616, cx: -0.1818, cy: -0.2, swapped: false }],
    // qwen3.5:35b's real answer: on the grid, the blue square's y 50 off; qwen2.5vl:3b's and
    // gemma3's: guesses no frame explains.
    ["rough", size, async () => "- Red disc centre: **(250, 700)**\n- Blue square centre: **(800, 150)**", { frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: false }],
    ["guess", size, async () => "The center of the red disc is at (500, 500).\n\nThe center of the blue square is at (900, 500).", { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }],
    ["corners", size, async () => "*   **Red disc:** (100, 100)\n*   **Blue square:** (900, 500)", { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }],
    ["unit", size, async () => "red disc (0.25, 0.71), blue square (0.8, 0.2)", { frame: "unit", kx: 0.001, ky: 0.001, cx: 0, cy: 0, swapped: false }],
    ["mirrored", size, async () => "red (750, 700), blue (200, 200)", { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }],
    ["garbage", size, async () => `I see a red circle and a blue box on a grey background. ${"x".repeat(400)}`, { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }],
    ["throws", size, async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434") }, { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }],
  ]
  for (const [identity, picture, ask, expected] of models) {
    const entry = await measureFrame({ identity, size: picture, ask, workspace: where.workspace, file: where.file })
    const { checkedAt, sample, error, ...frame } = entry
    assert.deepEqual(frame, { identity, ...expected, width: picture.width, height: picture.height }, identity)
    assert.ok(Date.now() - Date.parse(checkedAt) < 60000)
    assert.ok(sample.length <= 300, "the answer kept is clipped")
    assert.equal(error, identity === "throws" ? "connect ECONNREFUSED 127.0.0.1:11434" : undefined)
  }
  const kept = JSON.parse(await readFile(where.file, "utf8"))
  assert.deepEqual(Object.keys(kept), models.map(([identity]) => identity))
  assert.equal(kept.garbage.sample, `I see a red circle and a blue box on a grey background. ${"x".repeat(400)}`.slice(0, 300))
  assert.equal((await stat(where.file)).mode & 0o777, 0o600)
  assert.deepEqual((await readdir(path.dirname(where.file))).filter((name) => !name.includes("vision-frames.json.lock")), ["vision-frames.json"], "written through a temporary file renamed into place (beside its lock)")
  assert.deepEqual(await readdir(path.join(where.workspace, ".nurel", "artifacts")), [], "each calibration picture is removed after its question")
})

test("an ambiguous square calibration never verifies a wrong frame for a later picture size", async (t) => {
  const where = await place(t)
  for (const mode of ["grid", "pixels"]) {
    await t.test(mode, async () => {
      const ask = async (_question, picture) => {
        const image = decodePNG(await readFile(picture))
        const x = mode === "grid" ? 1 : image.width / 1000
        const y = mode === "grid" ? 1 : image.height / 1000
        return `Red disc: (${250 * x}, ${700 * y}). Blue square: (${800 * x}, ${200 * y}).`
      }
      await measureFrame({ identity: `square-${mode}`, size: { width: 1000, height: 1000 }, ask, workspace: where.workspace, file: where.file })
      const later = { width: 800, height: 600 }
      const entry = await measureFrame({ identity: `square-${mode}`, size: later, ask, workspace: where.workspace, file: where.file })
      const description = mode === "grid" ? "The centre is (500, 500)." : "The centre is (400, 300)."
      assert.ok(entry.frame === "unknown" || toGrid(description, entry, later).text === "The centre is (500, 500).",
        `${mode} answers must stay unverified or place the centre correctly after the picture size changes; got ${entry.frame}`)
    })
  }
})

test("frames recorded at once are all kept: each write reads what the others wrote", async (t) => {
  const where = await place(t)
  const at = new Date().toISOString()
  await Promise.all(Array.from({ length: 12 }, (_, index) => recordFrame({ identity: `model-${index}`, frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: false, width: 1280, height: 800, checkedAt: at, sample: "" }, where.file)))
  assert.equal(Object.keys(JSON.parse(await readFile(where.file, "utf8"))).length, 12)
})

test("positions are read onto the 0-1000 grid from the frame measured, and the note says which", () => {
  const entry = (frame, more = {}) => ({ identity: "m", frame, kx: 1, ky: 1, cx: 0, cy: 0, swapped: false, width: 1280, height: 800, checkedAt: "2026-10-28T10:00:00.000Z", sample: "", ...more })
  const pixels = entry("pixels", { kx: 1.28, ky: 0.8 })
  const wheel = "The tail wheel (433, 615) floats; the nose wheel ≈640,700 sits on the floor, coloured (255, 0, 0)."
  assert.deepEqual(toGrid(wheel, pixels, size), { text: "The tail wheel (338, 769) floats; the nose wheel ≈500,875 sits on the floor, coloured (255, 0, 0).", converted: true })
  assert.deepEqual(toGrid("A wheel at (1400, 900).", pixels, size), { text: "A wheel at (1000, 1000).", converted: true }, "kept within the grid")
  // Pixels of what reached the model: a 2560×1600 shot is sent at 1356×848.
  assert.equal(toGrid("At (678, 424).", pixels, { width: 2560, height: 1600 }).text, "At (500, 500).")
  assert.deepEqual(toGrid("At [769, 338].", entry("grid", { swapped: true }), size), { text: "At [338, 769].", converted: true })
  assert.equal(toGrid("At (546, 308).", entry("scaled", { kx: 1.0927, ky: 0.616, cx: -0.1818, cy: -0.2, width: 1920, height: 1080 }), { width: 1920, height: 1080 }).text, "At (500, 500).")
  assert.deepEqual(toGrid("At (338, 769).", entry("grid"), size), { text: "At (338, 769).", converted: false })
  assert.deepEqual(toGrid("At (338, 769).", entry("unknown"), size), { text: "At (338, 769).", converted: false })
  assert.deepEqual(toGrid("Nothing is placed.", pixels, size), { text: "Nothing is placed.", converted: false })
  assert.equal(gridNote("The tail wheel (338, 769) floats.", view, { frame: "pixels", converted: true, measured: "2026-10-28" }),
    "The tail wheel (338, 769) floats.\n(Positions are on a 0-1000 grid of the picture, converted from the model's own frame (pixels), measured 2026-10-28; in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)")
  assert.equal(gridNote("At [338, 769].", view, { frame: "grid", swapped: true, converted: true, measured: "2026-10-28" }),
    "At [338, 769].\n(Positions are on a 0-1000 grid of the picture, converted from the model's own frame (0-1000, y before x), measured 2026-10-28; in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)")
  assert.equal(gridNote("At (338, 769).", view, { frame: "grid", converted: false, measured: "2026-10-28" }),
    "At (338, 769).\n(Positions are on a 0-1000 grid of the picture; in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)")
  assert.equal(gridNote("At (338, 769).", view, { frame: "unknown", converted: false, measured: "2026-10-28" }),
    "At (338, 769).\n(Positions were asked for on a 0-1000 grid of the picture, but this vision model's position frame could not be verified; if they are on that grid, in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)")
  assert.equal(gridNote("At (338, 769).", { ...view, region: { x: 0, y: 0, w: 400, h: 300 } }, { frame: "unknown", converted: false, measured: "2026-10-28" }),
    "At (338, 769).\n(Positions were asked for on a 0-1000 grid of the picture, but this vision model's position frame could not be verified.)")
})

test("one calibration serves concurrent shots, is reused from its file, and is measured again once it expires", async (t) => {
  const where = await place(t)
  const calls = []
  const answered = Promise.withResolvers()
  const ask = async (prompt, picture) => {
    calls.push({ prompt, picture })
    await answered.promise
    return "red (250, 700), blue (800, 200)"
  }
  const start = Date.parse("2026-10-28T10:00:00.000Z")
  const measure = (identity, at, more = {}) => measureFrame({ identity, size, ask, workspace: where.workspace, file: where.file, now: () => at, ...more })
  const both = Promise.all([measure("one", start), measure("one", start)])
  answered.resolve()
  const [first, second] = await both
  assert.equal(calls.length, 1, "two shots at once make one calibration call")
  assert.equal(first, second)
  assert.equal(calls[0].prompt, FRAME_QUESTION)
  assert.equal(FRAME_QUESTION, "Give the positions of the red disc's centre and the blue square's centre.\nGive any position as (x, y) on a 0-1000 grid of the picture: x across from its left edge, y down from its top, (500, 500) its centre.")
  assert.equal((await measure("one", start + 29 * DAY)).checkedAt, first.checkedAt)
  assert.equal(calls.length, 1, "reused within 30 days")
  assert.notEqual((await measure("one", start + 31 * DAY)).checkedAt, first.checkedAt)
  assert.equal(calls.length, 2, "measured again after 30 days")
  // A frame another process measured is read from the file.
  await recordFrame({ identity: "kept", frame: "pixels", kx: 1.28, ky: 0.8, cx: 0, cy: 0, swapped: false, width: 1280, height: 800, checkedAt: new Date(start).toISOString(), sample: "" }, where.file)
  assert.equal((await measure("kept", start + DAY)).frame, "pixels")
  assert.equal(calls.length, 2)
  // An unverified frame is tried again after a day, not a month.
  const failing = async () => { calls.push("failed"); throw new Error("timed out") }
  assert.equal((await measure("flaky", start, { ask: failing })).frame, "unknown")
  assert.equal((await measure("flaky", start + 23 * 60 * 60 * 1000, { ask: failing })).frame, "unknown")
  assert.equal(calls.length, 3)
  assert.equal((await measure("flaky", start + 25 * 60 * 60 * 1000)).frame, "grid")
  assert.equal(calls.length, 4)
  // A scaled frame belongs to its picture size: another size is measured again.
  const scaled = async () => { calls.push("scaled"); return "red (273, 431), blue (874, 123)" }
  const wide = { width: 1920, height: 1080 }
  assert.equal((await measureFrame({ identity: "resized", size: wide, ask: scaled, workspace: where.workspace, file: where.file })).frame, "scaled")
  assert.equal((await measureFrame({ identity: "resized", size: wide, ask: scaled, workspace: where.workspace, file: where.file })).frame, "scaled")
  assert.equal(calls.length, 5)
  await measureFrame({ identity: "resized", size, ask: scaled, workspace: where.workspace, file: where.file })
  assert.equal(calls.length, 6)
})

test("a vision helper's shot is described after one calibration on a picture of its size, its pixel positions read onto the grid", async (t) => {
  const where = await place(t)
  const shot = path.join(where.workspace, "shot.png")
  await writeFile(shot, encodePNG({ width: 1280, height: 800, data: Buffer.alloc(1280 * 800 * 3, 40) }))
  const registry = structuredClone(example)
  registry.providers.ollama.baseURL = "http://127.0.0.1:9/v1"
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  const filename = path.join(where.workspace, "workflow.json")
  await saveRegistry(filename, registry)
  const asked = []
  const transport = async (_url, init) => {
    const content = JSON.parse(init.body).messages.at(-1).content
    asked.push(content)
    const text = content[0].text === FRAME_QUESTION ? "red disc (320, 560), blue square (1024, 160)" : "The tail wheel (433, 615) floats above the floor."
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { headers: { "content-type": "application/json" } })
  }
  const describe = () => describeShot({ workspace: where.workspace, registry: filename, files: [shot], question: "Where is the tail wheel?", view, env: where.env, transport })
  const described = await describe()
  const measured = new Date().toISOString().slice(0, 10)
  assert.deepEqual(described, { visualReview: { status: "described", model: "ollama/eyes" }, positions: { frame: "pixels", converted: true, measured },
    description: `The tail wheel (338, 769) floats above the floor.\n(Positions are on a 0-1000 grid of the picture, converted from the model's own frame (pixels), measured ${measured}; in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)` })
  assert.equal(asked.length, 2)
  assert.equal(asked[0][0].text, FRAME_QUESTION)
  // The calibration picture is the shot's size: a red disc and a blue square on a light ground.
  const picture = decodePNG(Buffer.from(asked[0][1].image_url.url.replace(/^data:image\/png;base64,/, ""), "base64"))
  const color = (x, y) => [...picture.data.subarray((y * picture.width + x) * 4, (y * picture.width + x) * 4 + 3)]
  assert.deepEqual([picture.width, picture.height], [1280, 800])
  assert.deepEqual([color(320, 560), color(1024, 160), color(640, 400), color(1024, 560)], [[220, 30, 30], [30, 60, 220], [242, 242, 242], [242, 242, 242]])
  assert.equal(asked[1][0].text, "Where is the tail wheel?")
  assert.deepEqual(await readdir(path.join(where.workspace, ".nurel", "artifacts")), [])
  const kept = JSON.parse(await readFile(where.file, "utf8"))
  assert.deepEqual(Object.keys(kept), [visionIdentity(registry.providers.ollama, registry.providers.ollama.models.eyes)])
  assert.equal((await stat(where.file)).mode & 0o777, 0o600)
  // The next shot only asks its question.
  assert.equal((await describe()).description, described.description)
  assert.equal(asked.length, 3)
})

test("a serving model replacement invalidates the shot's measured position frame under the same API name", async (t) => {
  const where = await place(t)
  const shot = path.join(where.workspace, "shot.png")
  await writeFile(shot, encodePNG({ width: 1280, height: 800, data: Buffer.alloc(1280 * 800 * 3, 40) }))
  const registry = structuredClone(example)
  registry.providers.ollama.baseURL = "http://127.0.0.1:9/v1"
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true, served: { identity: "fixture-grid-weights" } }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  const filename = path.join(where.workspace, "workflow.json")
  await saveRegistry(filename, registry)
  const asked = []
  const transport = async (_url, init) => {
    const question = JSON.parse(init.body).messages.at(-1).content[0].text
    asked.push(question)
    const swapped = registry.providers.ollama.models.eyes.served.identity === "fixture-y-first-weights"
    const text = question === FRAME_QUESTION
      ? swapped ? "red disc (700, 250), blue square (200, 800)" : "red disc (250, 700), blue square (800, 200)"
      : swapped ? "The wheel is at (200, 600)." : "The wheel is at (600, 200)."
    return Response.json({ choices: [{ message: { content: text } }] })
  }
  const describe = () => describeShot({ workspace: where.workspace, registry: filename, files: [shot], question: "Where is the wheel?", view, env: where.env, transport })
  assert.match((await describe()).description, /The wheel is at \(600, 200\)/)
  registry.providers.ollama.models.eyes.served = { identity: "fixture-y-first-weights", replaced: "fixture-grid-weights" }
  await saveRegistry(filename, registry)
  const described = await describe()
  assert.equal(asked.filter((question) => question === FRAME_QUESTION).length, 2, "another model behind the same API name needs its own frame")
  assert.match(described.description, /The wheel is at \(600, 200\)/, "the new model's y-first answer must be read on the grid")
})

test("main's own model that cannot answer the calibration still describes the shot, its positions marked unverified", async (t) => {
  const where = await place(t)
  const shot = path.join(where.workspace, "shot.png")
  await writeFile(shot, encodePNG({ width: 400, height: 300, data: Buffer.alloc(400 * 300 * 3, 40) }))
  const registry = structuredClone(example)
  registry.providers.lan.baseURL = "http://127.0.0.1:9/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "glm", vision: true })
  const filename = path.join(where.workspace, "workflow.json")
  await saveRegistry(filename, registry)
  const asked = []
  const transport = async (_url, init) => {
    const content = JSON.parse(init.body).messages.at(-1).content
    asked.push(content[0].text)
    if (content[0].text === FRAME_QUESTION) throw new Error("socket hang up")
    return new Response(JSON.stringify({ choices: [{ message: { content: "A button at (500, 640)." } }] }), { headers: { "content-type": "application/json" } })
  }
  const described = await describeShot({ workspace: where.workspace, registry: filename, files: [shot], question: "Where is the button?", view: { width: 400, height: 300 }, env: where.env, transport })
  assert.deepEqual(asked, [FRAME_QUESTION, "Where is the button?"])
  assert.equal(described.description, "A button at (500, 640).\n(Positions were asked for on a 0-1000 grid of the picture, but this vision model's position frame could not be verified; if they are on that grid, in the 400×300 page, x × 0.4 and y × 0.3 give CSS pixels.)")
  assert.equal(described.positions.frame, "unknown")
  const kept = Object.values(JSON.parse(await readFile(where.file, "utf8")))
  assert.deepEqual([kept.length, kept[0].frame, kept[0].identity], [1, "unknown", visionIdentity(registry.providers.lan, registry.providers.lan.models.glm)])
  assert.match(kept[0].error, /socket hang up/)
})
