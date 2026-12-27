import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { commandHelp } from "../src/help.js"
import { hostFiles, publishHost } from "../src/host.js"
import { removeLast } from "./fixtures/remove-last.js"

test("help phone and mobile explain QR recovery and host-only previews", () => {
  for (const name of ["phone", "mobile"]) {
    const text = commandHelp(["help", name], "")
    assert.ok(text.startsWith(`nurelcode help ${name}\n`))
    assert.match(text, /\/phone.*\/mobile/)
    assert.match(text, /no phone QR/)
    assert.match(text, /press n and choose a trusted LAN/)
    assert.match(text, /unencrypted HTTP/)
    assert.match(text, /six digits/)
  }
  assert.match(commandHelp(["host", "web"], ""), /nurelcode help phone/)
})

test("the terminal bridge rejects stale network choices and closes a QR-free local preview before restarting", { timeout: 15000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-phone-")))
  removeLast(t, workspace)
  const env = { PATH: process.env.PATH, HOME: workspace }
  const file = hostFiles(workspace, env).record
  await mkdir(path.dirname(file), { recursive: true })
  await publishHost(file, { workspace, pid: process.pid, url: "http://127.0.0.1:1", password: "test" })
  const pair = async (network) => {
    const terminal = fileURLToPath(new URL("../src/mobile/terminal.js", import.meta.url))
    const child = spawn(process.execPath, [terminal], { cwd: workspace, env, stdio: ["pipe", "pipe", "inherit"] })
    t.after(() => child.kill())
    const closed = once(child, "close")
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const choice = JSON.parse((await lines.next()).value)
    assert.equal(choice.type, "choose")
    assert.deepEqual(choice.projects, [workspace])
    child.stdin.write(JSON.stringify({ workspace, network }) + "\n")
    const result = JSON.parse((await lines.next()).value)
    child.stdin.end()
    await closed
    return result
  }
  const stale = await pair({ address: "192.0.2.1", kind: "LAN", name: "missing" })
  assert.equal(stale.type, "error")
  assert.match(stale.message, /Network changed/)
  const preview = await pair({ address: "127.0.0.1" })
  assert.equal(preview.type, "waiting")
  assert.equal(preview.qr, undefined)
  assert.equal(new URL(preview.invite).hostname, "127.0.0.1")
  await assert.rejects(fetch(preview.invite), (error) => error.cause?.code === "ECONNREFUSED")
  assert.notEqual((await pair({ address: "127.0.0.1" })).invite, preview.invite)
})
