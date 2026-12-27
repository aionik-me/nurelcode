import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { c1, contracts, Hold, maxBytes, parseLine, requireFact } from "./contract.js"
import { decide } from "./planner.js"
import { shadow } from "./shadow.js"
import { score } from "./panel.js"

const usage = `Offline adaptive v1 evaluation. No dispatch or workspace edits.
  check KIT_DIRECTORY
  check-c1 C1_DIRECTORY
  shadow-c1 REVIEWED_FILE_SHA256 < export.json
  task-c1 REVIEWED_FILE_SHA256 < private-record.json
  shadow REVIEWED_FILE_SHA256 < recording.json
  task REVIEWED_FILE_SHA256 < task-recording.json
  panel PLAN_FILE CANONICAL_PLAN_SHA256 < rows.jsonl`

async function read(stream, limit = maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    requireFact(size <= limit, "input_too_large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function lines(bytes, profile) {
  const result = []
  let start = 0
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start)
    const end = newline === -1 ? bytes.length : newline + 1
    requireFact(result.length < 2000, "too_many_rows")
    result.push(parseLine(bytes.subarray(start, end), profile))
    start = end
  }
  return result
}

function pin(bytes, expected) {
  requireFact(createHash("sha256").update(bytes).digest("hex") === expected, "unapproved_file")
  return bytes
}

async function check(root, schema) {
  const example = async (name, hash) => pin(await read(createReadStream(path.join(root, "examples", name))), hash)
  const packets = lines(await example("requests.jsonl", "4df759c9b834caacf6c2e623275497f4849f2003c1cc5b4b9e369d2af4381963"))
  const responses = packets.map((packet) => JSON.stringify(decide(packet, schema)) + "\n").join("")
  pin(Buffer.from(responses), "9a66d121cea590fe0ae64bcab2603f264e6457788c552e1e2a36841299ad12f7")
  const complete = parseLine(await example("physics-complete.jsonl", "cfed588b626bf4631c79fca23b2f92ec78dfaef30bca02011b4595264a944044"))
  const blind = parseLine(await example("physics-blind.jsonl", "d6b4a1948275c379bb5af54fcb0958e675fe6bf62be5a0111f5f7bb4384b443f"))
  for (const [packet, name, hash] of [
    [complete, "physics-complete.json", "265d96a0036240c89e35dde283e977a9344e271d2a1a30f53aaea23241aeb25a"],
    [blind, "physics-blind.json", "bc0eb60006cab87b9f49b2078b8d8a08cb8128fa871e0a8f162912ea6987f25f"],
  ]) requireFact(isDeepStrictEqual(decide(packet, schema), JSON.parse(await example(name, hash)).final), "physics_mismatch")
  const recorded = ["observe", "infer:demo-review-medium-visual", "observe", "verify"]
  const stopped = shadow({ packet: complete, recorded }, schema)
  requireFact(stopped.difference === "action" && stopped.matched === 4 && stopped.route === "higher_effort", "shadow_mismatch")
  const plan = parseLine(await example("panel-plan.json", "c33092a9df2f21904ee5cbe670a847a4646eda64c6d74f634d489c79f1f13b89"))
  const rows = lines(await example("panel.jsonl", "532f11c8d19b1b1156ab3382c3c6fae543ac36b5b6bed083835e7a993321a62e"))
  const expected = JSON.parse(await example("paired-results.json", "acfa4b903ae13d6c4216ae46b5f3beabf936e2b45b02cd5cda58712f4b098925"))
  const panel = score(plan, rows, expected.plan_sha256, schema)
  // Leave the seeded bootstrap to the reference scorer.
  delete expected.adaptive_vs_first_only.project_bootstrap95
  delete expected.adaptive_vs_same_retry.project_bootstrap95
  requireFact(isDeepStrictEqual(panel, expected), "panel_mismatch")
  return { synthetic: true, matched: packets.length, physics: { complete: decide(complete, schema).action, blind: decide(blind, schema).reason },
    stopped_before_retry: stopped, panel }
}

async function run([command, arg, hash, extra]) {
  if (!command || command === "--help") return console.log(usage)
  const schema = contracts(["check-c1", "shadow-c1", "task-c1"].includes(command) ? c1 : undefined)
  requireFact(arg && !extra && (command === "panel" || !hash), "invalid_arguments")
  if (command === "check") return check(arg, schema)
  if (command === "check-c1") {
    const { checkInterop } = await import("./interop.js")
    const file = (name) => read(createReadStream(path.join(arg, name)))
    const manifest = pin(await file("SHA256SUMS"), "4bf3b418f57645f77872c279cbd155a64a0ca8bf791c6ceb1a5b89358c5a5142")
    const hashes = new Map(manifest.toString().trim().split("\n").map((line) => line.split("  ").reverse()))
    return checkInterop(async (name) => {
      const data = pin(await file(name), hashes.get(name))
      return name.endsWith(".jsonl") ? lines(data, c1) : parseLine(data, c1)
    }, schema)
  }
  if (command === "shadow-c1" || command === "task-c1") {
    const { replayLedger } = await import("./ledger.js")
    const input = parseLine(pin(await read(process.stdin), arg), c1)
    const result = replayLedger(command === "task-c1" ? input.log : input, schema)
    if (command === "task-c1") {
      const { checkTaskSource } = await import("./task.js")
      checkTaskSource(input.log, input.source)
    }
    return { activation: false, synthetic: result.synthetic, action: result.action, reason: result.reason,
      difference: result.difference, recommendation: result.recommendation, matched: result.matched,
      matched_calls: result.matched_calls, matched_tokens: result.matched_tokens, physical: result.physical }
  }
  if (command === "panel") {
    const plan = parseLine(await read(createReadStream(arg)))
    return score(plan, lines(await read(process.stdin, 16 * maxBytes)), hash, schema)
  }
  requireFact(["shadow", "task"].includes(command), "invalid_arguments")
  const log = parseLine(pin(await read(process.stdin), arg))
  if (command === "shadow") return shadow(log, schema)
  const { taskReplay } = await import("./task.js")
  return shadow(taskReplay(log.packet, schema, log), schema)
}

try {
  const result = await run(process.argv.slice(2))
  if (result) console.log(JSON.stringify(result, null, 2))
  if (result?.action === "hold") process.exitCode = 2
} catch (error) {
  console.log(JSON.stringify({ action: "hold", reason: error instanceof Hold ? error.message : "unreadable_input" }))
  process.exitCode = 2
}
