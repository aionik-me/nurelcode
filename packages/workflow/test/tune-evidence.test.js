import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runRecord } from "../src/headless-run.js"
import { buildEvidencePack, findRecords, recordModel, renderTranscript } from "../src/tune-evidence.js"
import { adoptOverlay, baseOverlay } from "../src/tuning.js"
import { soloRegistry } from "./fixtures/model-visible.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { GLM, sampleOverlay } from "./fixtures/tuning-overlay.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-tune-evidence-"))
  removeLast(t, directory)
  return directory
}

// A headless run's events as the runtime's run --format json prints them.
const events = [
  { type: "reasoning", part: { text: "I should look at the handler first." } },
  { type: "tool_use", part: { tool: "read", callID: "c1", state: { status: "completed", input: { filePath: "src/app.js" }, output: `${"x".repeat(50)}` } } },
  { type: "step_finish", part: { reason: "tool-calls", tokens: { input: 1200, output: 80, reasoning: 30, cache: { read: 1000 } } } },
  { type: "tool_use", part: { tool: "bash", callID: "c2", state: { status: "error", input: { command: "npm test" }, error: "Command failed: 1 test failing" } } },
  { type: "text", part: { text: "Done: the route works." } },
  { type: "step_finish", part: { reason: "stop", tokens: { input: 1500, output: 20, cache: { read: 1400 } } } },
  { type: "error", error: { name: "UnknownError", data: { message: "The operation timed out." } } },
]

// A run recorded as nurelcode run --record DIR saves it, for registry's main.
async function recordRun(directory, registry, at, lines = events) {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "transcript.jsonl"), `${lines.map((event) => JSON.stringify(event)).join("\n")}\nnot an event\n`)
  await writeFile(path.join(directory, "record.json"), JSON.stringify(runRecord({ registry, versions: { nurelcode: "0.7.0", runtime: "1.19.4" }, args: ["run", "--thinking", "Add the health route"],
    replies: [{ agent: "nurel", providerID: "lan", modelID: "glm", finish: "stop", tokens: {} }], exitCode: 0, at: new Date(at) })))
  return directory
}

test("a transcript reads in the editors' grammar: thinking, actions with their observation or error, each step's end and a failed session", () => {
  assert.equal(renderTranscript(events.map((event) => JSON.stringify(event)).join("\n")), [
    "[THINKING] I should look at the handler first.",
    `[ACTION] read({"filePath":"src/app.js"})`,
    `[OBSERVATION] ${"x".repeat(50)}`,
    "--- step 1 ends: tool-calls; 1200 tokens in (1000 cached), 80 out (30 thinking) ---",
    `[ACTION] bash({"command":"npm test"})`,
    "[ERROR] Command failed: 1 test failing",
    "[ASSISTANT] Done: the route works.",
    "--- step 2 ends: stop; 1500 tokens in (1400 cached), 20 out ---",
    "[ERROR] The operation timed out.",
  ].join("\n"))
  assert.equal(renderTranscript(JSON.stringify(events[1]), { observation: 10 }).split("\n")[1], "[OBSERVATION] xxxxxxxxxx…(+40 characters clipped)")
  const long = renderTranscript(Array.from({ length: 400 }, (_, index) => JSON.stringify({ type: "text", part: { text: `line ${index} ${"y".repeat(200)}` } })).join("\n"), { total: 10000 })
  assert.match(long, /^\[ASSISTANT\] line 0 /)
  assert.match(long, /characters clipped from the middle/)
  assert.match(long, /line 399 y+$/)
  assert.equal(renderTranscript("nothing here"), "(no events could be read from this transcript)")
})

test("a tune reads the model's runs recorded under .nurel/records, newest first, and says which it left out", async (t) => {
  const workspace = await folder(t)
  const records = path.join(workspace, ".nurel", "records")
  await recordRun(path.join(records, "old"), soloRegistry(), "2026-10-20T10:00:00Z")
  await recordRun(path.join(records, "new"), soloRegistry(), "2026-10-22T10:00:00Z")
  const other = soloRegistry()
  other.providers.lan.models.glm.id = "/weights/other.gguf"
  await recordRun(path.join(records, "other"), other, "2026-10-21T10:00:00Z")
  await mkdir(path.join(records, "empty"))
  assert.equal(recordModel(JSON.parse(await readFile(path.join(records, "new", "record.json"), "utf8"))), GLM)
  const found = await findRecords(workspace, GLM)
  assert.deepEqual(found.runs.map((run) => path.basename(run.folder)), ["new", "old"])
  assert.deepEqual(found.skipped.map((reason) => reason.replace(records, "<records>")).sort(), [
    "<records>/empty holds no record.json and transcript.jsonl from nurelcode run --record DIR -- run --format json MESSAGE",
    "<records>/other was recorded on /weights/other.gguf, not /weights/glm.gguf"])
  const named = await findRecords(workspace, GLM, [path.join(records, "old")])
  assert.deepEqual(named.runs.map((run) => path.basename(run.folder)), ["old"])
})

test("the evidence pack holds each run, the outcomes, the guards, each tuned role's prompt, the overlay in use and the model's lessons, each under its label", async (t) => {
  const directory = await folder(t)
  const registryFile = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  const scratch = path.join(directory, "scratch")
  await adoptOverlay(registryFile, GLM, { files: sampleOverlay(), lesson: { cue: "c", lesson: "l", evidence: "run-1 step 2", verdict: "helped" } })
  const runs = (await findRecords(directory, GLM, [await recordRun(path.join(directory, "run"), registry, "2026-10-22T10:00:00Z")])).runs
  const coder = registry.specialists["glm-coder"].model
  const pack = await buildEvidencePack({ scratch, registryFile, registry, workspace: directory, model: GLM, runs, base: await baseOverlay(registryFile, GLM),
    outcomes: [{ taskID: "task-1", model: coder, kind: "implement", profile: "standard", effort: null, tier: "T2", minutes: 12, requests: 30, toolCalls: 44, reviewRounds: 2, outcome: "merged", success: true, endedAt: 1 }],
    entries: [{ kind: "model", at: 1, session: "s", reference: coder, finish: "length" }, { kind: "guard", at: 1, guard: "thinking", outcome: "reissued", reference: coder }],
    observations: ["X-Nurel-Thinking: observe on 3 of 3 replies"] })
  assert.deepEqual(pack, { labels: ["run-1", "outcomes", "guards", "continuity"], roles: ["main", "coder", "reviewer"], prompts: ["main", "coder", "reviewer"], runs: 1, skipped: [] })
  const read = (name) => readFile(path.join(scratch, "context", name), "utf8")
  assert.match(await read("rollouts/run-1.md"), /^# run-1\n\nTask: Add the health route\nRecorded: 2026-10-22T10:00:00\.000Z · NurelCode 0\.7\.0\nOutcome: exit 0, last reply finished stop\n\n\[THINKING\]/)
  assert.match(await read("outcomes.md"), /\| task-1 \| implement \| standard \| default \| T2 \| 12 \| 30 \| 44 \| 2 \| merged \|/)
  assert.match(await read("guards.md"), /1 requests, 1 cut off at their output limit[\s\S]*- thinking:reissued: 1/)
  assert.match(await read("prompts/main.md"), /^# main's prompt on \/weights\/glm\.gguf\n\nAn overlay adds at most 1500 characters[\s\S]*You coordinate this workspace and its coding team\./)
  assert.match(await read("prompts/coder.md"), /You are glm-coder, a coding specialist/)
  assert.match(await read("prompts/reviewer.md"), /You are code-review, reviewing one exact candidate/)
  assert.doesNotMatch(await read("prompts/main.md"), /Guidance tuned for this model/, "a role's prompt is shown before any overlay")
  assert.equal(await read("overlay/tools.md"), `${sampleOverlay()["tools.md"]}\n`)
  assert.match(await read("library/EXPERIENCE.md"), /^## v1 · .* · pending-probe\ncue: c\n/)
  assert.match(await read("continuity.md"), /X-Nurel-Thinking: observe/)
  assert.match(await read("README.md"), /This tune edits: main, coder, reviewer\.[\s\S]*- rollouts\/run-1\.md[\s\S]*overlay in use \(version 1\)/)
  const coderOnly = await buildEvidencePack({ scratch: path.join(directory, "coder"), registryFile, registry, workspace: directory, model: GLM, roles: ["coder"] })
  assert.deepEqual([coderOnly.roles, coderOnly.prompts, coderOnly.labels], [["coder"], ["coder"], ["outcomes", "guards"]])
})
