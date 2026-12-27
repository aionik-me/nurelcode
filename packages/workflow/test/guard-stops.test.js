import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import generationPlugin from "../src/generation-plugin.js"
import { KEEP, formatGuardStops, guardStopsFile, readGuardStops, recordGuardStop } from "../src/guard-stops.js"
import { repetitionGuard } from "../src/repetition.js"
import { readTeamLog } from "../src/team-log.js"
import { readTiming } from "../src/timing-log.js"
import { CAPABILITIES, hookSpec, useRuntime } from "../src/engine/index.js"
import { degenerate, deltas } from "./fixtures/repetition-corpus.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-guard-stops-"))
  removeLast(t, directory)
  return directory
}

const stop = (index) => ({ check: "cycle", channel: "reasoning", period: 23, repeats: 14 + index, unit: `unit ${index}`, chars: 9000 + index, tail: `tail ${index}`, agent: "coder-1", task: "task-0123456789abcdef0123456789abcdef" })

function run(directory, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--workspace", directory, "--registry", path.join(directory, ".nurel", "workflow.json"), ...args], { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("close", (code) => resolve({ code, output, errors }))
  })
}

test("the stop record keeps the newest stops, each with its one-line reason, and the team log names each", async (t) => {
  const directory = await workspace(t)
  const team = path.join(directory, ".nurel", "team")
  // Stops arriving together queue; a line that does not read is skipped.
  await recordGuardStop(directory, stop(0), { team })
  await writeFile(guardStopsFile(directory), `${await readFile(guardStopsFile(directory), "utf8")}{"at":\n`)
  await Promise.all(Array.from({ length: 2 * KEEP + 4 }, (_, index) => recordGuardStop(directory, stop(index + 1))))
  const stops = await readGuardStops(directory)
  assert.equal(stops.length, KEEP)
  // 105 recorded (0 to 104): the newest 50, 55 to 104, oldest first.
  assert.deepEqual(stops.map((entry) => entry.unit), Array.from({ length: KEEP }, (_, index) => `unit ${index + KEEP + 5}`))
  assert.equal(stops.at(-1).summary, `reasoning repeated a 23-character phrase ${14 + 2 * KEEP + 4} times ("unit ${2 * KEEP + 4}")`)
  // The 101st line compacted the file to the newest 50 (50 to 99); 100 to 104 were appended after.
  assert.equal((await readFile(guardStopsFile(directory), "utf8")).trim().split("\n").length, KEEP + 5)
  // Only the stop recorded with a team folder reaches the team log.
  const notes = (await readTeamLog(team)).filter((entry) => entry.type === "note")
  assert.deepEqual(notes.map((entry) => [entry.from, entry.task, entry.detail]), [["repetition guard", "task-0123456789abcdef0123456789abcdef",
    'Stopped coder-1\'s reasoning: reasoning repeated a 23-character phrase 14 times ("unit 0"). Evidence: nurelcode generation guard-stops']])
  const shown = formatGuardStops(stops.slice(-1))
  assert.match(shown, /coder-1 \(task-0123456789abcdef0123456789abcdef\)/)
  assert.match(shown, /cycle: reasoning repeated a 23-character phrase 118 times \("unit 104"\)/)
  assert.match(shown, /after 9,104 characters of reasoning\n {2}ended: …tail 104/)
})

test("stops that processes record at the same moment all land", async (t) => {
  const directory = await workspace(t)
  const team = path.join(directory, ".nurel", "team")
  // Eight real processes, each released at the same instant to record one stop.
  const start = Date.now() + 1500
  const writer = `const { recordGuardStop } = await import(${JSON.stringify(new URL("../src/guard-stops.js", import.meta.url).href)})
    const [directory, team, index, start] = process.argv.slice(-4)
    await new Promise((resolve) => setTimeout(resolve, Number(start) - Date.now()))
    await recordGuardStop(directory, { check: "cycle", channel: "reasoning", period: 4, repeats: 30, unit: \`unit \${index}\`, agent: \`coder-\${index}\`, chars: 9000, tail: "x".repeat(2048) }, { team })`
  const codes = await Promise.all(Array.from({ length: 8 }, (_, index) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", writer, directory, team, String(index), String(start)], { stdio: ["ignore", "ignore", "inherit"] })
    child.on("close", resolve)
  })))
  assert.deepEqual(codes, Array(8).fill(0))
  const stops = await readGuardStops(directory)
  assert.deepEqual(stops.map((entry) => entry.agent).sort(), Array.from({ length: 8 }, (_, index) => `coder-${index}`))
  assert.ok(stops.every((entry) => entry.tail.length === 2048), "no record torn by another")
  assert.equal((await readTeamLog(team)).length, 8)
})

test("a credential quoted in a stopped stream reaches neither the error nor the stop record", async (t) => {
  const directory = await workspace(t)
  // Fake canaries only; the reviewer's cases (guard109 review v3), each tripping the nesting check.
  const clauses = Array.from({ length: 24 }, (_, index) => `(the distinct${index} clause `).join("")
  const canary = `nurel_fixture_${"A".repeat(40)}`
  const prefixed = `sk-test_${"Q".repeat(64)}`
  const cases = [
    ["plain header", `Authorization: Bearer ${canary}. ${clauses}`, canary],
    ["JSON authorization", `${JSON.stringify({ Authorization: `Bearer ${canary}` })} ${clauses}`, canary],
    ["JSON api_key", `${JSON.stringify({ api_key: canary })} ${clauses}`, canary],
    ["prefixed key", `${prefixed} ${clauses}`, prefixed],
    ["JSON authorization in the unit", `${clauses}${JSON.stringify({ Authorization: `Bearer ${canary}` })}`, canary],
    ["JSON api_key in the unit", `${clauses}${JSON.stringify({ api_key: canary })}`, canary],
    ["JSON api_key at the unit's start", clauses + JSON.stringify({ api_key: canary }).padEnd(512, "z"), canary],
    ["single-quoted keys", `{'access_token': '${canary}', 'client_secret': '${canary}', 'x-api-key': '${canary}'} ${clauses}`, canary],
    ["YAML password", `password: ${canary}\n${clauses}`, canary],
    // The unit starts 20 characters into the canary, its key and first characters cut off.
    ["the unit cut through a credential", clauses + JSON.stringify({ api_key: canary }) + "z".repeat(476), "A".repeat(16)],
    // A prefixed key followed by 2,030 characters: the 2,048-character tail starts inside it.
    ["the tail cut through a key", prefixed + (` ${clauses}`).padEnd(2030, "z"), "Q".repeat(8)],
  ]
  for (const [name, content, needle] of cases) {
    const stops = []
    const wire = `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: content } }] })}\n\n`
    const error = await replyStream(new Response(wire, { headers: { "content-type": "text/event-stream" } }), { abort: new AbortController(), observers: [repetitionGuard((stop) => stops.push(stop))] })
      .text().then(() => undefined, (failure) => failure)
    assert.equal(error?.name, "NurelRepetitionError", name)
    assert.ok(!error.message.includes(needle), `${name}: ${error.message}`)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stops[0].check, "nesting", name)
    await recordGuardStop(directory, { ...stops[0], agent: name })
    const stored = JSON.stringify((await readGuardStops(directory)).find((entry) => entry.agent === name))
    assert.ok(stored.includes("<redacted>") && !stored.includes(needle), `${name}: ${stored}`)
  }
})

test("a coder's stopped generation leaves its evidence, a team log line and a text-free timing line", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const directory = await workspace(t)
  const task = "task-0123456789abcdef0123456789abcdef"
  const loop = degenerate()["two quoted calls alternating"]
  const wire = deltas(loop).map((piece) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: piece } }] })}\n\n`).join("")
  const plugin = hookSpec(await generationPlugin({}, { providers: ["lan"], models: { "lan/glm": {} }, workspace: directory, label: "coder-1", task,
    roles: { "nurel-writer": "coder" } }))
  const config = { provider: { lan: { options: { fetch: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }) }, models: {} } } }
  await plugin.configure(config)
  const response = await config.provider.lan.options.fetch("http://glm.lan:8080/v1/chat/completions", { method: "POST",
    headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "nurel-writer", [CAPABILITIES.sessionHeader]: "ses_stopped" },
    body: JSON.stringify({ model: "glm", stream: true, messages: [{ role: "user", content: "Fix the combat test." }] }) })
  await assert.rejects(response.text(), (error) => error.name === "NurelRepetitionError" && /^NurelCode repetition guard stopped this generation: reasoning cycled through 9 distinct words over its last 384, one six-word phrase \d+ times \("[a-z ]+"\)\. No automatic retry/.test(error.message))
  const deadline = Date.now() + 5000
  while ((await readGuardStops(directory)).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  const [recorded] = await readGuardStops(directory)
  assert.equal(recorded.agent, "coder-1")
  assert.equal(recorded.task, task)
  assert.equal(recorded.session, "ses_stopped")
  assert.equal(recorded.reference, "lan/glm")
  assert.equal(recorded.model, "glm")
  assert.equal(recorded.server, "glm.lan:8080")
  assert.equal(recorded.role, "coder")
  assert.equal(recorded.check, "short")
  assert.ok(recorded.tail.endsWith(loop.slice(0, recorded.chars).slice(-200)), "the stream's end, as streamed")
  while ((await readTeamLog(path.join(directory, ".nurel", "team"))).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  const [note] = await readTeamLog(path.join(directory, ".nurel", "team"))
  assert.equal(note.task, task)
  assert.match(note.detail, /^Stopped coder-1's reasoning \(glm\): reasoning cycled through/)
  // The timing log counts the stop by check and channel, with none of the model's text.
  const [line] = await readTiming(directory, { keep: (entry) => entry.kind === "guard" })
  assert.equal(line.guard, "repetition")
  assert.equal(line.outcome, "stopped")
  assert.equal(line.check, "short")
  assert.equal(line.channel, "reasoning")
  assert.equal(line.agent, "coder-1")
  assert.equal(line.stop, undefined)
  assert.doesNotMatch(JSON.stringify(line), /t\.num/)
})

test("generation guard-stops lists the recorded stops, as text or JSON", async (t) => {
  const directory = await workspace(t)
  const empty = await run(directory, ["generation", "guard-stops"])
  assert.equal(empty.code, 0, empty.errors)
  assert.match(empty.output, /has stopped no generation here yet/)
  await recordGuardStop(directory, { ...stop(0), check: "nesting", open: 24, span: 812, unit: "(the hangar's (the roof" })
  await recordGuardStop(directory, stop(1))
  const shown = await run(directory, ["generation", "guard-stops"])
  assert.equal(shown.code, 0, shown.errors)
  assert.match(shown.output, /The repetition guard's last 2 stops, oldest first/)
  assert.match(shown.output, /nesting: reasoning opened 24 parentheses within 812 characters without closing one \("\(the hangar's \(the roof"\)[\s\S]*cycle: reasoning repeated a 23-character phrase 15 times/)
  const listed = await run(directory, ["generation", "guard-stops", "--json"])
  assert.equal(listed.code, 0, listed.errors)
  assert.deepEqual(JSON.parse(listed.output).map((entry) => [entry.check, entry.tail]), [["nesting", "tail 0"], ["cycle", "tail 1"]])
  const wrong = await run(directory, ["generation", "guard-stops", "--days", "2"])
  assert.notEqual(wrong.code, 0)
  assert.match(wrong.errors, /--days applies to .*, not generation guard-stops: generation guard-stops takes --json\./)
  const help = await run(directory, ["generation", "guard-stops", "-h"])
  assert.match(help.output, /nurelcode generation guard-stops \[--json\]/)
})

// Another process holding the stops' lock (src/lock.js) until it reads a line, or ending while it holds it.
function holder(t, file, { end = false } = {}) {
  const script = `const { withLock } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)})
    await withLock(process.argv.at(-1), async () => {
      console.log("held")
      if (${end}) process.exit(0)
      await new Promise((resolve) => process.stdin.once("data", resolve))
    }, { timeoutMs: 5000 })`
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script, `${file}.lock`], { stdio: ["pipe", "pipe", "inherit"] })
  const held = new Promise((resolve) => child.stdout.once("data", resolve))
  const exited = new Promise((resolve) => child.on("close", resolve))
  t.after(() => child.kill())
  return { held, exited, release: () => child.stdin.end("go\n") }
}

test("a stop waits for the lock another process holds and lands once it is released; a lock whose holder ended is taken over", async (t) => {
  const directory = await workspace(t)
  const file = guardStopsFile(directory)
  await mkdir(path.dirname(file), { recursive: true })
  const other = holder(t, file)
  await other.held
  const waiting = recordGuardStop(directory, stop(1))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(await readGuardStops(directory), [], "nothing is written while another process holds the lock")
  other.release()
  await waiting
  await other.exited
  assert.deepEqual((await readGuardStops(directory)).map((entry) => entry.unit), ["unit 1"])
  // A process that ended while it held the lock leaves it to the next stop, which never waits it out.
  const ended = holder(t, file, { end: true })
  await ended.held
  await ended.exited
  const started = Date.now()
  await recordGuardStop(directory, stop(2))
  assert.deepEqual((await readGuardStops(directory)).map((entry) => entry.unit), ["unit 1", "unit 2"])
  assert.ok(Date.now() - started < 4000, `taken over in ${Date.now() - started} ms`)
})

test("stops that processes record while another rewrites the file to the newest stops are never lost", async (t) => {
  const directory = await workspace(t)
  // Eight real processes, released at once, record fifteen stops each: the 101st line rewrites the file
  // to the newest 50 while the others keep appending. With none lost, 50 + 19 lines remain.
  const start = Date.now() + 1500
  const writer = `const { recordGuardStop } = await import(${JSON.stringify(new URL("../src/guard-stops.js", import.meta.url).href)})
    const [directory, index, start] = process.argv.slice(-3)
    await new Promise((resolve) => setTimeout(resolve, Number(start) - Date.now()))
    for (const round of Array.from({ length: 15 }, (_, value) => value))
      await recordGuardStop(directory, { check: "cycle", channel: "reasoning", period: 4, repeats: 30, unit: \`unit \${index}-\${round}\`, agent: \`coder-\${index}\`, chars: 9000, tail: "x".repeat(512) })`
  const codes = await Promise.all(Array.from({ length: 8 }, (_, index) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", writer, directory, String(index), String(start)], { stdio: ["ignore", "ignore", "inherit"] })
    child.on("close", resolve)
  })))
  assert.deepEqual(codes, Array(8).fill(0))
  const lines = (await readFile(guardStopsFile(directory), "utf8")).split("\n").filter(Boolean)
  assert.equal(lines.length, 69)
  assert.ok(lines.every((line) => JSON.parse(line).tail.length === 512), "no record torn by another")
  assert.equal(new Set(lines.map((line) => JSON.parse(line).unit)).size, 69)
})
