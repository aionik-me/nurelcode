import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { openRecord, runRecord } from "../src/headless-run.js"
import { runGit, worktrees } from "../src/team-worktree.js"
import { EDITOR, runtimeSession } from "../src/tune-editor.js"
import { replayProbe } from "../src/tune-probe.js"
import { writeTuneSettings } from "../src/tune-triggers.js"
import { adoptHeld, adoptOverlay, heldOverlays, readOverlay, tuningHistory } from "../src/tuning.js"
import { seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { removeLast } from "./fixtures/remove-last.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { GLM } from "./fixtures/tuning-overlay.js"

async function fixture(t, held = false) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-probe-")))
  removeLast(t, workspace)
  const registry = teamRegistry()
  const registryFile = path.join(workspace, ".nurel", "workflow.json")
  const folder = path.join(workspace, ".nurel", "records", "run")
  await mkdir(folder, { recursive: true })
  await runGit(workspace, ["init", "-q"])
  await writeFile(path.join(workspace, "main.js"), "const value = 1\n")
  await runGit(workspace, ["add", "main.js"])
  await runGit(workspace, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial"])
  const args = ["run", "--thinking", "--format", "json", "Update the value. Verify with node --check main.js"]
  const recording = await openRecord(folder, args, workspace)
  await recording.save(runRecord({ registry, versions: {}, args, exitCode: 0 }))
  const record = JSON.parse(await readFile(path.join(folder, "record.json"), "utf8"))
  await writeFile(path.join(workspace, "main.js"), "local uncommitted change")
  await adoptOverlay(registryFile, GLM, { files: { "guidance/coder.md": "Original guidance." }, roles: ["coder"] })
  const overlay = await adoptOverlay(registryFile, GLM, { files: { "guidance/coder.md": "Candidate guidance." }, roles: ["coder"], held })
  return { registry, registryFile, workspace, version: overlay.version, model: GLM, runs: [{ folder, record }] }
}

const result = (output, more = []) => ({ code: 0, events: [{ type: "step_start", timestamp: 500 }, ...more,
  { type: "step_finish", timestamp: 1500, part: { reason: "stop", tokens: { input: 80, output } } }] })

test("paired replay uses the recorded commit, distinct worktrees, fresh sessions and a separate lane, then restores the parent on regression", async (t) => {
  const input = await fixture(t)
  const seen = []
  const session = async ({ folder, state, config, message }) => {
    const mission = config.agent[EDITOR].prompt
    seen.push({ folder, state, mission, message, model: config.model, value: await readFile(path.join(folder, "main.js"), "utf8") })
    const worse = mission.includes("Candidate guidance.")
    await writeFile(path.join(folder, "main.js"), worse ? "const value =" : "const value = 2")
    return worse ? result(90, [{ type: "tool_use", part: { state: { status: "error", error: "permission denied" } } }]) : result(20)
  }
  assert.equal((await replayProbe({ ...input, session })).status, "pending-probe")
  assert.deepEqual(seen, [])
  await writeTuneSettings(input.registryFile, { idle: "run" })
  const verdict = await replayProbe({ ...input, session })
  assert.equal(verdict.status, "regressed", verdict.reason)
  assert.deepEqual(verdict.regressions, ["testsPassed", "toolErrors", "guardTrips", "tokens"])
  assert.equal(seen.length, 2)
  assert.ok(seen.every((item) => item.model !== input.registry.main && item.message === input.runs[0].record.args.at(-1) && item.value === "const value = 1\n"))
  assert.notEqual(seen[0].folder, seen[1].folder)
  assert.notEqual(seen[0].state, seen[1].state)
  assert.match(seen[0].mission, /Original guidance/)
  assert.doesNotMatch(seen[0].mission, /Candidate guidance/)
  assert.equal((await readOverlay(input.registryFile, GLM)).version, 1)
  assert.equal((await tuningHistory(input.registryFile, GLM)).at(-1).rolledBack, true)
  assert.equal((await worktrees(input.workspace)).length, 1)
  assert.equal(await readFile(path.join(input.workspace, "main.js"), "utf8"), "local uncommitted change")
})

test("held replay passes without activating the overlay, and adoption preserves the verdict", async (t) => {
  const input = await fixture(t, true)
  await writeTuneSettings(input.registryFile, { idle: "run" })
  const verdict = await replayProbe({ ...input, session: async () => result(20) })
  assert.equal(verdict.status, "passed", verdict.reason)
  assert.equal((await readOverlay(input.registryFile, GLM)).version, 1)
  assert.equal((await heldOverlays(input.registryFile))[0].probe, "passed")
  await adoptHeld(input.registryFile, GLM)
  assert.equal((await readOverlay(input.registryFile, GLM)).status, "passed")
})

for (const mode of ["newer adoption", "failed runtime", "incomplete", "disabled", "unsafe args", "no separate lane"]) {
  test(`replay cannot decide an invalid comparison after ${mode}`, async (t) => {
    const input = await fixture(t)
    await writeTuneSettings(input.registryFile, { idle: "run" })
    if (mode === "unsafe args") input.runs[0].record.args = ["run", "--attach", "https://example.com", "prompt"]
    if (mode === "no separate lane") input.registry.specialists = {}
    let calls = 0
    const session = async () => {
      calls++
      if (mode === "failed runtime") throw new Error("provider gone")
      if (mode === "incomplete") return { code: 0, events: [] }
      if (mode === "disabled") await writeTuneSettings(input.registryFile, { idle: "suggest" })
      if (mode === "newer adoption" && calls === 2) await adoptOverlay(input.registryFile, GLM, { files: { "tools.md": "Read first." } })
      return result(calls * 100)
    }
    const verdict = await replayProbe({ ...input, session })
    assert.equal(verdict.status, "pending-probe")
    assert.equal(calls, ["unsafe args", "no separate lane"].includes(mode) ? 0 : mode === "newer adoption" ? 2 : 1, verdict.reason)
    const overlay = await readOverlay(input.registryFile, GLM)
    assert.equal(overlay.version, mode === "newer adoption" ? 3 : 2)
    assert.equal(overlay.status, "pending-probe")
    assert.equal((await worktrees(input.workspace)).length, 1)
  })
}

test("installed runtime replays the same recorded task against both prompts and rolls back excess tokens", { skip: !process.env.NURELCODE_TEST_OPENCODE, timeout: 120000 }, async (t) => {
  const input = await fixture(t)
  const requests = []
  const endpoint = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const text = JSON.stringify(body.messages)
    requests.push(text)
    const tokens = text.includes("Candidate guidance.") ? 9000 : 100
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "replay", choices: [{ index: 0, delta: { content: "Checked." }, finish_reason: "stop" }],
      usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => endpoint.listen(0, "127.0.0.1", resolve))
  t.after(() => endpoint.close())
  input.registry.providers.lan.baseURL = `http://127.0.0.1:${endpoint.address().port}/v1`
  await writeTuneSettings(input.registryFile, { idle: "run" })
  const session = async (options) => {
    await seedRuntimePlugins(options.state)
    return runtimeSession({ ...options, executable: process.env.NURELCODE_TEST_OPENCODE, stallMs: 30000 })
  }
  const verdict = await replayProbe({ ...input, session })
  assert.equal(verdict.status, "regressed", verdict.reason)
  assert.ok(verdict.regressions.includes("tokens"))
  assert.ok(requests.some((text) => text.includes("Original guidance.")))
  assert.ok(requests.some((text) => text.includes("Candidate guidance.")))
  assert.equal((await readOverlay(input.registryFile, GLM)).version, 1)
})

test("the OS sandbox checks the recorded Node suite and counts a lost pass", { skip: process.platform !== "darwin" }, async (t) => {
  const input = await fixture(t)
  input.runs[0].record.args = ["run", "Update the value. Verify with node --test"]
  await writeTuneSettings(input.registryFile, { idle: "run" })
  const session = async ({ folder, config }) => {
    const fail = config.agent[EDITOR].prompt.includes("Candidate guidance.")
    await writeFile(path.join(folder, "main.test.js"), fail ? "throw new Error('check failed')" : "void 0")
    return result(20)
  }
  const verdict = await replayProbe({ ...input, session })
  assert.equal(verdict.status, "regressed", JSON.stringify(verdict))
  assert.deepEqual(verdict.regressions, ["testsPassed"])
})
