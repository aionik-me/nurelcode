import { test } from "node:test"
import assert from "node:assert/strict"
import { continuitySupervisor, framesContext, gridNote, motionSummary, parseSubject, shotQuestion } from "../src/app-shot.js"

test("an agent's question is asked after the subject check, and the physical lens follows unless lens is look", () => {
  const asked = shotQuestion({ question: "Are there oil stains around the props?", lens: "look", context: " It is captured at 2× scale for detail." })
  assert.match(asked, /^Start with one line, exactly "Subject: visible", "Subject: partly visible" or "Subject: not in view": whether what the question below asks about is in this shot and framed well enough to answer\. If it is not in view, say what the shot shows instead and do not answer the question as if it were\.\nQuestion: Are there oil stains around the props\? It is captured at 2× scale for detail\.\nThen, beyond the question, list anything else that looks wrong: broken or overlapping layout[^\n]+\nGive any position as \(x, y\) on a 0-1000 grid of the picture[^\n]+$/)
  const both = shotQuestion({ question: "Are there oil stains around the props?", lens: "both" })
  assert.ok(both.startsWith("Start with one line"), "relevance comes first")
  const [lens, grid] = both.split("\n").slice(-2)
  assert.match(grid, /^Give any position as \(x, y\) on a 0-1000 grid/, "every position comes on one grid, whichever model answers")
  for (const check of ["floating or sunk", "passing through walls, floors or each other", "cannot fit through the opening it must use", "scale wrong against doors, people or vehicles",
    "missing support", "obstacles blocking a movement path", "camera clipping into geometry", "hidden behind something", "its location", "confidence", "only real findings"])
    assert.ok(lens.includes(check), check)
  // A narrow question still asks for the scene's other problems, shadows and textures among them.
  assert.match(both, /\nQuestion: Are there oil stains around the props\?\nThen, beyond the question, list anything else that looks wrong in the scene: objects without a contact shadow[^\n]+Other problems: none[^\n]*\nThis is a 3D or interactive scene/)
  // Without a question there is no subject to check: the default look at what rendered, and the lens.
  const plain = shotQuestion({ lens: "both" })
  assert.match(plain, /^This is a screenshot of a web app under development\. [^\n]+\nThen, beyond the question, list anything else that looks wrong in the scene[^\n]+\nThis is a 3D or interactive scene: also check its physical plausibility/)
  assert.doesNotMatch(plain, /Subject:/)
  assert.equal(shotQuestion({ lens: "physical" }), `${lens}\n${grid}`, "physical alone asks only the physical check")
  assert.match(shotQuestion({ question: "Does the plane fit?", lens: "physical" }), /^Start with one line[^\n]+\nQuestion: Does the plane fit\?\nThis is a 3D or interactive scene/)
  assert.doesNotMatch(shotQuestion({ lens: "look" }), /physical/)
})

test("a caller reading the frames itself is reminded of the subject check and the lens instead", () => {
  assert.equal(shotQuestion({ question: "Is the biplane visible?", lens: "look", native: true }),
    "First check that what you ask about is in view and framed well enough to judge: a shot without it answers nothing, so reframe it and take it again.")
  assert.match(shotQuestion({ lens: "both", native: true }), /^This is a 3D or interactive scene: also check its physical plausibility/)
  assert.equal(shotQuestion({ lens: "look", native: true }), "")
})

test("a description that places things says its numbers are on the 0-1000 grid, with the page's pixels when it shows the whole page", () => {
  const view = { width: 1280, height: 800 }
  // A Qwen-VL answer for a 1280×800 shot: the tail wheel drawn at about (433, 615) px.
  assert.equal(gridNote("All three wheels sit on the floor (tail wheel ≈340,780).", view),
    "All three wheels sit on the floor (tail wheel ≈340,780).\n(Positions are on a 0-1000 grid of the picture; in the 1280×800 page, x × 1.28 and y × 0.8 give CSS pixels.)")
  assert.equal(gridNote("Frames 1, 2 and 3 match.", view), "Frames 1, 2 and 3 match.", "a list of numbers is no position")
  assert.equal(gridNote("The hull is red (220, 30, 30).", view), "The hull is red (220, 30, 30).", "nor is a colour")
  assert.match(gridNote("The wheel is at [338, 769].", view), /\n\(Positions are on a 0-1000 grid of the picture; /, "a bracketed pair is one")
  assert.equal(gridNote("Sunk wheel at (500, 640).", { ...view, region: { x: 0, y: 0, w: 400, h: 300 } }), "Sunk wheel at (500, 640).\n(Positions are on a 0-1000 grid of the picture.)")
  assert.equal(gridNote("Nothing is out of place.", view), "Nothing is out of place.")
})

test("the subject line is read from the describer's first line, as plain text or markdown", () => {
  assert.equal(parseSubject("Subject: not in view\nThe shot shows the hangar from outside; no workbench, barrels or fuel drum are visible."), "not in view")
  assert.equal(parseSubject("\n**Subject: Not in view** – the camera faces the doors."), "not in view")
  assert.equal(parseSubject("Subject: partly visible\nThe left wing is cut off."), "partly")
  assert.equal(parseSubject("Subject: visible\nThe biplane sits on the floor."), "visible")
  assert.equal(parseSubject("- Subject — visible"), "visible")
  // Only the first line counts: a describer that skipped it says nothing about the subject.
  assert.equal(parseSubject("Short answer: No – there are no such patches.\nSubject: not in view"), undefined)
  assert.equal(parseSubject("The vision model could not describe it: timeout"), undefined)
  assert.equal(parseSubject(undefined), undefined)
})

test("motion captions state each frame's binding: an owned frame its exact time, a real-time frame its request and capture interval, never before an input its capture crosses", () => {
  const plan = { scenario: { name: "roll" }, expectations: [{ id: "banks", requested: true, look: "Which way is it banking?" }] }
  const samples = [59, 60, 66, 67].map((tick) => ({ tick, t: tick * 16.6 }))
  // roll-in applied at 1001.6 ms, inside the first real-time capture (984.2 to 1123.5 ms).
  const trace = { scenario: { steps: [{ name: "roll-in", atMs: 1000, appliedMs: 1001.6, tick: 60, applied: true }] },
    frames: [{ tick: 59, binding: "bracketed", events: [{ id: "banks", role: "onset" }] }, { tick: 66, binding: "bracketed", events: [] }] }
  const real = framesContext(plan, samples, [{ tick: 59, pageMs: [984.2, 1123.5], bracket: { before: 59, after: 67, latencyMs: 2 } }, { tick: 66, pageMs: [1095.6, 1190] }], trace)
  assert.match(real.context, /Frame 1: asked for at 0\.98 s, captured between 0\.98 s and 1\.12 s, across roll-in \(at 1\.00 s\): it may show the state before or after it;/)
  assert.doesNotMatch(real.context, /before the first input/)
  assert.match(real.context, /Frame 2: asked for at 1\.10 s, captured between 1\.10 s and 1\.19 s, 94 to 188 ms after roll-in\./)
  assert.match(real.context, /Frame 1: Which way is it banking\?/)
  // Owned frames keep their exact time; one whose capture check saw the state move says so.
  const owned = { ...trace, frames: [{ tick: 59, binding: "exact", events: [] }, { tick: 67, binding: "bracketed", bindingReason: "stability failure (numeric) at tick 66", events: [] }] }
  const exact = framesContext(plan, samples, [{ tick: 59, check: { matched: true } }, { tick: 67, check: { matched: false } }], owned)
  assert.match(exact.context, /Frame 1: 0\.98 s exactly, before the first input; Frame 2: 1\.11 s, 111 ms after roll-in, though the page may have moved before the picture was taken\./)
})

test("the tool's motion summary gives a bracketed frame its request time and bracket, not a point time before an input it crosses", () => {
  const trace = { overall: "pass", level: "response", verdicts: [], omitted: [], budget: { attempts: { used: 3, limit: 16 }, bytes: { used: 2048, limit: 25165824 }, skippedChecks: [] },
    claims: { clock: "real", observation: { boundary: "page-frame", gapMs: { median: 16.6, max: 18 } }, stability: { pause: { checked: 0, failed: 0 }, capture: { checked: 0, failed: 0 }, pixels: { checked: 0, failed: 0 } },
      replay: { status: "not-attempted" }, renderer: "test", assumptions: [] },
    scenario: { steps: [{ name: "roll-in", atMs: 1000, appliedMs: 1001.6, tick: 60, applied: true }] },
    frames: [{ frame: "view-1-0123abcd.png", tick: 59, atMs: 979.4, after: undefined, events: [], binding: "bracketed", bindingReason: "real time", bracket: [59, 67], latencyMs: 2.1 }] }
  const summary = motionSummary({ trace, notes: {}, tickTimes: new Map([[59, 979.4], [67, 1112.2]]) })
  assert.equal(summary.frames[0], "view-1-0123abcd.png: asked at 979.4 ms, shown between ticks 59 and 67 (979.4–1112.2 ms), across roll-in (at 1002 ms): it may show the state before or after it; binding bracketed (real time, latency 2.1 ms)")
})

test("the continuity supervisor asks again only when the model answered nothing or the connection failed, never after a refusal", async (t) => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = (await import("node:path")).default
  const { saveRegistry, validateRegistry } = await import("../src/registry.js")
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-supervisor-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const data = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  data.providers.lan.models.glm.id = "glm"
  data.providers.lan.baseURL = "http://supervisor.invalid/v1"
  await saveRegistry(path.join(folder, "workflow.json"), validateRegistry(data))
  const answer = (text) => Response.json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] })
  const supervise = async (answers) => {
    const asked = []
    const transport = async (url) => {
      asked.push(String(url))
      const next = answers[asked.length - 1]
      return typeof next === "function" ? next() : next
    }
    const supervisor = await continuitySupervisor({ registry: path.join(folder, "workflow.json"), workspace: folder, env: {}, transport })
    const result = await supervisor.ask("Is the take consistent?").then((text) => text, (error) => error)
    return { asked: asked.length, result }
  }
  const refused = await supervise([Response.json({ error: { code: "insufficient_credit", message: "no credit left" } }, { status: 402 })])
  assert.deepEqual([refused.asked, refused.result instanceof Error], [1, true], "a 402 is not asked again")
  const quota = await supervise([Response.json({ error: { message: "quota exceeded" } }, { status: 429 })])
  assert.equal(quota.asked, 1)
  const empty = await supervise([answer(""), answer("VERDICT: consistent")])
  assert.deepEqual([empty.asked, empty.result], [2, "VERDICT: consistent"])
  const dropped = await supervise([() => { throw new TypeError("fetch failed") }, answer("VERDICT: consistent")])
  assert.deepEqual([dropped.asked, dropped.result], [2, "VERDICT: consistent"])
})
