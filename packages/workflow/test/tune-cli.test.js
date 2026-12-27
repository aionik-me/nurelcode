import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { runRecord } from "../src/headless-run.js"
import { appendTiming } from "../src/timing-log.js"
import { saveRegistry } from "../src/registry.js"
import { endTune, recordSuggestions, startTune } from "../src/tune-triggers.js"
import { adoptOverlay } from "../src/tuning.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { GLM, sampleOverlay } from "./fixtures/tuning-overlay.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

function run(workspace, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--registry", path.join(workspace, ".nurel", "workflow.json"), "--workspace", workspace, ...args], { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("close", (code) => resolve({ code, output, errors }))
  })
}

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-tune-cli-"))
  removeLast(t, directory)
  await saveRegistry(path.join(directory, ".nurel", "workflow.json"), teamRegistry())
  return directory
}

test("tune show, set, log and undo report and change what is in use, suggested and recorded", async (t) => {
  const directory = await workspace(t)
  const registryFile = path.join(directory, ".nurel", "workflow.json")
  const empty = await run(directory, ["tune", "show"])
  assert.equal(empty.code, 0, empty.errors)
  assert.equal(empty.output, "No tuning overlay is in use.\nNo tuning is suggested.\nIdle policy: suggest (nurelcode tune set --idle suggest|run).\n")
  assert.match((await run(directory, ["tune", "set", "--idle", "run"])).output, /^Idle policy: run\. A suggested model is tuned in the background/)
  assert.equal((await run(directory, ["tune", "set", "--idle", "often"])).code, 1)
  await adoptOverlay(registryFile, GLM, { files: sampleOverlay(), editor: "lan/glm", roles: ["coder"], at: Date.parse("2026-10-23T09:30:00Z") })
  await recordSuggestions(registryFile, { suggestions: [{ model: "qwen3.8:27b", roles: ["coder"], cause: "new-model", reasons: ["the team started using it"] }] })
  const shown = await run(directory, ["tune", "show"])
  assert.match(shown.output, /^Tuning overlays in use:\n {2}\/weights\/glm\.gguf \(lan\/glm, lan\/code-review-slot-1, lan\/glm-coder-slot-2\): v1, pending-probe, adopted 2026-10-23 09:30\nSuggested:\n {2}qwen3\.8:27b: the team started using it\nIdle policy: run/)
  assert.deepEqual(JSON.parse((await run(directory, ["tune", "show", "--json"])).output).overlays.map((item) => item.version), [1])
  assert.equal((await run(directory, ["tune", "log"])).output, "2026-10-23 09:30  /weights/glm.gguf  adopted v1 over none (pending-probe; coder; editor lan/glm)\n")
  assert.match((await run(directory, ["tune", "probe"])).output, /Replay pending.*no recorded tasks/)
  const undone = await run(directory, ["tune", "undo", "--model", "lan/glm-coder-slot-2"])
  assert.equal(undone.code, 0, undone.errors)
  assert.match(undone.output, /^Undid tuning v1 for \/weights\/glm\.gguf; no overlay is in use now\. It applies from the next session/)
  assert.match((await run(directory, ["tune", "undo"])).output, /^No tuning overlay is in use for \/weights\/glm\.gguf; nothing to undo\./)
  assert.match((await run(directory, ["tune", "log", "--model", "/weights/glm.gguf"])).output, /undid v1; none in use\n$/)
})

test("tune without a recorded run refuses with how to record one; --evidence-only builds the pack from a named run", async (t) => {
  const directory = await workspace(t)
  const refused = await run(directory, ["tune", "--role", "coder"])
  assert.equal(refused.code, 1)
  assert.match(refused.errors, /There is no recorded run of \/weights\/glm\.gguf to tune from\.\nRecord a few runs of real work first: nurelcode run --record \.nurel\/records\/NAME -- run --format json "the task"/)
  const record = path.join(directory, "runs", "one")
  await mkdir(record, { recursive: true })
  await writeFile(path.join(record, "transcript.jsonl"), `${JSON.stringify({ type: "text", part: { text: "Done." } })}\n`)
  await writeFile(path.join(record, "record.json"), JSON.stringify(runRecord({ registry: teamRegistry(), versions: { nurelcode: "0.7.0" }, args: ["run", "x"], exitCode: 0 })))
  const built = await run(directory, ["tune", "--role", "coder", "--record", record, "--evidence-only"])
  assert.equal(built.code, 0, built.errors)
  const [, folder] = /: (\S+)\n$/.exec(built.output)
  t.after(() => rm(path.dirname(folder), { recursive: true, force: true }))
  assert.match(built.output, /^Evidence for \/weights\/glm\.gguf \(run-1, outcomes, guards; roles coder\): /)
  assert.deepEqual((await readdir(folder)).sort(), ["README.md", "guards.md", "library", "outcomes.md", "prompts", "rollouts"])
  // What the model's server reported about thinking continuity joins the evidence once there is some.
  await appendTiming(directory, { kind: "model", at: Date.now(), ms: 5, agent: "nurel", reference: "lan/glm", reasoningTokens: 200, thinking: { mode: "observe", usage: { v: 1, segments: 2 } } })
  const reported = await run(directory, ["tune", "--role", "coder", "--record", record, "--evidence-only"])
  const [, again] = /: (\S+)\n$/.exec(reported.output)
  t.after(() => rm(path.dirname(again), { recursive: true, force: true }))
  assert.match(reported.output, /\(run-1, outcomes, guards, continuity; roles coder\)/)
  assert.match(await readFile(path.join(again, "continuity.md"), "utf8"), /1 carried a thinking continuity report \(observe 1\)/)
  // A tune that runs (in this process, for the test) keeps a second one from starting.
  const registryFile = path.join(directory, ".nurel", "workflow.json")
  await startTune(registryFile, GLM)
  t.after(() => endTune(registryFile))
  const second = await run(directory, ["tune", "--role", "coder", "--record", record])
  assert.equal(second.code, 1)
  assert.match(second.errors, /A tune of \/weights\/glm\.gguf runs now \(process \d+, since \d\d:\d\d\); run nurelcode tune again once it ends/)
})

test("tune's evidence holds only what came after the model took over its name, not what the model before it did", async (t) => {
  const directory = await workspace(t)
  const registryFile = path.join(directory, ".nurel", "workflow.json")
  const record = path.join(directory, "runs", "one")
  await mkdir(record, { recursive: true })
  await writeFile(path.join(record, "transcript.jsonl"), `${JSON.stringify({ type: "text", part: { text: "Done." } })}\n`)
  await writeFile(path.join(record, "record.json"), JSON.stringify(runRecord({ registry: teamRegistry(), versions: { nurelcode: "0.7.0" }, args: ["run", "x"], exitCode: 0 })))
  // The model before the swap answered under the same reference: its cut-off reply and guard trip are not this model's.
  const swapped = Date.now() - 60000
  await appendTiming(directory, { kind: "model", at: swapped - 1000, ms: 5, agent: "nurel", reference: "lan/glm", finish: "length", session: "ses_old" })
  await appendTiming(directory, { kind: "guard", at: swapped - 900, ms: 0, agent: "nurel", session: "ses_old", guard: "thinking", outcome: "reissued" })
  await appendTiming(directory, { kind: "model", at: swapped + 1000, ms: 5, agent: "nurel", reference: "lan/glm", finish: "stop", session: "ses_new" })
  await recordSuggestions(registryFile, { since: { [GLM]: swapped } })
  const built = await run(directory, ["tune", "--role", "coder", "--record", record, "--evidence-only"])
  assert.equal(built.code, 0, built.errors)
  const [, folder] = /: (\S+)\n$/.exec(built.output)
  t.after(() => rm(path.dirname(folder), { recursive: true, force: true }))
  const guards = await readFile(path.join(folder, "guards.md"), "utf8")
  assert.match(guards, /From the timing log: 1 requests, 0 cut off at their output limit/)
  assert.match(guards, /Guard trips \(each is NurelCode correcting the model\):\n- none/)
})

test("tune's options are its own, and its role and model are checked before any work", async (t) => {
  const directory = await workspace(t)
  assert.match((await run(directory, ["list", "--editor", "lan/glm"])).errors, /--editor applies to tune/)
  assert.match((await run(directory, ["tune", "--role", "writer"])).errors, /--role is one of main, coder, reviewer/)
  assert.match((await run(directory, ["tune", "--model", "lan/nothing"])).errors, /lan\/nothing is neither a model alias/)
  assert.match((await run(directory, ["tune", "show", "--idle", "run"])).errors, /--idle applies to tune set/)
  assert.match((await run(directory, ["run", "--record", "a", "--record", "b", "--", "run", "x"])).errors, /A run keeps one record/)
})
