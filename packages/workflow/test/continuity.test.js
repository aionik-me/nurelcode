import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { once } from "node:events"
import { tmpdir } from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { composeGate, continuityByShot, headingCheck, headingTimes, movingStretches, parseAnswer, readBible, setFinding, settledAll, superviseTake, takeNotes, travel } from "../src/continuity.js"
import { analysisQuery, analysisReport, readFacts, subjectTravel } from "../src/clip-analysis.js"
import { VISION_ROOM, VISION_TOKENS, gatewayVision, inLane, visionReader } from "../src/app-shot.js"
import { saveRegistry } from "../src/registry.js"

async function project(t) {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-continuity-")))
  t.after(() => settledAll().then(() => rm(made, { recursive: true, force: true })))
  return made
}

const shot = (id, fields = {}) => ({ id, at: Date.now(), kind: "video", file: `takes/${id}.mp4`, frames: [{ name: `${id}.png` }, { name: `${id}-2.png` }], sheetTimes: [0.2, 0.6],
  prompt: "A red open-wheel racer drifts through a corner", plan: { plan: "grand prix", number: 2, camera: "pan left to right" }, ...fields })

test("the direction a take travels is measured from its motion; a supervisor's answer is read from its JSON lines only", () => {
  const right = "0.0-0.5 s: camera still; something moves right 12%/s in the picture against the background\n0.5-1.0 s: camera panning right 4.0%/s; something moves up and right 9%/s in the picture against the background"
  assert.equal(travel(right), "left to right")
  assert.equal(travel(right.replaceAll("right 12", "left 12").replaceAll("right 9", "left 9")), "right to left")
  assert.equal(travel("0.0-0.5 s: camera still"), undefined)
  // Backwards travel is only asked about where the subject keeps moving one way, never a lone half-second.
  assert.deepEqual(movingStretches("0.0-0.5 s: camera still; something moves left 9%/s\n0.5-1.0 s: something moves left 21%/s\n1.0-1.5 s: camera still\n1.5-2.0 s: something moves right 30%/s\n2.0-2.5 s: something moves down 6%/s"),
    [{ at: 0.75, side: "left", speed: 21 }])
  assert.equal(travel("0.0-0.5 s: something moves right 10%/s\n0.5-1.0 s: something moves left 9%/s"), undefined, "no clear winner")
  const answer = parseAnswer(`Here is what I found:
{"severity":"major","at":5.5,"kind":"identity","what":"The green car becomes a closed coupe."}
not json at all
{"severity":"minor","at":null,"kind":"text","what":"The banner text is garbled."}
{"severity":"huge","what":"ignored: no such severity"}
{"subjects":[{"name":"red racer","look":"red cigar-shaped open-wheel car, number 4"}],"look":"midday sun","ends":"the red car leaving to the right"}`)
  assert.deepEqual(answer.findings, [{ severity: "major", at: 5.5, kind: "identity", what: "The green car becomes a closed coupe." }, { severity: "minor", at: null, kind: "text", what: "The banner text is garbled." }])
  assert.deepEqual([answer.subjects, answer.look, answer.ends], [[{ name: "red racer", look: "red cigar-shaped open-wheel car, number 4" }], "midday sun", "the red car leaving to the right"])
})

test("the supervisor checks each take against the plan's bible in the background, tells the session that made it, and a final compose waits for it and holds open problems unless accepted", async (t) => {
  const workspace = await project(t)
  const asked = []
  const answers = [
    '{"subjects":[{"name":"red racer","look":"red open-wheel car, number 4"}],"look":"midday sun","ends":"the red car leaving right"}',
    '{"severity":"major","at":5.5,"kind":"identity","what":"The red racer is a closed coupe here."}\n{"severity":"minor","at":2,"kind":"light","what":"The sun has moved to the left."}\n{"subjects":[],"look":"midday sun","ends":"the coupe stopped"}',
  ]
  const reader = { model: "nurel/qwen36", ask: async (question, pictures) => { asked.push({ question, pictures }); return answers[asked.length - 1] } }
  const motion = "0.0-0.5 s: camera still; something moves right 10%/s in the picture against the background\n0.5-1.0 s: camera still; something moves right 8%/s in the picture against the background"
  await superviseTake({ workspace, shot: shot("view-1-aaaaaaaa", { plan: { plan: "grand prix", number: 1, camera: "static" }, motionTable: motion }), session: "ses_main", reader })
  let bible = await readBible(workspace, "grand prix")
  assert.deepEqual(bible.subjects, [{ name: "red racer", look: "red open-wheel car, number 4", ref: { shot: "view-1-aaaaaaaa", frame: "view-1-aaaaaaaa-2.png" } }], "the first take checked sets the cast, with a full frame as its reference")
  assert.deepEqual([bible.direction, bible.look, bible.takes["view-1-aaaaaaaa"].checked], [{ text: "left to right", from: "view-1-aaaaaaaa" }, "midday sun", "checked"])
  assert.deepEqual(asked[0].pictures, [".nurel/screenshots/view-1-aaaaaaaa.png", ".nurel/screenshots/view-1-aaaaaaaa-2.png"])
  // The next take travels the other way, and the reader sees the cast's reference frame too (kept in the gallery).
  const { mkdir: makeFolder, writeFile: write } = await import("node:fs/promises")
  await makeFolder(path.join(workspace, ".nurel", "screenshots"), { recursive: true })
  await write(path.join(workspace, ".nurel", "screenshots", "view-1-aaaaaaaa-2.png"), "frame")
  const reversed = motion.replaceAll("right", "left")
  await superviseTake({ workspace, shot: shot("view-2-bbbbbbbb", { motionTable: reversed }), session: "ses_main", reader })
  assert.match(asked[1].question, /subjects: red racer: red open-wheel car, number 4\. Direction of travel: left to right\. Look: midday sun\./)
  assert.match(asked[1].question, /Planned camera: pan left to right\./)
  assert.deepEqual(asked[1].pictures.at(-1), ".nurel/screenshots/view-1-aaaaaaaa-2.png")
  bible = await readBible(workspace, "grand prix")
  const second = bible.findings.filter((finding) => finding.shot === "view-2-bbbbbbbb")
  assert.deepEqual(second.map((finding) => [finding.kind, finding.severity, finding.at]), [["direction", "major", null], ["identity", "major", 5.5], ["light", "minor", 2]])
  assert.match(second[0].what, /travels right to left; this plan's shots so far travel left to right \(measured\)/)
  // The session hears of each check once, on its next message.
  const notes = await takeNotes(workspace, "ses_main")
  assert.equal(notes.length, 2)
  assert.match(notes[0], /^\[Continuity\] shot 1 \(takes\/view-1-aaaaaaaa\.mp4, screens: view-1-aaaaaaaa\): no breaks found/)
  assert.match(notes[1], /^\[Continuity\] shot 2 .*: 2 major, 1 minor\. F-\w+ \(direction, major\).*a final compose will not pass an open major finding until resolved in \/screens\./)
  assert.deepEqual(await takeNotes(workspace, "ses_main"), [])
  // A compose of these takes waits for their checks and holds the open major findings.
  const held = await composeGate(workspace, ["view-1-aaaaaaaa", "view-2-bbbbbbbb"])
  assert.equal(held.blocked.length, 2)
  assert.match(held.blocked[1], /^F-\w+ \(identity, shot 2 at 5\.5 s\): The red racer is a closed coupe here\.$/)
  // The user dismisses one in the gallery; the agent accepts the other with a reason.
  await setFinding(workspace, second[0].id, "dismissed")
  const passed = await composeGate(workspace, ["view-1-aaaaaaaa", "view-2-bbbbbbbb"], [{ id: second[1].id, reason: "a deliberate cutaway to another car" }])
  assert.deepEqual(passed.blocked, [])
  assert.match(passed.accepted[0], /\[accepted: a deliberate cutaway to another car\]$/)
  const byShot = await continuityByShot(workspace)
  assert.deepEqual(byShot.get("view-2-bbbbbbbb").findings.map((finding) => finding.status), ["dismissed", "accepted", "open"])
  assert.equal(byShot.get("view-2-bbbbbbbb").findings[1].reason, "a deliberate cutaway to another car")
})

test("the supervisor weighs what the vision model saw, asks it about a moment shown the frames there, and settles the findings; one that answers nothing leaves the vision model's", async (t) => {
  const workspace = await project(t)
  const motion = "0.0-0.5 s: camera still; something moves left 12%/s in the picture against the background\n0.5-1.0 s: camera still; something moves left 10%/s in the picture against the background"
  const seen = []
  const facingAsked = []
  const reader = { model: "nurel/vision", ask: async (question, pictures) => {
    // Frame by frame, where it measurably moves (left, 12%/s at 0.25 s) and spread over the take, it
    // describes each end of the subject and names its front.
    if (/FRONT <subject>/.test(question)) { facingAsked.push({ question, pictures }); return "The left end is the tail with the rudder; the right end has the propeller.\nFRONT the main moving subject: right" }
    seen.push({ question, pictures })
    return seen.length === 1 ? '{"severity":"minor","at":1,"kind":"light","what":"The light dims slightly."}\n{"subjects":[{"name":"biplane","look":"two stacked cream wings"}],"look":"golden hour","ends":"the biplane small on the left"}'
      : "Its nose points right in both frames."
  } }
  const prompts = []
  const supervisor = { model: "nurel/reviewer", ask: async (prompt) => {
    prompts.push(prompt)
    return prompts.length === 1 ? '{"ask":"Which way does the biplane\'s nose point?","at":[0.5,1]}'
      : '{"severity":"major","at":0.5,"kind":"direction","what":"The biplane rolls backwards: it moves left while its nose points right."}\n{"subjects":[{"name":"biplane","look":"two stacked cream wings"}],"look":"golden hour","ends":"the biplane small on the left, tail first"}'
  } }
  const asked = []
  const frames = async (times) => { asked.push(times); return times.map((time) => `.nurel/continuity/frames/x-${time}.png`) }
  await superviseTake({ workspace, shot: shot("view-5-eeeeeeee", { motionTable: motion, plan: { plan: "plane", number: 4, camera: "tracking alongside" } }), session: "ses_main", reader, supervisor, frames })
  assert.match(prompts[0], /The vision model's findings: \{"severity":"minor","at":1,"kind":"light","what":"The light dims slightly\."\}/)
  assert.match(prompts[0], /The subject measured here travels right to left\./)
  assert.deepEqual(asked, [[0.25, 0.75], [0.5, 1]])
  assert.deepEqual(facingAsked.map((item) => item.pictures), [[".nurel/continuity/frames/x-0.25.png"], [".nurel/continuity/frames/x-0.75.png"]])
  assert.deepEqual(seen[1].pictures, [".nurel/continuity/frames/x-0.5.png", ".nurel/continuity/frames/x-1.png"])
  assert.match(prompts[1], /Q \(at 0\.5, 1 s\): Which way does the biplane's nose point\?\nA: Its nose points right in both frames\./)
  const bible = await readBible(workspace, "plane")
  // Measured travel against the seen front decides it; the supervisor's own backwards finding is not doubled.
  assert.deepEqual(bible.findings.map((finding) => [finding.kind, finding.severity, finding.at]), [["direction", "major", 0.25]], "the supervisor's verdict replaces the vision model's")
  assert.match(bible.findings[0].what, /moves left across the picture \(12%\/s against the background, measured\) while its front points right \(seen\)/)
  assert.equal(bible.takes["view-5-eeeeeeee"].by, "nurel/vision, judged by nurel/reviewer")
  assert.equal(bible.takes["view-5-eeeeeeee"].asked[0].a, "Its nose points right in both frames.")
  // A supervisor that answers nothing usable leaves what the vision model found.
  await superviseTake({ workspace, shot: shot("view-6-ffffffff", { plan: { plan: "plane", number: 5, camera: "static" } }), session: "ses_main",
    reader: { model: "nurel/vision", ask: async () => '{"severity":"major","at":2,"kind":"identity","what":"The biplane has one wing here."}' }, supervisor: { model: "nurel/reviewer", ask: async () => "" }, frames })
  assert.deepEqual((await readBible(workspace, "plane")).findings.filter((finding) => finding.shot === "view-6-ffffffff").map((finding) => finding.kind), ["identity"])
})

test("a subject whose front flips from one side to the other, with no measured travel to confirm it, may turn around: a minor finding the supervisor cannot drop", async (t) => {
  const workspace = await project(t)
  // Five seconds, no sustained sideways travel: it is looked at spread over the take.
  const motion = [0, 1, 2, 3, 4, 4.5].map((from) => `${from.toFixed(1)}-${(from + 0.5).toFixed(1)} s: camera still`).join("\n")
  assert.deepEqual(headingTimes({ motionTable: motion }), [0.5, 1.5, 2.5, 3.5, 4.5])
  const fronts = { 0.5: "left", 1.5: "left", 2.5: "away", 3.5: "right", 4.5: "left" }
  const asks = []
  const reader = { model: "nurel/vision", ask: async (question, pictures) => {
    if (!/FRONT <subject>/.test(question)) return '{"subjects":[],"ends":"the cars at the hairpin"}'
    asks.push(question)
    const at = Number(/x-([\d.]+)\.png$/.exec(pictures[0])[1])
    // Its description mentions the front too; only the answer lines count.
    return `Red racer: the right end has the nose and the front wheels.\nGreen racer: the front wheel is at one end.\n\nFRONT red racer: right\n**FRONT green racer:** ${fronts[at]}`
  } }
  const supervisor = { model: "nurel/reviewer", ask: async () => '{"severity":"minor","at":3,"kind":"physics","what":"The green racer turns around too sharply."}' }
  const frames = async (times) => times.map((time) => `.nurel/continuity/frames/x-${time}.png`)
  const id = "view-7-aaaaaaab"
  await (await import("node:fs/promises")).mkdir(path.join(workspace, ".nurel", "continuity"), { recursive: true })
  await superviseTake({ workspace, shot: shot(id, { motionTable: motion, plan: { plan: "gp", number: 2, camera: "static" } }), session: "ses_main", reader, supervisor, frames })
  // The bible had no subjects yet, so the first take is read as one subject; name them for the next.
  const bible = await readBible(workspace, "gp")
  bible.subjects = [{ name: "red racer", look: "red" }, { name: "green racer", look: "green" }]
  await (await import("node:fs/promises")).writeFile(path.join(workspace, ".nurel", "continuity", (await (await import("node:fs/promises")).readdir(path.join(workspace, ".nurel", "continuity"))).find((name) => name.startsWith("gp-"))), JSON.stringify(bible))
  await superviseTake({ workspace, shot: shot("view-8-aaaaaaac", { motionTable: motion, plan: { plan: "gp", number: 3, camera: "static" } }), session: "ses_main", reader, supervisor, frames })
  assert.match(asks.at(-1), /each of these in the picture: red racer, green racer/)
  const mine = (await readBible(workspace, "gp")).findings.filter((finding) => finding.shot === "view-8-aaaaaaac")
  assert.deepEqual(mine.map((finding) => [finding.kind, finding.severity, finding.at]), [["direction", "minor", 3.5]], "the supervisor's own turn-around finding is not doubled")
  assert.match(mine[0].what, /^The green racer may turn around: its front reads left at 0\.5 s, left at 1\.5 s, right at 3\.5 s, left at 4\.5 s \(seen frame by frame\), not confirmed by its measured travel/)
})

test("a subject whose reference frame the gallery has pruned is reviewed without it, not refused", async (t) => {
  const workspace = await project(t)
  const { mkdir, writeFile } = await import("node:fs/promises")
  await mkdir(path.join(workspace, ".nurel", "screenshots"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "screenshots", "view-0-kept0000-2.png"), "frame")
  const shown = []
  const reader = { model: "nurel/vision", ask: async (_question, pictures) => {
    shown.push(pictures)
    if (pictures.some((picture) => picture.includes("gone"))) throw new Error("ENOENT: no such file or directory, realpath '" + pictures.find((picture) => picture.includes("gone")) + "'")
    return '{"subjects":[],"ends":"the boats in the canal"}'
  } }
  const { createHash } = await import("node:crypto")
  const file = path.join(workspace, ".nurel", "continuity", `race-${createHash("sha256").update("race").digest("hex").slice(0, 8)}.json`)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ version: 1, plan: "race", subjects: [{ name: "tugboat", look: "yellow", ref: { shot: "view-0-gone0000", frame: "view-0-gone0000-2.png" } },
    { name: "raft", look: "green", ref: { shot: "view-0-kept0000", frame: "view-0-kept0000-2.png" } }], direction: null, look: null, takes: {}, findings: [] }))
  await superviseTake({ workspace, shot: shot("view-1-aaaaaaa9", { plan: { plan: "race", number: 2, camera: "static" } }), session: "ses_main", reader })
  const bible = await readBible(workspace, "race")
  assert.equal(bible.takes["view-1-aaaaaaa9"].checked, "checked")
  assert.ok(shown[0].some((picture) => picture.endsWith("view-0-kept0000-2.png")) && !shown[0].some((picture) => picture.includes("gone")), JSON.stringify(shown[0]))
})

test("with nothing that reads images a take is marked unreviewed, the session is told plainly, and a final compose holds it unless accepted", async (t) => {
  const workspace = await project(t)
  await superviseTake({ workspace, shot: shot("view-3-cccccccc"), session: "ses_main", reader: undefined })
  const [note] = await takeNotes(workspace, "ses_main")
  assert.match(note, /was not reviewed: nothing that reads images is set up or loaded.*Do not call the film done on it; say so to the user\./)
  const held = await composeGate(workspace, ["view-3-cccccccc"])
  assert.match(held.blocked[0], /^unreviewed:view-3-cccccccc \(takes\/view-3-cccccccc\.mp4\): not reviewed/)
  assert.deepEqual((await composeGate(workspace, ["view-3-cccccccc"], [{ id: "unreviewed:view-3-cccccccc", reason: "the user watched it" }])).blocked, [])
  // A reader that fails leaves the take unreviewed too, never a crash.
  await superviseTake({ workspace, shot: shot("view-4-dddddddd"), session: "ses_main", reader: { model: "x", ask: async () => { throw new Error("the model is loading") } } })
  assert.equal((await readBible(workspace, "grand prix")).takes["view-4-dddddddd"].checked, "unreviewed")
  // When only the review fails, what the frame-by-frame reads decided still counts, and the session hears both.
  const motion = [0, 1, 2, 3].map((from) => `${from.toFixed(1)}-${(from + 0.5).toFixed(1)} s: camera still`).join("\n")
  const fronts = ["left", "left", "right", "right"]
  let read = 0
  const reader = { model: "nurel/vision", ask: async (question) => {
    if (!/FRONT <subject>/.test(question)) throw new Error("nurel/vision answered nothing (it may have spent its allowance thinking)")
    return `FRONT the main moving subject: ${fronts[read++] ?? "right"}`
  } }
  await superviseTake({ workspace, shot: shot("view-9-dddddddf", { motionTable: motion }), session: "ses_main", reader, frames: async (times) => times.map((time) => `f-${time}.png`) })
  const bible = await readBible(workspace, "grand prix")
  assert.equal(bible.takes["view-9-dddddddf"].checked, "unreviewed")
  assert.match(bible.takes["view-9-dddddddf"].why, /nurel\/vision did not answer the review \(nurel\/vision answered nothing/)
  assert.deepEqual(bible.findings.filter((finding) => finding.shot === "view-9-dddddddf").map((finding) => finding.kind), ["direction"])
  const notes = await takeNotes(workspace, "ses_main")
  assert.match(notes.at(-1), /was not reviewed: nurel\/vision did not answer the review.*Found anyway: F-[0-9a-f]{6} at [\d.]+ s: The main moving subject may turn around/)
})

test("a damaged notes file or bible (cut short by a crash) is set aside with its bytes, the session is told, and later takes are checked and composed as ever", async (t) => {
  const workspace = await project(t)
  const folder = path.join(workspace, ".nurel", "continuity")
  await mkdir(folder, { recursive: true })
  const bible = path.join(folder, `grand-prix-${createHash("sha256").update("grand prix").digest("hex").slice(0, 8)}.json`)
  await writeFile(path.join(folder, "notes.json"), "")
  await writeFile(bible, '{"version":1,"plan":"grand pr')
  assert.equal((await readBible(workspace, "grand prix")).subjects.length, 0, "a reader takes a damaged bible as empty")
  assert.deepEqual((await composeGate(workspace, [])).blocked, [], "and the gate reads on")
  await superviseTake({ workspace, shot: shot("view-5-eeeeeeee"), session: "ses_main", reader: undefined })
  const notes = await takeNotes(workspace, "ses_main")
  assert.ok(notes.some((note) => /continuity notes could not be read .*kept as \.nurel\/continuity\/damaged\/\d+-notes\.json/.test(note)), notes.join("\n"))
  assert.ok(notes.some((note) => /continuity bible of grand prix could not be read .*kept as \.nurel\/continuity\/damaged\/\d+-grand-prix-/.test(note)), notes.join("\n"))
  assert.ok(notes.some((note) => /was not reviewed: nothing that reads images/.test(note)), notes.join("\n"))
  assert.equal((await readBible(workspace, "grand prix")).takes["view-5-eeeeeeee"].checked, "unreviewed")
  assert.match((await composeGate(workspace, ["view-5-eeeeeeee"])).blocked[0], /^unreviewed:view-5-eeeeeeee/)
  assert.deepEqual((await readdir(path.join(folder, "damaged"))).map((name) => name.replace(/^\d+-/, "")).sort(), [path.basename(bible), "notes.json"])
})

test("a gateway model that reads images and can answer reviews when no helper or main does: its @vision role first, else an alias that is ready", () => {
  const registry = (models) => ({ providers: { nurel: { kind: "nurel", models } } })
  assert.equal(gatewayVision(registry({ deepseek: { vision: false, gateway: { state: "ready" } }, qwen36: { vision: true, gateway: { state: "offline" } } })), undefined)
  assert.equal(gatewayVision(registry({ main: { vision: true, gateway: { role: "main", state: "ready" } }, qwen36: { vision: true, gateway: { state: "busy" } } })), "nurel/qwen36", "a role other than @vision is not taken")
  assert.equal(gatewayVision(registry({ qwen36: { vision: true, gateway: { state: "ready" } }, vision: { vision: true, gateway: { role: "vision", state: "ready" } } })), "nurel/vision")
})

test("requests to one gateway model wait their turn: never more in flight than it serves, first come first served, a failure frees its place", async () => {
  let running = 0
  let most = 0
  const order = []
  const job = (name, fail) => inLane("nurel/vision", 2, async () => {
    running += 1
    most = Math.max(most, running)
    order.push(name)
    await new Promise((resolve) => setTimeout(resolve, 5))
    running -= 1
    if (fail) throw new Error(`${name} failed`)
    return name
  })
  const results = await Promise.allSettled(["a", "b", "c", "d", "e"].map((name) => job(name, name === "a")))
  assert.equal(most, 2)
  assert.deepEqual(order, ["a", "b", "c", "d", "e"])
  assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"])
  // Another model has a lane of its own.
  assert.equal(await inLane("nurel/other", 1, async () => "own lane"), "own lane")
})

test("a gateway's @vision is asked brief questions with a short allowance and effort low, again with more room when it thinks the allowance away, a review with room at once, and no more at once than it serves", async (t) => {
  const workspace = await project(t)
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, { version: 1, main: "nurel/main", specialists: {}, providers: { nurel: { kind: "nurel", baseURL: "http://gateway.invalid/v1", apiKeyEnv: "NUREL_CONNECT_KEY", models: {
    main: { id: "@main", tools: true, gateway: { role: "main", serves: "deepseek", state: "ready", streams: 3 } },
    vision: { id: "@vision", vision: true, gateway: { role: "vision", serves: "neocoder27", state: "ready", streams: 2 } } } } } })
  const reader = await visionReader({ registry, workspace, env: { NUREL_CONNECT_KEY: "key" } })
  assert.equal(reader.model, "nurel/vision")
  const bodies = []
  let running = 0
  let most = 0
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    running += 1
    most = Math.max(most, running)
    await new Promise((resolve) => setTimeout(resolve, 5))
    running -= 1
    // The first ask comes back empty: it spent its allowance thinking.
    const content = JSON.stringify(body.messages).includes("first") && body.max_tokens === VISION_TOKENS ? "" : "FRONT biplane: right"
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), { headers: { "content-type": "application/json" } })
  }
  const answers = await Promise.all(["first", "second", "third", "fourth", "fifth"].map((word) => reader.ask(`${word} question`, [], transport, undefined, { brief: true })))
  assert.deepEqual(answers, Array(5).fill("FRONT biplane: right"))
  // A review over many pictures gets room to think at once.
  await reader.ask("review", [], transport)
  assert.equal(most, 2, "@vision serves two at once")
  assert.ok(bodies.every((body) => body.reasoning_effort === "low"))
  assert.deepEqual(bodies.map((body) => body.max_tokens).toSorted(), [...Array(5).fill(VISION_TOKENS), VISION_ROOM, VISION_ROOM].toSorted())
  assert.ok(VISION_TOKENS >= 1000 && VISION_TOKENS <= 1500)
})

// A clip analysis result as the gateway answers (schema va-facts/0.1): each subject's box per grid
// frame (x: its centre in pixels at a time), the background's flow, and facts.
function analysis({ subjects = {}, facts = [], width = 1000, length = 5 }) {
  const grid = Array.from({ length: length * 8 + 1 }, (_, index) => index / 8)
  const tracks = Object.fromEntries(Object.entries(subjects).map(([name, x]) => [name, grid.map((t) => ({ t, area: 0.2, bbox: [x(t) - 150, 300, x(t) + 150, 500], obj_logit: 9, lost: false }))]))
  const flow = grid.slice(1).map((t) => ({ t0: t - 0.125, t1: t, dx_px_s: 0, dy_px_s: 0 }))
  return { object: "video.analysis", status: "completed", facts: { schema_version: "va-facts/0.1", input: { width, height: 560, duration_s: length }, series: { tracks, flow }, facts } }
}

test("Connect v2 keeps measured facts and subject travel together and rejects mismatched or unfinished reports", () => {
  const legacy = analysis({ subjects: { ball: (t) => 200 + 120 * t }, facts: [{ predicate: "camera_motion", state: "inferred" }] })
  const { facts, ...report } = legacy.facts
  const current = { status: "completed", response_version: 2, schema_version: report.schema_version, report, facts }
  assert.deepEqual(readFacts(current), facts)
  assert.ok(subjectTravel(current).ball.length)
  assert.deepEqual(subjectTravel(current), subjectTravel(legacy))
  assert.equal(readFacts({ ...current, status: "failed" }), undefined)
  assert.equal(readFacts({ ...current, response_version: 3 }), undefined)
  assert.equal(readFacts({ ...current, report: { ...report, schema_version: "other" } }), undefined)
})

test("the clip analysis's facts: what to ask for, what it decides, what it only points at, and a schema it does not know is not guessed at", () => {
  const shot = { prompt: 'A biplane flies past a sign reading "FOR SALE"; the camera stays still', plan: { camera: "locked tripod" } }
  assert.deepEqual(analysisQuery({ shot, bible: { subjects: [{ name: "biplane" }] } }),
    { subjects: ["biplane"], questions: [{ id: "reverses-1", text: "Does the biplane move rear first (backwards) at any point?", type: "yes_no" }], expected_text: ["FOR SALE"] })
  assert.deepEqual(analysisQuery({ shot: { prompt: "a quiet street" }, bible: { subjects: [] } }), {})
  assert.equal(readFacts({ facts: { schema_version: "va-facts/0.2", facts: [] } }), undefined)
  const facts = readFacts(analysis({ facts: [
    { predicate: "camera_motion", subject: null, interval: { start_s: 0, end_s: 5 }, value: { label: "moving", moving_share: 0.6, max_pair_speed_px_s: 120 }, state: "observed" },
    { predicate: "text_matches_expected", subject: "FOR SALE", interval: { start_s: 0, end_s: 5 }, value: { matches: false, read: "FOR SAEL" }, state: "observed" },
    { predicate: "track_lost", subject: "biplane", interval: { start_s: 0, end_s: 5 }, value: { lost: true, at_s: 3.5 }, state: "observed" },
    { predicate: "scene_discontinuity", subject: null, interval: { start_s: 2, end_s: 2.125 }, value: true, state: "inferred" },
    { predicate: "shape_change", subject: "biplane", interval: null, value: null, state: "not_evaluated" },
    { predicate: "decision", subject: "reverses-1", value: { scores: { yes: 0.1, no: 0.9 }, top: "no" }, state: "inferred" },
    { predicate: "audio_tags", interval: { start_s: 0, end_s: 1 }, value: { top5: [["Aircraft", 0.4], ["Wind", 0.1]] }, state: "inferred" }] }))
  const report = analysisReport({ shot, facts })
  assert.deepEqual(report.findings.map((finding) => [finding.kind, finding.severity]), [["camera", "minor"], ["text", "major"]], "a lost track is not a finding: a subject driving away shrinks the same way")
  assert.match(report.findings[1].what, /The text "FOR SALE" is not drawn right: it reads "FOR SAEL"/)
  assert.deepEqual(report.jumps, [2])
  assert.ok(report.lines.some((line) => /biplane: the tracker lost it at 3\.5 s .*look there/.test(line)))
  assert.ok(report.lines.some((line) => /Possible view jump \(a cut inside the take\) at 2 s: unconfirmed/.test(line)))
  assert.ok(report.lines.some((line) => /Sound heard \(tags\): 0-1 s: Aircraft, Wind/.test(line)))
  // A still camera planned and a camera measured still say nothing; unknown facts say nothing either.
  assert.deepEqual(analysisReport({ shot: { plan: { camera: "tracking alongside" } }, facts }).findings.map((finding) => finding.kind), ["text"])
  assert.deepEqual(analysisReport({ shot, facts: facts.map((fact) => ({ ...fact, state: "unknown" })) }).findings, [])
})

test("travel against the background comes per subject from the analysis's boxes and flow: only sustained, and the edge in frame when the box is cut off", () => {
  // Forward to the left at 10% of the width a second for 2 s, a pause, then back to the right at 12%.
  const x = (t) => t < 2 ? 600 - 100 * t : t < 2.5 ? 400 : 400 + 120 * (t - 2.5)
  const moving = subjectTravel(analysis({ subjects: { "red hatchback": x } }))
  assert.deepEqual(moving["red hatchback"], [{ at: 0.25, side: "left", speed: 10 }, { at: 2.75, side: "right", speed: 12 }])
  // A camera panning with the subject: its box stands still while the background flows left.
  const panned = analysis({ subjects: { taxi: () => 500 } })
  panned.facts.series.flow = panned.facts.series.flow.map((pair) => ({ ...pair, dx_px_s: -150 }))
  assert.deepEqual(subjectTravel(panned).taxi.map((stretch) => stretch.side), ["right"])
  // A lone half-second jerk is not travel.
  assert.deepEqual(subjectTravel(analysis({ subjects: { van: (t) => t >= 1 && t < 1.5 ? 500 + 300 * (t - 1) : t < 1 ? 500 : 650 } })).van, [])
})

test("a track point timed far past the take is read only as far as the take runs", async (t) => {
  const result = analysis({ subjects: { "red hatchback": (time) => 600 - 100 * time } })
  result.facts.series.tracks["red hatchback"].push({ t: 1e9, area: 0.2, bbox: [0, 300, 300, 500], obj_logit: 9, lost: false })
  // Stepping half a second at a time up to 1e9 s would hold the thread for good, so it runs on a worker this test can stop.
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.module).then(({ subjectTravel }) => parentPort.postMessage(subjectTravel(workerData.result)));
  `, { eval: true, workerData: { module: new URL("../src/clip-analysis.js", import.meta.url).href, result } })
  t.after(() => worker.terminate())
  const [moving] = await once(worker, "message", { signal: AbortSignal.timeout(20000) })
  assert.deepEqual(moving["red hatchback"], [{ at: 0.25, side: "left", speed: 10 }])
})

test("with the clip analysis the supervisor tells backwards travel and a turn around from a misread front, and a front that flips across a view jump is the view jumping", async (t) => {
  const workspace = await project(t)
  const frames = async (times) => times.map((time) => `.nurel/continuity/frames/x-${time}.png`)
  const facing = (fronts) => ({ model: "nurel/vision", ask: async (question, pictures) => {
    if (!/FRONT <subject>/.test(question)) return '{"ends":"the car at the kerb"}'
    const at = Number(/x-([\d.]+)\.png$/.exec(pictures[0])[1])
    return Object.entries(fronts(at)).map(([subject, front]) => `FRONT ${subject}: ${front}`).join("\n")
  } })
  const bible = async (plan, names) => {
    await superviseTake({ workspace, shot: shot(`view-0-${plan.padEnd(8, "0").slice(0, 8)}`, { plan: { plan, number: 1, camera: "static" } }), session: "ses_main", reader: { model: "v", ask: async () => `{"subjects":[${names.map((name) => `{"name":"${name}","look":"plain"}`).join(",")}]}` } })
  }
  const run = async (plan, id, fronts, result) => {
    const asked = []
    await superviseTake({ workspace, shot: shot(id, { plan: { plan, number: 2, camera: "tracking" } }), session: "ses_main", reader: facing(fronts), frames,
      analyze: async (query) => { asked.push(query); return result } })
    return { asked, mine: (await readBible(workspace, plan)).findings.filter((finding) => finding.shot === id) }
  }
  // It drives forward to the left, then reverses to the right, its nose to the left all along.
  await bible("park", ["red hatchback"])
  const reverse = await run("park", "view-1-aaaaaaa1", () => ({ "red hatchback": "left" }), analysis({ subjects: { "red hatchback": (time) => time < 2 ? 600 - 100 * time : time < 2.5 ? 400 : 400 + 120 * (time - 2.5) } }))
  assert.deepEqual(reverse.asked[0].subjects, ["red hatchback"])
  assert.deepEqual(reverse.mine.map((finding) => [finding.kind, finding.severity, finding.at]), [["direction", "major", 2.75]])
  assert.match(reverse.mine[0].what, /^The red hatchback travels backwards: it moves right across the picture \(12%\/s against the background, measured\) while its front points left \(seen\)/)
  // Asked to reverse, it is the plan: neither the measured check nor a model's own finding says it is wrong.
  const planned = await (async () => {
    const id = "view-5-aaaaaaa5"
    await superviseTake({ workspace, shot: shot(id, { prompt: "The red hatchback reverses slowly into the bay, rear first", plan: { plan: "park", number: 3, camera: "static" } }), session: "ses_main", frames,
      reader: { model: "v", ask: async (question) => /FRONT <subject>/.test(question) ? "FRONT red hatchback: left" : '{"severity":"major","at":3,"kind":"direction","what":"The hatchback travels backwards."}' },
      analyze: async () => analysis({ subjects: { "red hatchback": (time) => 300 + 120 * time } }) })
    return (await readBible(workspace, "park")).findings.filter((finding) => finding.shot === id)
  })()
  assert.deepEqual(planned, [])
  // A taxi heading right swings round and heads left: its front and its travel both reverse.
  await bible("road", ["yellow taxi"])
  const turn = await run("road", "view-2-aaaaaaa2", (at) => ({ "yellow taxi": at < 2.5 ? "right" : "left" }), analysis({ subjects: { "yellow taxi": (time) => time < 2.5 ? 300 + 150 * time : 675 - 150 * (time - 2.5) } }))
  assert.deepEqual(turn.mine.map((finding) => [finding.kind, finding.severity]), [["direction", "major"]])
  assert.match(turn.mine[0].what, /^The yellow taxi turns around within the take: its front points right at .*left at .*\(seen frame by frame\), and it travels right then left across the picture \(measured\)/)
  // Its front flips but it keeps travelling right: a misread front, minor.
  const misread = await run("road", "view-3-aaaaaaa3", (at) => ({ "yellow taxi": at < 2.5 ? "right" : "left" }), analysis({ subjects: { "yellow taxi": (time) => 200 + 120 * time } }))
  assert.deepEqual(misread.mine.map((finding) => [finding.severity, finding.what.slice(0, 31)]), [["minor", "The yellow taxi may turn around"]], "where it travels fastest its front reads right: not backwards")
  // The view jumps at 2 s: no direction is read across it, and the flip is the view jumping.
  const jumped = analysis({ subjects: { "yellow taxi": (time) => 500 }, facts: [{ predicate: "scene_discontinuity", subject: null, interval: { start_s: 2, end_s: 2.125 }, value: true, state: "inferred" }] })
  const jump = await run("road", "view-4-aaaaaaa4", (at) => ({ "yellow taxi": at < 2 ? "right" : "left" }), jumped)
  assert.deepEqual(jump.mine.map((finding) => [finding.kind, finding.severity, finding.at]), [["camera", "minor", 2]])
  assert.match(jump.mine[0].what, /^The view seems to jump across the line at 2 s/)
})

test("a supervisor's answer is read from a code fence too, line by line or as one JSON block", () => {
  assert.deepEqual(parseAnswer('```json\n{"severity":"major","at":1,"kind":"identity","what":"It changes."}\n{"ends":"a car"}\n```').findings.map((finding) => finding.what), ["It changes."])
  const block = parseAnswer('```json\n{\n  "findings": [\n    {"severity": "minor", "at": null, "kind": "light", "what": "The light dims."}\n  ],\n  "subjects": [{"name": "car", "look": "red"}],\n  "ends": "the car parked"\n}\n```')
  assert.deepEqual([block.findings.map((finding) => finding.what), block.subjects.map((subject) => subject.name), block.ends], [["The light dims."], ["car"], "the car parked"])
})

test("a switch in depth triggers one closer look across the cast, without guessing physics across a gap", async () => {
  const check = async ({ prompt = "A crane flies past a dancer", jumps, missing, side, camera = "static", unavailable } = {}) => {
    const samples = []
    const findings = await headingCheck({ shot: { prompt, plan: { camera } }, length: 5, jumps,
      bible: { subjects: [{ name: "crane" }, { name: "dancer" }] },
      frames: async (times) => {
        samples.push(times)
        if (unavailable && samples.length === 2) throw new Error("decoder stopped")
        return times.map(String)
      },
      reader: { ask: async (_, [time]) => {
        const front = Number(time) === missing ? "not seen" : Number(time) === side ? "left" : Number(time) < 2.1 ? "toward" : "away"
        return `FRONT crane: ${front}\nFRONT dancer: ${front}`
      } } })
    return { samples, findings }
  }
  const result = await check({ prompt: "A crane and a dancer, no cuts, no turning around" })
  assert.deepEqual(result.samples, [[0.5, 1.5, 2.5, 3.5, 4.5], [1.75, 2, 2.25]])
  assert.deepEqual(result.findings.map((item) => [item.kind, item.severity, item.at]), Array(2).fill(["tracking", "major", 2.25]))
  assert.match(result.findings[0].what, /2–2.25 s.*crane/)
  assert.match(result.findings[1].what, /dancer/)
  assert.deepEqual((await check({ side: 2 })).findings, [])
  for (const input of [{ prompt: "The dancer turns around" }, { camera: "orbit the dancers" }, { prompt: "Cut to a new angle" }]) {
    const allowed = await check(input)
    assert.equal(allowed.samples.length, 1)
    assert.deepEqual(allowed.findings, [])
  }
  for (const input of [{ missing: 1.5 }, { missing: 2 }, { unavailable: true }, { jumps: [2] }]) {
    const uncertain = await check(input)
    assert.equal(uncertain.findings.length, 2)
    assert.ok(uncertain.findings.every((item) => item.severity === "minor" && item.kind === (input.jumps ? "camera" : "tracking")))
  }
})

test("a disputed or incomplete review never becomes the visual reference for the next take", async (t) => {
  const workspace = await project(t)
  const review = async (id, answer) => superviseTake({ workspace, shot: shot(id, { prompt: "A white heron", plan: { plan: "bird", number: 1 } }),
    session: "ses_main", reader: { model: "vision", ask: async () => answer } })
  await review("view-1-aaaaaaaa", "all good")
  assert.equal((await readBible(workspace, "bird")).takes["view-1-aaaaaaaa"].checked, "unreviewed")
  await review("view-2-bbbbbbbb", '{"severity":"major","kind":"physics","what":"The bird walks above the water."}\n{"subjects":[{"name":"bird","look":"blue"}],"look":"dusk"}')
  await review("view-3-cccccccc", '{"severity":"minor","kind":"identity","what":"The feathers change."}\n{"subjects":[{"name":"bird","look":"yellow"}]}')
  const disputed = await readBible(workspace, "bird")
  assert.deepEqual(disputed.subjects, [])
  assert.equal(disputed.look, null)
  assert.equal(disputed.findings.length, 2)
  assert.equal((await composeGate(workspace, ["view-1-aaaaaaaa", "view-2-bbbbbbbb"])).blocked.length, 2)
  await review("view-4-dddddddd", '{"subjects":[{"name":"bird","look":"white"}],"look":"midday"}')
  const clean = await readBible(workspace, "bird")
  assert.equal(clean.subjects[0].look, "white")
  assert.equal(clean.subjects[0].ref.shot, "view-4-dddddddd")
})

test("an unfinished background review after a restart cannot silently clear composition", async (t) => {
  const workspace = await project(t)
  const id = "view-1-aaaaaaaa"
  const folder = path.join(workspace, ".nurel", "continuity")
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, "dance.json"), JSON.stringify({ version: 1, plan: "dance", takes: { [id]: { checked: "pending" } }, findings: [] }))
  const gate = await composeGate(workspace, [id])
  assert.match(gate.blocked[0], /unreviewed:view-1-aaaaaaaa .*review has not finished/)
})

test("the same lateral direction can hide an unexplained front-to-rear switch in angled views", async () => {
  const check = (middle) => headingCheck({
    shot: { prompt: "A mechanical bird glides past the lens", sheetTimes: [1.5, 2.25] },
    bible: { subjects: [{ name: "bird" }] }, frames: async (times) => times.map(String),
    reader: { ask: async (_, [time]) => {
      const view = time === "2.06" ? middle : Number(time) < 2 ? "front" : "rear"
      return `FRONT bird: right, VIEW: ${view}`
    } },
  })
  const [finding] = await check("rear")
  assert.deepEqual([finding.kind, finding.severity, finding.at], ["tracking", "major", 2.06])
  assert.deepEqual(await check("side"), [])
  assert.match((await check("unclear"))[0].what, /Transition unverified/)
})

test("a subject name contained in a second name never borrows the other heading", async () => {
  const findings = await headingCheck({
    shot: { sheetTimes: [1, 2] }, bible: { subjects: [{ name: "fox" }, { name: "fox cub" }] },
    frames: async (times) => times.map(String),
    reader: { ask: async (_, [time]) => `FRONT fox cub: ${Number(time) < 1.5 ? "away" : "toward"}\nFRONT fox: away` },
  })
  assert.equal(findings.length, 1)
  assert.match(findings[0].what, /fox cub changes/)
})

test("the vision role handles images when only a fallback in main's chain sees them", async () => {
  const { visionBacking } = await import("../src/vision.js")
  const models = {
    main: { id: "@main", vision: true, gateway: { role: "main", serves: "deepseek", state: "ready", images: "other" } },
    vision: { id: "@vision", vision: true, gateway: { role: "vision", serves: "qwen4", state: "ready", images: "serving" } },
  }
  const registry = { main: "lab/main", specialists: {}, providers: { lab: { kind: "nurel", models } } }
  assert.deepEqual(visionBacking(registry), { gateway: true, model: "lab/vision" })
  models.main.gateway.images = "serving"
  assert.deepEqual(visionBacking(registry), { gateway: true, model: "lab/vision" })
  models.vision.gateway.state = "offline"
  assert.deepEqual(visionBacking(registry), { main: true, model: "lab/main" })
  models.main.gateway.images = models.vision.gateway.images = "none"
  assert.equal(visionBacking(registry), undefined)
})

test("a dead review can be retried without treating an interrupted check as passed", async (t) => {
  const { videoReviewHolds } = await import("../src/continuity.js")
  const workspace = await project(t)
  const folder = path.join(workspace, ".nurel", "continuity")
  await mkdir(folder, { recursive: true })
  const takes = { lost: { at: 1, checked: "pending", hashes: ["old"] }, active: { at: Date.now(), checked: "pending", hashes: ["new"] } }
  await writeFile(path.join(folder, "pending.json"), JSON.stringify({ version: 1, plan: "pending", takes, findings: [] }))
  const holds = await videoReviewHolds(workspace)
  assert.deepEqual([...holds.keys()], ["old", "new"])
  assert.equal((await continuityByShot(workspace)).get("lost").checked, "unreviewed")
  assert.match((await composeGate(workspace, ["lost"])).blocked[0], /unreviewed:lost/)
})

test("a clip without a sheet uses ordered frames and unrelated facts cannot qualify motion", async (t) => {
  const workspace = await project(t)
  const id = "view-1-aaaaaaaa"
  const frames = ["first.png", "middle.png", "end.png", "sound.png"]
  const asked = []
  await superviseTake({ workspace, shot: shot(id, { sheetTimes: undefined, frames, times: [0, 1, 2] }),
    analyze: async () => analysis({ facts: [{ predicate: "camera_motion", state: "unknown" }, { predicate: "text_read", state: "observed", value: { text: "hello" } }] }),
    reader: { model: "vision", ask: async (question, pictures) => { asked.push({ question, pictures }); return '{"ends":"Still rolling."}' } } })
  assert.equal((await continuityByShot(workspace)).get(id).analysis, "unavailable")
  assert.deepEqual(asked[0].pictures.map((file) => path.basename(file)), frames.slice(0, 3))
  assert.match(asked[0].question, /samples in time order/)
})

test("the continuity reviewer receives the actual frames either side of a join and the sound measurements", async (t) => {
  const workspace = await project(t)
  const questions = []
  const reader = { model: "reader", async ask(question, pictures) {
    questions.push({ question, pictures })
    return '{"ends":"Both commuters stop."}'
  } }
  await superviseTake({ workspace, reader, shot: shot("view-7-cccccccc", {
    frames: ["sheet.png", "first.png", "last.png", "join.png", "audio.png"],
    joinPicture: 4, cuts: ["5 seconds: right to left"], soundTable: "silence at 5 seconds",
  }) })
  assert.deepEqual(questions[0].pictures.map((file) => path.basename(file)), ["sheet.png", "first.png", "join.png"])
  assert.match(questions[0].question, /Picture 3 shows.*5 seconds: right to left/)
  assert.match(questions[0].question, /silence at 5 seconds/)
})

test("brief direct vision retries an empty answer once and respects refusals and full reviews", async (t) => {
  const workspace = await project(t)
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, { version: 1, main: "local/reader", specialists: {}, providers: { local: {
    kind: "openai-compatible", baseURL: "http://reader.invalid/v1", models: { reader: { id: "reader", tools: true, vision: true } },
  } } })
  const reader = await visionReader({ registry, workspace, env: {} })
  const budgets = []
  const ask = (reason, brief) => reader.ask("Check the scene", [], async (url, init) => {
    budgets.push(JSON.parse(init.body).max_tokens)
    return Response.json({ choices: [{ message: { content: "" }, finish_reason: reason }] })
  }, undefined, { brief })
  await assert.rejects(ask("length", true), /returned no text/)
  await assert.rejects(ask("content_filter", true), /returned no text/)
  await assert.rejects(ask("length", false), /returned no text/)
  assert.deepEqual(budgets, [VISION_TOKENS, VISION_ROOM, VISION_TOKENS, VISION_ROOM])
})
