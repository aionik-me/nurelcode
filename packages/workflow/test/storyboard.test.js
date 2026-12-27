import { after, test } from "node:test"
import { execFileSync } from "node:child_process"
import { rename, symlink } from "node:fs/promises"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readBible, settledAll, superviseTake } from "../src/continuity.js"
import { findFFmpeg } from "../src/plugins/ffmpeg/install.js"
import { runImage } from "../src/plugins/image/run.js"
import { runVideo } from "../src/plugins/video/run.js"
import { runStoryboard, storySheet } from "../src/plugins/video/storyboard.js"
import { pluginState } from "../src/plugins/catalog.js"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { chooseTake, chooseUsed, listStoryboards, stillFile, parseSequence, parseShotAnswer, planStoryboard, readChoices, readStoryboard } from "../src/storyboard.js"
import { recordShot, saveFrames } from "../src/screenshots.js"
import { PNG, connectGateway } from "./fixtures/connect-media.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const noFFmpeg = async () => undefined
const real = await findFFmpeg().catch(() => undefined)

async function project(t) {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-storyboard-")))
  t.after(() => settledAll().then(() => rm(made, { recursive: true, force: true })))
  const file = path.join(made, "workflow.json")
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm"
  await mkdir(path.join(made, "project"))
  return { file, project: path.join(made, "project"), data }
}

// A registry with a gateway at url for this key, saved.
async function withGateway(made, url) {
  made.data.providers.connect = { kind: "nurel", baseURL: url, apiKeyEnv: "MEDIA_CONNECT_KEY", models: {} }
  await saveRegistry(made.file, validateRegistry(made.data))
  return made
}

const RACE = {
  plan: "crimson gate", story: "Kira races Vex through a flooded city and overtakes him at the gate.", style: "anime, neon noir, rain at night", size: "1280x720",
  cast: [{ name: "Kira", look: "short black hair, violet eyes, a scar over her left brow, magenta racing suit" }, { name: "Vex", look: "silver hair, cyan eyes, black suit with cyan lines" }],
  shots: [
    { number: 1, beat: "Kira and Vex side by side on the canal", cast: ["Kira", "Vex"], start: "Kira's magenta boat and Vex's black boat side by side, low over the water", camera: "tracking alongside", must_see: ["both boats side by side"], seconds: 6 },
    { number: 2, beat: "Kira overtakes Vex at the gate", cast: ["Kira", "Vex"], start: "Vex's black boat ahead, Kira's magenta boat behind on the left", end: "Kira's magenta boat ahead under the gate, Vex behind",
      camera: "static, wide", must_see: ["Vex ahead at the start", "Kira ahead at the end"], seconds: 8 },
  ],
}

// A time limit's timer never holds the process open, and nothing else here does while a test waits
// for one: under Node 22 the test, and every one after it, would be cancelled.
const hold = setInterval(() => {}, 1000)
after(() => clearInterval(hold))

test("only the selected guided shot is prepared, with timed beats and its existing first frame", async (t) => {
  const { project: workspace } = await project(t)
  await writeFile(path.join(workspace, "gate.png"), PNG)
  const motion = { file: "rough.mp4", control: "depth", start_seconds: 3, beats: [{ at: 0, action: "Vex leads" }, { at: 4.5, action: "Kira takes the lead" }] }
  const guided = { ...RACE.shots[1], motion, start_frame: "gate.png" }
  const options = (args) => runStoryboard({ workspace, args: { plan: RACE.plan, ...args } })
  const plan = (shot) => options({ action: "plan", ...RACE, shots: [RACE.shots[0], shot] })
  const board = await plan(guided)
  assert.equal(board.storyboard.guides.length, 1)
  const take = await options({ action: "prepare", number: 2 })
  assert.match(take.workflow_video_check.intent, /starting at 3s/)
  assert.equal(take.workflow_video_edit.source_video, motion.file)
  assert.equal(take.workflow_video_edit.control, "depth")
  await assert.rejects(plan({ ...guided, motion: { ...motion, control: "bad" } }), /layout or depth/)
  assert.equal(take.workflow_video_edit.start_seconds, 3)
  assert.equal(take.workflow_video_edit.seconds, 8)
  assert.equal(take.workflow_video_edit.previs, true)
  assert.deepEqual(take.workflow_video_edit.references, [{ image: "gate.png", frame_index: 0 }])
  assert.match(take.workflow_video_edit.prompt, /4.5s — Kira takes the lead/)
  await assert.rejects(runVideo({ workspace, directory: workspace, args: take.workflow_video_edit }), /motion guide/)
  await assert.rejects(options({ action: "prepare", number: 1 }), /motion guide/)
  const first = (await readStoryboard(workspace, RACE.plan)).shots[0]
  await plan({ ...guided, start_frame: undefined, motion: { ...motion, beats: [{ at: 2, action: "Kira passes earlier" }] } })
  assert.deepEqual((await readStoryboard(workspace, RACE.plan)).shots[0], first)
  const revised = (await options({ action: "prepare", number: 2 })).workflow_video_edit
  assert.match(revised.prompt, /2s — Kira passes earlier/)
  assert.deepEqual(revised.references, take.workflow_video_edit.references)
  for (const times of [[-1], [2, 2], [4, 3], [9], [NaN]]) {
    await assert.rejects(plan({ ...guided, motion: { ...motion, beats: times.map((at) => ({ at, action: "turn" })) } }), /advance in time/)
  }
  await assert.rejects(plan({ ...guided, seconds: 2.5 }), /whole number/)
  assert.deepEqual((await options({ action: "prepare", number: 2 })).workflow_video_edit, revised)
})

test("a storyboard is checked as it is planned, and a still stays while what it shows does not change", async (t) => {
  const { project: workspace } = await project(t)
  await assert.rejects(planStoryboard(workspace, { ...RACE, shots: [{ ...RACE.shots[0], cast: ["Mira"] }] }), /shot 1 names Mira, who is not in the cast; add them to cast with their look/)
  await assert.rejects(planStoryboard(workspace, { ...RACE, shots: [{ ...RACE.shots[0], must_see: [] }] }), /shot 1's must_see lists 1-6 things a viewer must see/)
  await assert.rejects(planStoryboard(workspace, { ...RACE, shots: [RACE.shots[0], { ...RACE.shots[1], number: 1 }] }), /Each shot has its own number/)
  await assert.rejects(planStoryboard(workspace, { ...RACE, story: undefined }), /story \(what happens, in a few sentences\) is missing/)
  const board = await planStoryboard(workspace, RACE)
  assert.deepEqual([board.plan, board.cast.map((member) => member.name), board.shots.map((shot) => [shot.number, shot.frames])], ["crimson gate", ["Kira", "Vex"], [[1, {}], [2, {}]]])
  // Stills drawn earlier: Kira's and shot 2's stay while their words do; Vex's new look makes his still and the frames showing him stale.
  const { updateStoryboard } = await import("../src/storyboard.js")
  await updateStoryboard(workspace, "crimson gate", (next) => {
    next.cast[0].still = "kira.png"
    next.cast[1].still = "vex.png"
    next.shots[1].frames = { start: "s2.png", end: "e2.png" }
    next.shots[1].drawn = { start: { at: 1 }, end: { at: 1 } }
  })
  const same = await planStoryboard(workspace, RACE)
  assert.deepEqual([same.cast.map((member) => member.still), same.shots[1].frames, Object.keys(same.shots[1].drawn)], [["kira.png", "vex.png"], { start: "s2.png", end: "e2.png" }, ["start", "end"]],
    "frames drawn here stay known as drawn, so a cast member drawn again redraws them")
  assert.equal((await readStoryboard(workspace, " crimson gate ")).plan, "crimson gate", "a plan is found by its name trimmed, as it was written")
  const changed = await planStoryboard(workspace, { ...RACE, cast: [RACE.cast[0], { ...RACE.cast[1], look: "bald, cyan visor" }] })
  assert.deepEqual([changed.cast.map((member) => member.still), changed.shots[1].frames], [["kira.png", undefined], {}])
})

test("draw draws the cast's stills first, then each shot's frames from them, a last frame as a change of its first; a model without reference pictures draws from words and says so", async (t) => {
  const made = await project(t)
  const served = await connectGateway({ roles: { image: ["painter"] }, images: { role: "@image", model: "painter", inputs: { references: { max: 4, image_max_bytes: 10485760 }, edit: true } } })
  t.after(() => served.close())
  await withGateway(made, served.url)
  const env = { MEDIA_CONNECT_KEY: served.key }
  const run = (args) => runStoryboard({ workspace: made.project, args, registry: made.file, env, context: { agent: "nurel" } })
  await assert.rejects(run({ action: "draw", plan: "crimson gate" }), /There is no storyboard for "crimson gate": write it first with action plan/)
  const planned = await run({ ...RACE, action: "plan" })
  assert.match(planned.next, /action draw/)
  const drawn = await run({ action: "draw", plan: "crimson gate" })
  assert.equal(drawn.failed, undefined)
  assert.match(drawn.how, /from the cast's stills \(the model takes up to 4 reference pictures\); last frames as a change of the first/)
  const draws = served.requests.filter((request) => request.path === "/v1/images/generations").map((request) => request.body)
  assert.equal(draws.length, 5, "two cast stills, two first frames and one last frame")
  const board = await readStoryboard(made.project, "crimson gate")
  // A still the gateway drew goes back as its asset (the fixture's nth image is asset n).
  const bytes = async (file) => ({ asset_id: `ast_${/#(\d+)$/.exec((await readFile(path.join(made.project, file))).toString("latin1"))[1].padStart(32, "0")}` })
  // The cast's stills: the subject alone, drawn from words.
  assert.ok(draws.slice(0, 2).every((body) => body.references === undefined && body.image === undefined && body.size === "1280x720"))
  assert.match(draws[0].prompt, /^anime, neon noir, rain at night\. A clean reference picture of (Kira|Vex): .* alone, whole and centred/)
  // A first frame gets its cast's stills, in order, and says to keep them.
  const first = draws.find((body) => /first frame of shot 2/.test(body.prompt))
  assert.deepEqual(first.references.images, [await bytes(board.cast[0].still), await bytes(board.cast[1].still)])
  assert.match(first.prompt, /Vex's black boat ahead, Kira's magenta boat behind on the left Kira: short black hair.*Camera: static, wide\. Keep Kira exactly as in reference picture 1, Vex exactly as in reference picture 2\./)
  // The last frame is the first one changed.
  const last = draws.at(-1)
  assert.deepEqual(last.image, await bytes(board.shots[1].frames.start))
  assert.match(last.prompt, /^The same picture, the same place, light and camera, and the same Kira, Vex; change only this: Kira's magenta boat ahead under the gate, Vex behind/)
  assert.ok(board.shots[1].frames.end.startsWith(".nurel/storyboards/crimson-gate-") && board.shots[1].frames.end.endsWith(".png"))
  assert.equal(board.shots[0].frames.end, undefined, "a shot that holds has no last frame")
  // Drawing again draws nothing that has a still; redraw with a change edits the one named and keeps the rest.
  assert.deepEqual((await run({ action: "draw", plan: "crimson gate" })).drawn, [])
  const lastBefore = await bytes(board.shots[1].frames.end)
  const again = await run({ action: "draw", plan: "crimson gate", redraw: [{ shot: 2, which: "end", change: "Vex's boat far behind, spray between them" }] })
  assert.deepEqual(again.drawn.map((line) => line.split(":")[0]), ["shot 2 end"])
  const redrawn = served.requests.filter((request) => request.path === "/v1/images/generations").at(-1).body
  assert.deepEqual(redrawn.image, lastBefore)
  assert.match(redrawn.prompt, /^The same picture; change only this: Vex's boat far behind, spray between them Keep Kira exactly as in reference picture 1/)
  // The frame it replaced is removed; every other still stays.
  const after = await readStoryboard(made.project, "crimson gate")
  assert.notEqual(after.shots[1].frames.end, board.shots[1].frames.end)
  await assert.rejects(readFile(path.join(made.project, board.shots[1].frames.end)), { code: "ENOENT" })
  assert.equal((await readdir(path.join(made.project, path.dirname(after.shots[1].frames.end)))).filter((name) => name.endsWith(".png")).length, 5)
  await assert.rejects(run({ action: "draw", plan: "crimson gate", redraw: [{ cast: "Mira" }] }), /redraw names Mira, who is not in the cast/)

  // An image model that publishes no capabilities draws from words alone, and the agent hears so.
  const plain = await project(t)
  const words = await connectGateway({ roles: { image: ["painter"] } })
  t.after(() => words.close())
  await withGateway(plain, words.url)
  const runPlain = (args) => runStoryboard({ workspace: plain.project, args, registry: plain.file, env: { MEDIA_CONNECT_KEY: words.key }, context: { agent: "nurel" } })
  await runPlain({ ...RACE, action: "plan" })
  const fromWords = await runPlain({ action: "draw", plan: "crimson gate" })
  assert.match(fromWords.how, /from words alone: this image model takes no reference pictures/)
  assert.ok(words.requests.filter((request) => request.path === "/v1/images/generations").every((request) => request.body.references === undefined && request.body.image === undefined))
  assert.equal(words.requests.filter((request) => request.path === "/v1/images/generations").length, 5, "its last frame drawn afresh, not as a change")
  // Frames of the cast drawn without their stills make the storyboard a draft, which cannot go to video.
  assert.match(fromWords.draft, /shot 1 first frame, shot 2 first frame, shot 2 last frame were drawn without every cast member.s still/)
  assert.match(fromWords.next, /^This storyboard is a draft: it cannot go to video/)
  assert.match((await runPlain({ action: "show", plan: "crimson gate" })).storyboard.draft, /a draft, which cannot go to video$/)
  await assert.rejects(runVideo({ workspace: plain.project, directory: plain.project, registry: plain.file, env: { MEDIA_CONNECT_KEY: words.key }, ffmpeg: noFFmpeg, args: { prompt: "x", shot: { plan: "crimson gate", number: 2, camera: "static" } } }),
    /Not made: the storyboard of "crimson gate" is a draft, which cannot go to video: .*drawn without every cast member/)
  assert.equal(drawn.draft, undefined, "drawn from the stills, it is no draft")
  // workflow_image refuses pictures to a model that does not take them, before drawing anything.
  await writeFile(path.join(plain.project, "kira.png"), PNG)
  await assert.rejects(runImage({ workspace: plain.project, directory: plain.project, registry: plain.file, env: { MEDIA_CONNECT_KEY: words.key }, args: { prompt: "Kira waving", references: ["kira.png"] } }),
    /Not drawn: Nurel Connect's @image on media fixture.* takes no reference pictures/)
})

test("a draw states its count first and past most is refused before drawing; a refusal for want of credit or the draw's time limit stops what is left", async (t) => {
  const made = await project(t)
  const served = await connectGateway({ roles: { image: ["painter"] }, images: { role: "@image", model: "painter", inputs: { references: { max: 4, image_max_bytes: 10485760 }, edit: true } } })
  t.after(() => served.close())
  await withGateway(made, served.url)
  const titles = []
  const run = (args, options = {}) => runStoryboard({ workspace: made.project, args, registry: made.file, env: { MEDIA_CONNECT_KEY: served.key }, context: { agent: "nurel", metadata: (item) => titles.push(item.title) }, ...options })
  const draws = () => served.requests.filter((request) => request.path === "/v1/images/generations").length
  await run({ ...RACE, action: "plan" })
  await assert.rejects(run({ action: "draw", plan: "crimson gate", most: 4 }), /^Error: Not drawn: this draw needs 5 stills \(2 cast stills and 3 frames, each billed\), more than the 4 one call draws\. .*most: 5/)
  assert.equal(draws(), 0, "nothing was drawn")
  await run({ action: "draw", plan: "crimson gate" })
  assert.match(titles[0], /^Storyboard: drawing 5 stills \(2 of the cast\)/)
  // Kira is in both shots: drawing her again draws her still and every frame drawn of her.
  await assert.rejects(run({ action: "draw", plan: "crimson gate", redraw: [{ cast: "Kira" }], most: 3 }), /needs 4 stills \(1 cast still and 3 frames/)
  assert.equal(draws(), 5)
  const redraw = [{ shot: 1 }, { shot: 2 }]
  // The two first frames are asked at once; once one is refused for want of credit, the last frame is never asked.
  const asked = []
  const refusing = async (url, init) => {
    if (!String(url).endsWith("/images/generations")) return fetch(url, init)
    asked.push(JSON.parse(init.body).prompt)
    return Response.json({ error: { code: "insufficient_credit", message: "this key has no credit left" } }, { status: 402 })
  }
  const refused = await run({ action: "draw", plan: "crimson gate", redraw }, { transport: refusing })
  assert.equal(asked.length, 2)
  assert.match(refused.stopped, /^the image service refused shot [12] start \(402\), so nothing more was asked of it\.$/)
  assert.deepEqual([refused.drawn, refused.failed.at(-1)], [[], `shot 2 end: not drawn, as ${refused.stopped}`])
  assert.match(refused.next, /^The draw stopped/)
  // Past the draw's time limit, what is drawing stops and nothing more starts.
  const slow = []
  const waiting = async (url, init) => {
    if (!String(url).endsWith("/images/generations")) return fetch(url, init)
    slow.push(true)
    return new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
  }
  const late = await run({ action: "draw", plan: "crimson gate", redraw }, { transport: waiting, deadline: Date.now() + 300 })
  assert.equal(slow.length, 2)
  assert.equal(late.stopped, "its time limit passed.")
  assert.equal(late.failed.at(-1), "shot 2 end: not drawn, as its time limit passed.")
})

test("a shot planned away while its first frame is drawn is skipped, not drawn: the draw resolves and says so", async (t) => {
  const made = await project(t)
  const served = await connectGateway({ roles: { image: ["painter"] }, images: { role: "@image", model: "painter", inputs: { references: { max: 4, image_max_bytes: 10485760 }, edit: true } } })
  t.after(() => served.close())
  await withGateway(made, served.url)
  const run = (args, options = {}) => runStoryboard({ workspace: made.project, args, registry: made.file, env: { MEDIA_CONNECT_KEY: served.key }, context: { agent: "nurel" }, ...options })
  await run({ ...RACE, action: "plan" })
  await run({ action: "draw", plan: "crimson gate" })
  // Shot 2's frames are drawn again; while its first frame draws, the user plans the film with shot 1 alone.
  const replanning = async (url, init) => {
    if (String(url).endsWith("/images/generations") && /first frame of shot 2/.test(JSON.parse(init.body).prompt)) await planStoryboard(made.project, { ...RACE, shots: [RACE.shots[0]] })
    return fetch(url, init)
  }
  const before = served.requests.filter((request) => request.path === "/v1/images/generations").length
  const drawn = await run({ action: "draw", plan: "crimson gate", redraw: [{ shot: 2 }] }, { transport: replanning })
  assert.deepEqual(drawn.failed, ["shot 2 end: not drawn, as the shot was planned away meanwhile"])
  assert.equal(served.requests.filter((request) => request.path === "/v1/images/generations").length, before + 1, "only shot 2's first frame was drawn")
  assert.deepEqual((await readStoryboard(made.project, "crimson gate")).shots.map((shot) => shot.number), [1])
})

test("workflow_image passes references and an edit source to an @image that takes them", async (t) => {
  const made = await project(t)
  const served = await connectGateway({ roles: { image: ["painter"] }, images: { role: "@image", model: "painter", inputs: { references: { max: 1 }, edit: true } } })
  t.after(() => served.close())
  await withGateway(made, served.url)
  await writeFile(path.join(made.project, "kira.png"), PNG)
  const env = { MEDIA_CONNECT_KEY: served.key }
  await runImage({ workspace: made.project, directory: made.project, registry: made.file, env, args: { prompt: "Kira waving on a pier", references: ["kira.png"], edit: "kira.png" } })
  const body = served.requests.find((request) => request.path === "/v1/images/generations").body
  assert.deepEqual([body.references, body.image], [{ images: [PNG.toString("base64")] }, PNG.toString("base64")])
  await assert.rejects(runImage({ workspace: made.project, directory: made.project, registry: made.file, env, args: { prompt: "x", references: ["kira.png", "kira.png"] } }), /takes at most 1 reference pictures/)
})

test("review asks each shot's frames for its must-see things and its cast's likeness, names what fails, and tells the story back from the sheet", async (t) => {
  const made = await project(t)
  const { updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(made.project, RACE)
  for (const name of ["kira.png", "vex.png", "s1.png", "s2.png", "e2.png"]) await writeFile(path.join(made.project, name), PNG)
  await updateStoryboard(made.project, "crimson gate", (next) => {
    next.cast[0].still = "kira.png"
    next.cast[1].still = "vex.png"
    next.shots[0].frames = { start: "s1.png" }
    next.shots[1].frames = { start: "s2.png", end: "e2.png" }
  })
  await saveRegistry(made.file, validateRegistry(made.data))
  const asked = []
  const reader = { model: "nurel/vision", ask: async (question, pictures) => {
    asked.push({ question, pictures })
    if (/^Picture 1 is the first frame of shot 1\b.*\n.*\nAnswer only/.test(question)) return "SEE 1: yes - both boats level"
    if (/^Picture 1 is the first frame of shot 2\b.*\n.*\nAnswer only/.test(question)) return "SEE 1: Vex ahead at the start? yes, the black boat leads\n**SEE 2:** no - Vex is still ahead in the last frame"
    if (/shot 2 .*\nFind Kira .*: short black hair\?/.test(question)) return "Looking at her: LOOK: no - long wavy hair"
    if (/: a scar over her left brow\?/.test(question)) return "LOOK: not visible"
    return "LOOK: yes"
  } }
  const result = await runStoryboard({ workspace: made.project, args: { action: "review", plan: "crimson gate" }, registry: made.file, context: { agent: "nurel" }, reader, ffmpeg: noFFmpeg })
  // Each shot's must-see things in one question; each cast feature in its own, shown that member's still only.
  const shot2 = asked.filter((item) => /shot 2\b/.test(item.question))
  assert.equal(shot2.length, 1 + 4 + 3, "its must-see question, Kira's four features and Vex's three")
  assert.deepEqual(shot2[0].pictures, ["s2.png", "e2.png"])
  assert.match(shot2[0].question, /^Picture 1 is the first frame of shot 2 of a storyboard; picture 2 is its last frame\.\n.*\n.*\nSEE 1: Vex ahead at the start\?\nSEE 2: Kira ahead at the end\?$/)
  const eyes = shot2.find((item) => /violet eyes\?/.test(item.question))
  assert.deepEqual(eyes.pictures, ["s2.png", "e2.png", "kira.png"])
  assert.match(eyes.question, /the last picture is the reference picture of Kira\.\nFind Kira in the frames\. Does Kira there have this feature of the reference: violet eyes\?/)
  assert.deepEqual(result.shots, ["shot 1 (Kira and Vex side by side on the canal): every must-see thing is there and the cast match their stills",
    "shot 2 (Kira overtakes Vex at the gate): not seen: Kira ahead at the end (Vex is still ahead in the last frame); Kira does not match their still: short black hair: long wavy hair"])
  assert.match(result.sheet, /^Not shown: NurelCode's FFmpeg puts the storyboard on one sheet/)
  assert.match(result.next, /^Redraw what fails/)
  const board = await readStoryboard(made.project, "crimson gate")
  assert.deepEqual(board.shots[1].review.see.map((item) => item.ok), ["yes", "no"])
  // Drawing a frame again clears its shot's review.
  const { overviewForTest } = { overviewForTest: (await runStoryboard({ workspace: made.project, args: { action: "show", plan: "crimson gate" } })).storyboard }
  assert.match(overviewForTest.shots[1], /fails: not seen: Kira ahead at the end/)
})

test("a review states its question count first, is refused past most, and a refusal for want of credit or its time limit stops the questions left", async (t) => {
  const made = await project(t)
  const { updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(made.project, RACE)
  for (const name of ["kira.png", "vex.png", "s1.png", "s2.png", "e2.png"]) await writeFile(path.join(made.project, name), PNG)
  await updateStoryboard(made.project, "crimson gate", (next) => {
    next.cast[0].still = "kira.png"
    next.cast[1].still = "vex.png"
    next.shots[0].frames = { start: "s1.png" }
    next.shots[1].frames = { start: "s2.png", end: "e2.png" }
  })
  await saveRegistry(made.file, validateRegistry(made.data))
  const titles = []
  const asked = []
  const review = (reader, extra = {}, options = {}) => runStoryboard({ workspace: made.project, args: { action: "review", plan: "crimson gate", ...extra }, registry: made.file,
    context: { agent: "nurel", metadata: (item) => titles.push(item.title) }, reader, ffmpeg: noFFmpeg, ...options })
  const counting = { model: "nurel/vision", ask: async (question) => {
    asked.push(question)
    return "LOOK: yes"
  } }
  // Two shots, each one must-see question and Kira's four features and Vex's three: 16 questions.
  await assert.rejects(review(counting, { most: 15 }), /^Error: Not reviewed: this review asks the vision model 16 questions \(one per shot and one per look feature of its cast, each billed\), more than the 15 one call asks\. .*most: 16\.$/)
  assert.equal(asked.length, 0, "nothing was asked")
  await review(counting)
  assert.equal(asked.length, 16)
  assert.match(titles.at(-2), /^Storyboard: checking 2 shots with nurel\/vision, 16 questions$/)
  // The first two questions are asked at once; once one is refused for want of credit, nothing more is asked.
  const refusing = { model: "nurel/vision", ask: async (question) => {
    asked.push(question)
    throw Object.assign(new Error("this key has no credit left"), { status: 402 })
  } }
  asked.length = 0
  const refused = await review(refusing)
  assert.equal(asked.length, 2)
  assert.match(refused.stopped, /^the vision model refused shot 1 \(402\), so nothing more was asked of it\.$/)
  assert.match(refused.shots[1], /^shot 2 .*: not checked \(not asked, as the vision model refused/)
  assert.match(refused.sheet, /^Not shown: the review stopped/)
  assert.match(refused.next, /^The review stopped/)
  // Past the review's time limit, what is being asked stops and nothing more starts.
  asked.length = 0
  const waiting = { model: "nurel/vision", ask: (question, pictures, transport, signal) => {
    asked.push(question)
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  } }
  const late = await review(waiting, {}, { deadline: Date.now() + 300 })
  assert.equal(asked.length, 2)
  assert.equal(late.stopped, "its time limit passed.")
})

test("the storyboard sheet puts each shot's first and last frames in a row", { skip: !real && "NurelCode's FFmpeg is not set up here" }, async (t) => {
  const made = await project(t)
  const frame = async (name, color) => {
    const { ffmpeg } = await import("../src/plugins/ffmpeg/run.js")
    await ffmpeg(real, ["-f", "lavfi", "-i", `color=c=${color}:s=640x360:d=1`, "-frames:v", "1", "-y", path.join(made.project, name)], { cwd: made.project, timeoutMs: 60000 })
  }
  await frame("s1.png", "red")
  await frame("s2.png", "green")
  await frame("e2.png", "blue")
  const board = { plan: "x", shots: [{ number: 1, frames: { start: "s1.png" } }, { number: 2, frames: { start: "s2.png", end: "e2.png" } }] }
  const sheet = await storySheet({ directory: made.project, board })
  assert.ok(sheet.picture, sheet.error)
  const { probe } = await import("../src/plugins/ffmpeg/run.js")
  await writeFile(path.join(made.project, "sheet.png"), sheet.picture)
  const read = await probe(real, path.join(made.project, "sheet.png"))
  assert.deepEqual([read.video?.width, read.video?.height], [960, 540], "two cells across, a row per shot")
})

test("a shot's answers and the storyboard's telling are read line by line", () => {
  const shot = { must_see: ["the gate is lit", "Kira ahead"] }
  assert.deepEqual(parseShotAnswer("- SEE 1: Yes, magenta and cyan\nSEE 2 : not visible\nLOOK Kira's boat 1: no - a ferry shape\nLOOK Kira's boat 2: yes", shot, [{ name: "Kira's boat", look: "a razor-thin hydrofoil, magenta" }]),
    { see: [{ item: "the gate is lit", ok: "yes", note: "magenta and cyan" }, { item: "Kira ahead", ok: "absent", note: "" }], match: [{ name: "Kira's boat", ok: "no", note: "a razor-thin hydrofoil: a ferry shape" }] })
  assert.deepEqual(parseShotAnswer("LOOK Kira 1: not visible", shot, [{ name: "Kira", look: "short hair, violet eyes" }]).match[0].ok, "absent", "nobody seen is not a mismatch")
  assert.deepEqual(parseShotAnswer("LOOK Kira 1: yes\nLOOK Kira 2: no, too small to see eye colour", shot, [{ name: "Kira", look: "short hair, violet eyes" }]).match[0].ok, "yes", "a feature too small to tell is not a mismatch")
  assert.deepEqual(parseShotAnswer("nothing useful", shot, []).see.map((item) => item.ok), ["unanswered", "unanswered"])
  assert.deepEqual(parseSequence("SHOT 1: two boats race\n**SHOT 2:** the pink boat passes\nBREAKS:\n- shot 2: Kira's hair is long\n* shot 3: the rival's boat is gone"),
    { narration: ["SHOT 1: two boats race", "SHOT 2: the pink boat passes"], breaks: ["shot 2: Kira's hair is long", "shot 3: the rival's boat is gone"] })
  assert.deepEqual(parseSequence("SHOT 1: x\nBREAKS: none").breaks, [])
  assert.deepEqual(parseSequence("SHOT 1: x\nBREAKS:\n- None").breaks, [])
  // A line that only repeats the question does not count; the one that answers does.
  assert.deepEqual(parseShotAnswer("SEE 1: the gate is lit?\nSEE 1: no - dark\nSEE 2: yes", shot, []).see.map((item) => item.ok), ["no", "yes"])
  assert.equal(parseShotAnswer("LOOK Vex: Kira 1: yes", shot, [{ name: "Vex: Kira", look: "tall" }]).match[0].ok, "yes", "a name with a colon")
})

test("workflow_video starts a storyboard shot from its frames, pins its last frame only on an engine in the order that pins, and keeps the pictures a take is given", async (t) => {
  const made = await project(t)
  const LTX = { model: "ltx-2.5", role: "@video", engine: "up", seconds: { min: 0.71, max: 6.7, fps: 24, auto: true }, inputs: { first_frame: true, last_frame: false, references: null }, presets: {}, loras: [] }
  const H3 = { model: "fasth3", role: "@video", engine: "up", seconds: { min: 5.17, max: 14.38, fps: 24, auto: false, default: "5.17" }, inputs: { first_frame: true, last_frame: true, references: { images: 9 } }, presets: {}, loras: [] }
  const served = await connectGateway({ roles: {}, capabilities: [LTX, H3] })
  t.after(() => served.close())
  served.order = ["fasth3", "ltx-2.5"]
  await withGateway(made, served.url)
  const env = { ...process.env, MEDIA_CONNECT_KEY: served.key }
  await pluginState("video", { registry: made.file, env })
  const { updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(made.project, RACE)
  await writeFile(path.join(made.project, "s2.png"), Buffer.concat([PNG, Buffer.from("start")]))
  await writeFile(path.join(made.project, "e2.png"), Buffer.concat([PNG, Buffer.from("end")]))
  await updateStoryboard(made.project, "crimson gate", (next) => { next.shots[1].frames = { start: "s2.png", end: "e2.png" } })
  const make = (args) => runVideo({ workspace: made.project, directory: made.project, registry: made.file, env, ffmpeg: noFFmpeg, find: async () => undefined, browser: async () => undefined, delayMs: 10, args })
  const posts = () => served.requests.filter((request) => request.method === "POST" && request.path === "/v1/videos")
  const take = await make({ prompt: "Kira overtakes Vex under the gate", shot: { plan: "crimson gate", number: 2, camera: "static, wide" } })
  assert.match(posts()[0].body.prompt, /neon noir.*Kira: short black hair.*Vex: silver hair/)
  assert.deepEqual([posts()[0].body.input_reference, posts()[0].body.last_frame, posts()[0].body.seconds],
    [Buffer.concat([PNG, Buffer.from("start")]).toString("base64"), Buffer.concat([PNG, Buffer.from("end")]).toString("base64"), "8"])
  assert.equal(take.storyboard, "Started from shot 2's storyboard first frame (s2.png) and pinned to its last frame (e2.png).")
  // An order with no engine that pins: the first frame only, and why.
  served.order = ["ltx-2.5"]
  await pluginState("video", { registry: made.file, env })
  const loose = await make({ prompt: "Kira overtakes Vex", shot: { plan: "crimson gate", number: 2, camera: "static, wide" } })
  assert.deepEqual([posts()[1].body.last_frame, Boolean(posts()[1].body.input_reference)], [undefined, true])
  assert.match(loose.storyboard, /Its last frame was not used: no engine in @video's order pins one/)
  // Pictures the take is given win; a shot not drawn yet, or not in the storyboard, says so.
  await writeFile(path.join(made.project, "own.png"), PNG)
  const own = await make({ prompt: "x", input_reference: "own.png", shot: { plan: "crimson gate", number: 2, camera: "static" } })
  assert.match(own.storyboard, /uses the pictures it was given/)
  assert.equal(posts()[2].body.input_reference, PNG.toString("base64"))
  assert.match((await make({ prompt: "x", shot: { plan: "crimson gate", number: 1, camera: "static" } })).storyboard, /storyboard frames are not drawn yet/)
  assert.match((await make({ prompt: "x", shot: { plan: "crimson gate", number: 7, camera: "static" } })).storyboard, /Shot 7 is not in the storyboard of "crimson gate"/)
  assert.equal((await make({ prompt: "x", shot: { plan: "another film", number: 1, camera: "static" } })).storyboard, undefined)
})

test("the continuity supervisor checks a storyboard shot against its cast's stills and its must-see list", async (t) => {
  const made = await project(t)
  const { updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(made.project, RACE)
  await writeFile(path.join(made.project, "kira.png"), PNG)
  await updateStoryboard(made.project, "crimson gate", (next) => { next.cast[0].still = "kira.png" })
  const asked = []
  const reader = { model: "nurel/vision", ask: async (question, pictures) => {
    asked.push({ question, pictures })
    if (/^This is a sheet of one video's frames/.test(question)) return "SEE 1: yes - the black boat leads\nSEE 2: no - a pink ferry drives away; Vex is a speck ahead"
    return '{"subjects":[],"look":"night rain","ends":"a boat under the gate"}'
  } }
  const shot = { id: "view-9-abcdef12", at: Date.now(), kind: "video", file: "takes/t.mp4", frames: [{ name: "view-9-abcdef12.png" }, { name: "view-9-abcdef12-2.png" }], sheetTimes: [0.5, 1],
    prompt: "Kira overtakes Vex", plan: { plan: "crimson gate", number: 2, camera: "static, wide" } }
  await superviseTake({ workspace: made.project, shot, session: "ses_main", reader })
  const review = asked.find((item) => /continuity supervisor/.test(item.question))
  assert.deepEqual(review.pictures, [".nurel/screenshots/view-9-abcdef12.png", ".nurel/screenshots/view-9-abcdef12-2.png", "kira.png"], "Kira's still, not an earlier take's frame; Vex has none")
  assert.match(review.question, /references? of the film's cast, as its storyboard drew them: Kira, in that order\./)
  assert.match(review.question, /In the story, this shot is: "Kira overtakes Vex at the gate"\./)
  assert.match(review.question, /subjects: Kira: short black hair.*; Vex: silver hair/)
  const bible = await readBible(made.project, "crimson gate")
  assert.deepEqual(bible.findings.map((finding) => [finding.kind, finding.severity]), [["story", "major"]])
  assert.match(bible.findings[0].what, /^It does not show what shot 2's beat needs: Kira ahead at the end \(seen: a pink ferry drives away; Vex is a speck ahead\)\.$/)
})

test("@image is found in the gateway's image capabilities alone, a render past its wait is waited on with the same key, and a job cut off is asked for again with its key", async (t) => {
  const made = await project(t)
  const served = await connectGateway({ roles: {}, pending: 2, images: { role: "@image", model: "qwen-image-edit", inputs: { references: { images: 3 }, edit: true } } })
  t.after(() => served.close())
  await withGateway(made, served.url)
  const env = { MEDIA_CONNECT_KEY: served.key }
  assert.deepEqual((await pluginState("image", { registry: made.file, env })).state, "ready", "listed by its capabilities, not the connect document")
  await writeFile(path.join(made.project, "kira.png"), PNG)
  const drawn = await runImage({ workspace: made.project, directory: made.project, registry: made.file, env, args: { prompt: "Kira on a pier", references: ["kira.png"] } })
  assert.match(drawn.drawnBy, /@image .*qwen-image-edit/)
  const posts = served.requests.filter((request) => request.path === "/v1/images/generations")
  assert.equal(posts.length, 1, "a 504 image_pending is polled by its job id, never sent again")
  assert.deepEqual(served.requests.filter((request) => request.path.startsWith("/v1/images/img_")).map((request) => request.path), ["/v1/images/img_1", "/v1/images/img_1", "/v1/images/img_1/content"])
  // Collected, the same request again is a new image with a new key.
  await runImage({ workspace: made.project, directory: made.project, registry: made.file, env, args: { prompt: "Kira on a pier", references: ["kira.png"] } })
  const again = served.requests.filter((request) => request.path === "/v1/images/generations")
  assert.ok(posts[0].idempotency && again.at(-1).idempotency !== posts[0].idempotency, "collected, the same request is a new image with a new key")
  // A job whose process ended before it was collected keeps its key: asked again, it is the same job.
  const { jobKey, requestHash } = await import("../src/media-journal.js")
  const hash = requestHash("videos", { prompt: "x" })
  const first = await jobKey(made.project, hash)
  assert.deepEqual(await jobKey(made.project, hash), { key: first.key, resumed: true })
})

test("a box of a picture is redrawn with the gateway's masked edit while it offers one, and an image it drew is sent as its asset, again as bytes once that is gone", async (t) => {
  const made = await project(t)
  const masked = { role: "@image", model: "qwen-image-edit", inputs: { references: { images: 2 }, edit: true }, workflows: { data: [{ name: "masked-edit", status: "experimental" }] } }
  const served = await connectGateway({ roles: {}, images: masked })
  t.after(() => served.close())
  await withGateway(made, served.url)
  const env = { MEDIA_CONNECT_KEY: served.key }
  const run = (args) => runImage({ workspace: made.project, directory: made.project, registry: made.file, env, args })
  const posts = () => served.requests.filter((request) => request.path === "/v1/images/generations").map((request) => request.body)
  // A picture the gateway drew, then a box of it redrawn: sent as its asset, with the box.
  await run({ prompt: "a red rowing boat on a lake", output: "boat.png" })
  await run({ prompt: "make the boat bright green", edit: "boat.png", region: { x: 400, y: 300, width: 320, height: 200 }, output: "green.png" })
  assert.deepEqual(posts()[1], { model: "@image", prompt: "make the boat bright green", workflow: "masked-edit", inputs: { image: { asset_id: `ast_${"1".padStart(32, "0")}` }, target: { box: { x: 400, y: 300, w: 320, h: 200 } } },
    n: 1, response_format: "b64_json" })
  // The asset gone, the same request goes once more with the picture's bytes.
  served.assets.clear()
  await run({ prompt: "make the boat blue", edit: "boat.png", region: { x: 400, y: 300, width: 320, height: 200 } })
  assert.equal(typeof posts().at(-1).inputs.image, "string", "sent as bytes after asset_expired")
  await assert.rejects(run({ prompt: "x", edit: "boat.png", references: ["boat.png"], region: { x: 0, y: 0, width: 1, height: 1 } }), /region redraws a box of the picture given as edit, with no references/)
  // Masked edit listed as unavailable is not offered.
  const off = await project(t)
  const closed = await connectGateway({ roles: {}, images: { ...masked, workflows: { data: [{ name: "masked-edit", status: "unavailable" }] } } })
  t.after(() => closed.close())
  await withGateway(off, closed.url)
  await writeFile(path.join(off.project, "boat.png"), PNG)
  await assert.rejects(runImage({ workspace: off.project, directory: off.project, registry: off.file, env: { MEDIA_CONNECT_KEY: closed.key }, args: { prompt: "x", edit: "boat.png", region: { x: 0, y: 0, width: 1, height: 1 } } }),
    /offers no masked edit now/)
})

test("a job's status line says its phase and what a queued job waits for", async () => {
  const { status } = await import("../src/plugins/connect.js")
  assert.equal(status({ status: "in_progress", phase: "verifying_card", progress: 0.4, eta_seconds: 20 }), "in_progress verifying card 40% (about 20 s left)")
  assert.equal(status({ status: "queued", queue_position: 2, waiting_for: "card_check" }), "queued (2nd in line, waiting for the card's checks after a mesh)")
  assert.equal(status({ status: "in_progress", progress: 50 }), "in_progress 50%", "a video's percentage stays one")
  assert.equal(status({ status: "completed", phase: null }), "completed")
})

const boardPlan = (plan) => ({ plan, story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "Start", start: "A pier", camera: "static", must_see: ["the pier"] }, { beat: "End", start: "A boat", camera: "static", must_see: ["the boat"] }] })

test("listStoryboards lists only storyboards: never a choices sidecar, a temporary file or JSON of another shape", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-boards-")))
  removeLast(t, workspace)
  assert.deepEqual(await listStoryboards(workspace), [], "none while there is no folder")
  await planStoryboard(workspace, boardPlan("Harbor"))
  await planStoryboard(workspace, boardPlan("Night run"))
  const folder = path.join(workspace, ".nurel", "storyboards")
  const harbor = (await readdir(folder)).find((name) => name.startsWith("harbor-") && name.endsWith(".json"))
  await writeFile(path.join(folder, harbor.replace(".json", ".choices.json")), JSON.stringify({ version: 1, plan: "Harbor", shots: {}, cast: [] }))
  await writeFile(path.join(folder, "other.json"), JSON.stringify({ version: 2, plan: "Other", cast: [], shots: [] }))
  await writeFile(path.join(folder, "shapeless.json"), JSON.stringify({ version: 1, plan: "Shapeless" }))
  await writeFile(path.join(folder, "broken.json"), "{")
  // A storyboard copied under another plan's name is not that plan's.
  await writeFile(path.join(folder, "copied.json"), await readFile(path.join(folder, harbor)))
  assert.deepEqual((await listStoryboards(workspace)).map((board) => board.plan).sort(), ["Harbor", "Night run"])
})

test("a take is chosen for its own shot of its own plan only, kept beside the storyboard, and two choices at once both stay", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-choices-")))
  removeLast(t, workspace)
  const take = async (fields) => {
    const saved = await saveFrames(workspace, [Buffer.from("png")])
    return (await recordShot(workspace, path.basename(saved.files[0], ".png"), { source: "video", agent: "nurel", kind: "video", ...fields })).id
  }
  const one = await take({ plan: { plan: "Harbor", number: 1, camera: "static" } })
  const two = await take({ plan: { plan: "Harbor", number: 2, camera: "static" } })
  const test = await take({ plan: { plan: "Harbor", number: 2, camera: "static" }, purpose: "test" })
  const image = await take({ kind: "image", plan: { plan: "Harbor", number: 1 } })
  const legacy = await take({ plan: { plan: "Harbor", number: 1, camera: "static" }, file: "videos/test-film.mp4" })
  assert.deepEqual((await readChoices(workspace, "Harbor")).shots, {}, "none chosen yet")
  await assert.rejects(chooseTake(workspace, "Harbor", 2, one), /not shot 2 of "Harbor"/)
  await assert.rejects(chooseTake(workspace, "Night run", 1, one), /not shot 1 of "Night run"/)
  await assert.rejects(chooseTake(workspace, "Harbor", 2, test), /test cut, not a take/)
  await assert.rejects(chooseTake(workspace, "Harbor", 1, image), /no such take/)
  await assert.rejects(chooseTake(workspace, "Harbor", 1, legacy), /test cut, not a take/, "a test-*.mp4 from before purposes is a test cut too")
  await assert.rejects(chooseTake(workspace, "Harbor", 1, "../escape"), /names a plan, a shot number/)
  await assert.rejects(chooseTake(workspace, "Harbor", 0, one), /names a plan, a shot number/)
  // Both at once, each under the sidecar's lock: neither is lost.
  await Promise.all([chooseTake(workspace, "Harbor", 1, one), chooseTake(workspace, " Harbor ", 2, two)])
  const choices = await readChoices(workspace, "Harbor")
  assert.deepEqual(Object.fromEntries(Object.entries(choices.shots).map(([number, choice]) => [number, choice.id])), { 1: one, 2: two })
  assert.ok(Object.values(choices.shots).every((choice) => Number.isFinite(choice.at)))
  const names = await readdir(path.join(workspace, ".nurel", "storyboards"))
  assert.ok(names.some((name) => /^harbor-[0-9a-f]{8}\.choices\.json$/.test(name)), names.join(", "))
  assert.ok(!names.some((name) => name.endsWith(".tmp")), "written through a temporary file, renamed")
  assert.deepEqual(await listStoryboards(workspace), [], "a sidecar alone is no storyboard")
})

test("a final cut's takes become their shots' choices where none was made, and a choice already made stays", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-used-")))
  removeLast(t, workspace)
  const take = async (fields) => {
    const saved = await saveFrames(workspace, [Buffer.from("png")])
    return (await recordShot(workspace, path.basename(saved.files[0], ".png"), { source: "video", agent: "nurel", kind: "video", ...fields })).id
  }
  const oneA = await take({ plan: { plan: "Harbor", number: 1 } })
  const oneB = await take({ plan: { plan: "Harbor", number: 1 } })
  const two = await take({ plan: { plan: "Harbor", number: 2 } })
  const loose = await take({})
  const test = await take({ plan: { plan: "Harbor", number: 3 }, purpose: "test" })
  await chooseTake(workspace, "Harbor", 1, oneA)
  assert.equal(await chooseUsed(workspace, [oneB, two, two, loose, test, "view-1-deadbeef"]), 1)
  const shots = (await readChoices(workspace, "Harbor")).shots
  assert.deepEqual(Object.fromEntries(Object.entries(shots).map(([number, choice]) => [number, choice.id])), { 1: oneA, 2: two }, "the user's choice for shot 1 stays")
  assert.deepEqual([shots[1].auto, shots[2].auto], [undefined, true], "only the cut's record is automatic")
  // The user's Choose overwrites an automatic record and clears auto; a later cut keeps it.
  await chooseTake(workspace, "Harbor", 2, two)
  assert.equal((await readChoices(workspace, "Harbor")).shots[2].auto, undefined)
  // A choice naming a take that is gone counts as none: the cut's take is recorded.
  const folder = path.join(workspace, ".nurel", "storyboards")
  const file = path.join(folder, (await readdir(folder)).find((name) => name.endsWith(".choices.json")))
  const sidecar = JSON.parse(await readFile(file, "utf8"))
  sidecar.shots[1] = { id: "view-1-0badf00d", at: Date.now() }
  await writeFile(file, JSON.stringify(sidecar))
  assert.equal(await chooseUsed(workspace, [oneB]), 1)
  assert.deepEqual((await readChoices(workspace, "Harbor")).shots[1], { ...(await readChoices(workspace, "Harbor")).shots[1], id: oneB, auto: true })
})

test("a storyboard whose shot numbers repeat is not listed", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-dup-shots-")))
  removeLast(t, workspace)
  await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [], shots: [1, 2].map((n) => ({ beat: `Beat ${n}`, start: "A pier", camera: "static", must_see: ["the pier"] })) })
  const folder = path.join(workspace, ".nurel", "storyboards")
  const file = path.join(folder, (await readdir(folder)).find((name) => name.endsWith(".json")))
  const board = JSON.parse(await readFile(file, "utf8"))
  assert.equal((await listStoryboards(workspace)).length, 1)
  await writeFile(file, JSON.stringify({ ...board, shots: [...board.shots, board.shots[0]] }))
  assert.deepEqual(await listStoryboards(workspace), [])
  await writeFile(file, JSON.stringify(board))
  assert.equal((await listStoryboards(workspace)).length, 1)
})

test("a still that is a named pipe is refused at once, and a take whose plan is not a name is passed over, not thrown on", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-still-pipe-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel", "storyboards"), { recursive: true })
  execFileSync("mkfifo", [path.join(workspace, ".nurel", "storyboards", "pipe.png")])
  const answer = await Promise.race([stillFile(workspace, ".nurel/storyboards/pipe.png"), new Promise((resolve) => setTimeout(() => resolve("pending"), 1000))])
  assert.ok(answer instanceof Error, String(answer))
  const saved = await saveFrames(workspace, [Buffer.from("png")])
  const odd = (await recordShot(workspace, path.basename(saved.files[0], ".png"), { source: "video", agent: "nurel", kind: "video", plan: { plan: 42, number: 1 } })).id
  assert.equal(await chooseUsed(workspace, [odd]), 0)
  await assert.rejects(chooseTake(workspace, "42", 1, odd), /not shot 1/)
})

test("a storyboards folder swapped for a link while a still opens never yields an image from outside", { skip: process.platform !== "linux" && process.platform !== "darwin" }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-still-swap-")))
  removeLast(t, workspace)
  const root = path.join(workspace, ".nurel", "storyboards")
  const inner = path.join(root, "set"), real = path.join(root, "set-real"), outside = path.join(workspace, "outside")
  const png = (shade) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(16, shade)])
  await mkdir(real, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(real, "x.png"), png(1))
  await writeFile(path.join(outside, "x.png"), png(2))
  await rename(real, inner)
  let swapping = true
  const swapper = (async () => {
    while (swapping) {
      await rename(inner, real).catch(() => {})
      await symlink(outside, inner).catch(() => {})
      await new Promise((resolve) => setImmediate(resolve))
      await rm(inner, { force: true }).catch(() => {})
      await rename(real, inner).catch(() => {})
      await new Promise((resolve) => setImmediate(resolve))
    }
  })()
  let leaked = 0
  for (let i = 0; i < 1500; i++) {
    const read = await stillFile(workspace, ".nurel/storyboards/set/x.png")
    if (!(read instanceof Error) && read.bytes.at(-1) === 2) leaked++
  }
  swapping = false
  await swapper
  assert.equal(leaked, 0)
})

test("review passes a shot only on a yes: an empty, unanswered or not-visible must-see fails, a review keeps only while the shot asks the same, and a break on the BREAKS line counts", async (t) => {
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-story-yes-")))
  removeLast(t, workspace)
  const input = { plan: "Yes only", story: "The gate lights up", style: "ink", cast: [], shots: [
    { number: 1, beat: "The gate lights up", start: "A lit gate", camera: "static", must_see: ["the gate is lit"], start_frame: "frame.png" }] }
  await writeFile(path.join(workspace, "frame.png"), solidPNG(2, 1, [20, 40, 60]))
  for (const [text, expected] of [["", /not confirmed .*the gate is lit/], ["Nothing useful", /not confirmed/], ["SEE 1: not visible", /not visible: the gate is lit/],
    ["SEE 1: no, the gate is not visible", /not visible: the gate is lit/], ["SEE 1: yes, lit", /every must-see thing is there/]]) {
    await planStoryboard(workspace, input)
    const result = await runStoryboard({ workspace, args: { action: "review", plan: input.plan }, reader: { model: "fixture/reader", ask: async () => text }, ffmpeg: async () => undefined })
    assert.match(result.shots[0], expected, `answer ${JSON.stringify(text)}`)
  }
  // The shot's must-see list changes while the reader answers: the old answer is not kept for the new list.
  await planStoryboard(workspace, input)
  await runStoryboard({ workspace, args: { action: "review", plan: input.plan }, ffmpeg: async () => undefined, reader: { model: "fixture/reader", ask: async () => {
    await planStoryboard(workspace, { ...input, shots: [{ ...input.shots[0], must_see: ["the gate is dark"] }] })
    return "SEE 1: yes, the gate is lit"
  } } })
  const saved = await readStoryboard(workspace, input.plan)
  assert.deepEqual(saved.shots[0].must_see, ["the gate is dark"])
  assert.equal(saved.shots[0].review, undefined)
  assert.deepEqual(parseSequence("SHOT 1: at the gate\nBREAKS: shot 1: her coat changes from red to blue\n- shot 2: night").breaks, ["shot 1: her coat changes from red to blue", "shot 2: night"])
  assert.deepEqual(parseSequence("SHOT 1: at the gate\nBREAKS: none").breaks, [])
})

test("an @image request asked again after its picture's asset expired here goes with the same key, though it now sends the picture's bytes", async (t) => {
  const { drawStill } = await import("../src/plugins/image/run.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-image-key-")))
  removeLast(t, workspace)
  const provider = { kind: "nurel", baseURL: "http://fixture.invalid/v1", models: {} }
  const { createHash } = await import("node:crypto")
  // The gateway drew this picture for the project a while ago, as asset ast_1.
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  const assets = (at) => writeFile(path.join(workspace, ".nurel", "image-assets.json"), JSON.stringify({ [createHash("sha256").update(PNG).digest("hex")]: { asset: "ast_1", at } }))
  await assets(Date.now())
  const sent = []
  let fail = true
  const transport = async (url, init) => {
    if (init.method === "POST") {
      sent.push({ key: init.headers["Idempotency-Key"], image: JSON.parse(init.body).image })
      return Response.json({ id: "image_1", status: "completed" }, { status: 202 })
    }
    if (url.endsWith("/content")) {
      if (fail) throw new Error("content connection reset")
      return new Response(PNG)
    }
    throw new Error(`Unexpected request ${init.method} ${url}`)
  }
  const edit = { bytes: PNG, type: { mime: "image/png", extension: "png" }, relative: "boat.png" }
  const draw = () => drawStill({ workspace, loaded: {}, backing: { role: { provider }, label: "fixture" }, abilities: { references: 0, edit: true }, prompt: "the boat at dusk", edit, transport })
  await assert.rejects(draw(), /content connection reset/)
  // NurelCode restarts a day later: the asset is past what it uses, so the picture goes as its bytes.
  await assets(Date.now() - 23 * 3600000)
  fail = false
  await draw()
  assert.deepEqual(sent.map((item) => item.image), [{ asset_id: "ast_1" }, PNG.toString("base64")])
  assert.equal(sent[1].key, sent[0].key, "so the gateway answers with the job it has instead of drawing it again")
})

test("an @image or gateway job that completed but whose result was lost keeps its key, so asked again it is collected, not drawn twice; an explicit 0 references is 0", async (t) => {
  const { drawStill, imageAbilities } = await import("../src/plugins/image/run.js")
  const { runJob } = await import("../src/plugins/connect.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lost-content-")))
  removeLast(t, root)
  const provider = { kind: "nurel", baseURL: "http://fixture.invalid/v1", models: {} }
  for (const mode of ["image", "runJob"]) {
    const workspace = path.join(root, mode)
    const keys = []
    let fail = true
    const transport = async (url, init) => {
      if (init.method === "POST") {
        keys.push(init.headers["Idempotency-Key"])
        return Response.json({ id: `${mode}_1`, status: "completed" }, { status: mode === "image" ? 202 : 200 })
      }
      if (url.endsWith("/content")) {
        if (fail) throw new Error("content connection reset")
        return new Response(PNG)
      }
      throw new Error(`Unexpected request ${init.method} ${url}`)
    }
    const invoke = mode === "image" ? () => drawStill({ workspace, loaded: {}, backing: { role: { provider }, label: "fixture" }, abilities: { references: 0, edit: false }, prompt: "draw a boat", transport })
      : () => runJob({ workspace, provider, route: "videos", body: { model: "@video", prompt: "a boat" }, file: path.join(root, "result.mp4"), maxBytes: 1024, limitMs: 3000, delayMs: 1, transport })
    await assert.rejects(invoke(), /content connection reset/)
    fail = false
    await invoke()
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1], mode)
    assert.ok(Object.values(JSON.parse(await readFile(path.join(workspace, ".nurel", "media-jobs.json"), "utf8"))).every((job) => job.done), `${mode} collected`)
  }
  // A creation whose answer is lost keeps its key too: the gateway may have the job.
  const lost = path.join(root, "lost")
  const created = []
  let drop = true
  const lossy = async (url, init) => {
    if (init.method === "POST") {
      created.push(init.headers["Idempotency-Key"])
      if (drop) { drop = false; throw new Error("accepted POST reply lost") }
      return Response.json({ id: "job_1", status: "completed" })
    }
    return new Response(PNG)
  }
  const job = () => runJob({ workspace: lost, provider, route: "videos", body: { model: "@video", prompt: "a boat" }, file: path.join(root, "lost.mp4"), maxBytes: 1024, limitMs: 3000, delayMs: 1, transport: lossy })
  await assert.rejects(job(), /reply lost/)
  await job()
  assert.equal(created[0], created[1])
  const disabled = { edit: { available: false }, inputs: { references: { images: 3 }, edit: true } }
  const abilities = await imageAbilities({ role: { capabilities: disabled } })
  assert.equal(abilities.edit, false)
  assert.equal(abilities.references, 3)
  for (const references of [{ images: 0 }, { max: 0 }, { max_images: 0 }]) assert.equal((await imageAbilities({ role: { capabilities: { inputs: { references } } } })).references, 0)
  assert.equal((await imageAbilities({ role: { capabilities: { inputs: { references: true } } } })).references, 4)
  assert.equal((await imageAbilities({ role: { capabilities: { inputs: { references: { max: 2 } } } } })).references, 2)
})

test("@image capabilities are kept per key the request sends, a saved key too, and an older read never replaces a newer one; requestImage's limit bounds its first answer", async (t) => {
  const { imageCapabilities } = await import("../src/plugins/connect.js")
  const { requestImage } = await import("../src/endpoints.js")
  const { keyStore } = await import("../src/keys.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cap-keys-")))
  removeLast(t, root)
  const env = { NURELCODE_KEY_STORE: "file", XDG_CONFIG_HOME: path.join(root, "keys") }
  await keyStore({ env }).set("CAP_KEY_A", "fixture-a")
  await keyStore({ env }).set("CAP_KEY_B", "fixture-b")
  const provider = { kind: "nurel", baseURL: "http://cap-keys.invalid/v1", models: {} }
  const reads = []
  const transport = async (_url, init) => {
    const model = init.headers.Authorization === "Bearer fixture-a" ? "engine-a" : "engine-b"
    reads.push(model)
    return Response.json({ data: [{ role: "@image", model }] })
  }
  assert.equal((await imageCapabilities({ ...provider, apiKeyEnv: "CAP_KEY_A" }, { env, transport })).model, "engine-a")
  assert.equal((await imageCapabilities({ ...provider, apiKeyEnv: "CAP_KEY_B" }, { env, transport })).model, "engine-b")
  assert.deepEqual(reads, ["engine-a", "engine-b"])
  const ordered = { kind: "nurel", baseURL: "http://cap-order.invalid/v1", models: {} }
  let release
  let count = 0
  const slow = async () => count++ === 0 ? new Promise((resolve) => { release = resolve }) : Response.json({ data: [{ role: "@image", model: "new" }] })
  const older = imageCapabilities(ordered, { transport: slow })
  while (!release) await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await imageCapabilities(ordered, { transport: slow })).model, "new")
  release(Response.json({ data: [{ role: "@image", model: "old" }] }))
  await older
  assert.equal((await imageCapabilities(ordered, { cached: true })).model, "new")
  await assert.rejects(requestImage(provider, { prompt: "boat" }, {}, (_url, init) => new Promise((resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal.reason))
  }), "image", undefined, { limitMs: 30 }), /did not finish within/)
})

test("planned again with a cast member's look changed, a shot keeps its frame but not the review that asked about the old look", async (t) => {
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-story-look-")))
  removeLast(t, workspace)
  await writeFile(path.join(workspace, "frame.png"), solidPNG(2, 1, [20, 40, 60]))
  await writeFile(path.join(workspace, "cast.png"), solidPNG(2, 1, [200, 40, 60]))
  const input = (look) => ({ plan: "Look change", story: "She enters", style: "ink", cast: [{ name: "Kira", look, still: "cast.png" }], shots: [
    { number: 1, beat: "She enters", start: "Kira at the door", camera: "static", cast: ["Kira"], must_see: ["the door"], start_frame: "frame.png" }] })
  await planStoryboard(workspace, input("red coat"))
  await runStoryboard({ workspace, args: { action: "review", plan: "Look change" }, ffmpeg: async () => undefined,
    reader: { model: "fixture/reader", ask: async (question) => /LOOK/.test(question) ? "LOOK: yes, red coat" : "SEE 1: yes, the door" } })
  assert.ok((await readStoryboard(workspace, "Look change")).shots[0].review)
  const { start_frame: _frame, ...shot } = input("blue coat").shots[0]
  await planStoryboard(workspace, { ...input("blue coat"), shots: [shot] })
  const board = await readStoryboard(workspace, "Look change")
  assert.equal(board.shots[0].frames.start, "frame.png")
  assert.equal(board.shots[0].review, undefined)
})

test("Studio plans are data, persist by shot and invalidate only the stages that depend on an edit", async (t) => {
  const { project: workspace } = await project(t)
  const { studioProject, snapshot, studioRunner, studioFolder } = await import("../src/plugins/video/studio-project.js")
  const spec = { scene: "shot.json", style: "look.txt", action: "move.txt", lane: "restyle", seed: 32, box: [2, 2, 80, 50],
    layers: [{ op: "recolor", mask: "target", color: "#bb55cc" }] }
  const scene = { size: [640, 352], frames: 73, objects: [{ id: 1, name: "Ship" }] }
  const shot = { ...RACE.shots[1], seconds: 3, studio: "Source Files/project.json" }
  const dir = path.join(workspace, "Source Files")
  await mkdir(dir)
  const input = (name, data) => writeFile(path.join(dir, name), typeof data === "string" ? data : JSON.stringify(data))
  await input("look.txt", "Painted stars")
  await input("move.txt", "Turn left")
  await input("shot.json", scene)
  const read = async (changes) => {
    await input("project.json", { ...spec, ...changes })
    return studioProject(workspace, shot)
  }
  const first = await read()
  const work = await studioFolder(workspace, RACE.plan, 2)
  const saved = await snapshot(first, work)
  assert.equal(JSON.parse(await readFile(saved, "utf8")).scene, "scene.json")
  const options = (action, extra) => runStoryboard({ workspace, env: { PATH: workspace }, args: { action, plan: RACE.plan, number: 2, ...extra } })
  const result = await options("plan", { ...RACE, shots: [RACE.shots[0], shot] })
  assert.equal(result.storyboard.studio[0].project, shot.studio)
  assert.equal((await options("studio", { number: undefined })).installed, false)
  const status = await options("prepare")
  assert.equal(status.installed, false)
  assert.equal(status.frames, 73)
  assert.equal(status.fps, 24)
  await writeFile(path.join(workspace, "nurel-studio"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await assert.rejects(studioRunner(workspace, { PATH: workspace }), /No installed/)
  await assert.rejects(studioRunner(workspace, { NURELCODE_STUDIO: path.join(workspace, "nurel-studio") }), /outside the project/)
  await assert.rejects(studioRunner(workspace, { NURELCODE_STUDIO: path.join(path.dirname(workspace), "missing", "nurel-studio"), PATH: process.env.PATH }), /missing or not executable/)
  await assert.rejects(options("studio", { through: "status" }), /Unknown Studio stage/)
  await assert.rejects(options("studio"), /No installed/)
  await assert.rejects(runVideo({ workspace, directory: workspace, args: { shot: { plan: RACE.plan, number: 2, camera: "static" } } }), /action studio/)
  await assert.rejects(options("plan", { ...RACE, shots: [{ ...shot, motion: {} }] }), /or a motion guide/)
  const tint = await read({ layers: [{ ...spec.layers[0], color: "#00aabb" }] })
  assert.equal(tint.keys.track, first.keys.track)
  assert.notEqual(tint.keys.finish, first.keys.finish)
  const box = await read({ box: [1, 2, 81, 51] })
  assert.equal(box.keys.produce, first.keys.produce)
  assert.notEqual(box.keys.track, first.keys.track)
  const lane = await read({ lane: "vace" })
  assert.equal(lane.keys.preview, first.keys.preview)
  assert.notEqual(lane.keys.paint, first.keys.paint)
  await input("shot.json", { ...scene, space: true })
  assert.notEqual((await read()).keys.preview, first.keys.preview)
  await assert.rejects(read({ lane: "other" }), /restyle or vace/)
  await assert.rejects(read({ box: [1, 1, 0, 2] }), /first-frame box/)
  await assert.rejects(read({ layers: [{ op: "recolor", mask: "../other" }] }), /target/)
  await assert.rejects(read({ scene: "../other.json" }), /unsafe/)
  await symlink(path.join(dir, "shot.json"), path.join(dir, "link.json"))
  await assert.rejects(read({ scene: "link.json" }), /unsafe/)
  await symlink(dir, path.join(work, "redirect"))
  await assert.rejects(studioFolder(workspace, RACE.plan, 2), /cache contains a link/)
  await input("shot.json", { ...scene, objects: [...scene.objects, ...scene.objects] })
  await assert.rejects(read(), /unique positive/)
})

// An opt-in check with the installed operator launcher. Both stages are CPU
// only. Never spend inference or call the private worker in the test suite.
test("a real Studio shot renders the poses, requires a local decision and resumes the saved guide", { skip: process.env.NURELCODE_TEST_STUDIO !== "1", timeout: 180000 }, async (t) => {
  const { project: workspace } = await project(t)
  const { galleryAction } = await import("../src/gallery-actions.js")
  const { probe } = await import("../src/plugins/ffmpeg/run.js")
  const run = (action, extra) => runStoryboard({ workspace, args: { plan: "Beacon", action, ...extra } })
  const studio = (through) => run("studio", { number: 1, through })
  const guide = await run("studio")
  assert.equal(guide.installed, true)
  guide.scene.frames = 3
  guide.scene.size = [160, 96]
  guide.scene.samples = 1
  guide.scene.camera[1].frame = guide.scene.objects[0].keys[1].frame = 2
  await writeFile(path.join(workspace, "project.json"), JSON.stringify(guide.project))
  await writeFile(path.join(workspace, "shot.json"), JSON.stringify(guide.scene))
  await writeFile(path.join(workspace, "style.txt"), "Gold and blue")
  await writeFile(path.join(workspace, "action.txt"), "Pass to the right")
  await run("plan", { story: "A beacon passes", style: "Space", cast: [], shots: [
    { number: 1, beat: "Move right", start: "Left", camera: "Push in", must_see: ["Ring"], studio: "project.json" },
  ] })
  const preview = await studio()
  const decide = (kind) => galleryAction({ workspace, body: { id: preview.id, kind } })
  assert.equal((await studio()).reused, true)
  await assert.rejects(studio("render"), /Approve the current Studio poses/)
  await decide("approve-motion")
  const rendered = await studio("render")
  const read = await probe(real, path.join(workspace, rendered.file))
  assert.equal(read.video.fps, 24)
  assert.equal(read.video.seconds, 0.125)
  assert.equal((await studio("render")).id, rendered.id)
  assert.equal((await readFile(path.join(workspace, rendered.glb))).toString("ascii", 0, 4), "glTF")
  await decide("withdraw-motion")
  assert.equal((await run("prepare", { number: 1 })).stages.preview.approvedAt, undefined)
  guide.scene.camera[0].lens = 30
  await writeFile(path.join(workspace, "shot.json"), JSON.stringify(guide.scene))
  assert.deepEqual((await run("prepare", { number: 1 })).stages, {})
  await assert.rejects(decide("approve-motion"), /out of date/)
})

test("layout invalidates only its shot and a lighting change invalidates both", async (t) => {
  const { project: workspace } = await project(t)
  const { updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(workspace, RACE)
  await updateStoryboard(workspace, RACE.plan, (board) => {
    for (const shot of board.shots) shot.frames.start = "first.png"
  })
  const revised = { ...RACE, shots: [{ ...RACE.shots[0], layout: "The gate stays on the left" }, RACE.shots[1]] }
  const changed = await planStoryboard(workspace, revised)
  assert.deepEqual(changed.shots.map((shot) => shot.frames.start), [undefined, "first.png"])
  const relit = await planStoryboard(workspace, { ...revised, style: "golden dawn" })
  assert.deepEqual(relit.shots.map((shot) => shot.frames.start), [undefined, undefined])
})
