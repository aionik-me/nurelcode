import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { privateBinary } from "../src/runtime.js"

// Image paste into the chat prompt must always work, so the native --paste scenario runs with the
// suite on every machine that has the pinned runtime and Python 3, and so in every release check:
// the private runtime setup installs, unless NURELCODE_TEST_OPENCODE names another.
const runtime = process.env.NURELCODE_TEST_OPENCODE ?? privateBinary()
const missing = !existsSync(runtime) ? `no runtime at ${runtime}; set NURELCODE_TEST_OPENCODE` : !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal"

test("image paste reaches the chat prompt around every NurelCode view (native --paste scenario)", { skip: missing, timeout: 300000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./tui-agent-manager.js", import.meta.url)), "--paste"],
    { env: { ...process.env, NURELCODE_TEST_OPENCODE: runtime }, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  const [code] = await once(child, "close")
  const text = Buffer.concat(output).toString()
  assert.equal(code, 0, `The --paste scenario failed; its evidence folder is kept:\n${text.slice(-6000)}`)
  // A wrapper's exit is not the check: run.py prints this only after every step passed and the
  // runtime itself exited 0.
  assert.match(text, /^Verified isolated native agent manager$/m, `The --paste scenario ended without verifying the runtime:\n${text.slice(-6000)}`)
  // A passing run leaves no evidence behind.
  const evidence = /^Evidence: (.+)$/m.exec(text)?.[1]
  if (evidence) await rm(evidence, { recursive: true, force: true })
})
