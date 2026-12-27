import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { alive } from "../../src/lock.js"
import { RUNTIME } from "../../src/engine/index.js"

const entry = fileURLToPath(new URL("../../src/entry.js", import.meta.url))

export async function launchOwned(t, mode, { version = RUNTIME.version } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-entry-startup-"))
  const workspace = path.join(directory, "caller workspace")
  const home = path.join(directory, "home")
  await Promise.all([mkdir(workspace), mkdir(home)])
  const database = path.join(directory, "data", "nurelcode", "runtime", "opencode.db")
  if (mode === "database") {
    await mkdir(path.dirname(database), { recursive: true })
    await writeFile(database, "owned session database")
  }
  const token = randomUUID()
  const registry = JSON.parse(await readFile(new URL("../../registry.example.json", import.meta.url), "utf8"))
  Object.values(registry.providers).forEach((provider) => {
    provider.baseURL = "http://127.0.0.1:9/v1"
    delete provider.apiKeyEnv
    Object.values(provider.models).forEach((model) => Object.assign(model, { context: 524288, contextMode: "manual" }))
  })
  registry.providers.lan.models.glm.id = token
  const filename = path.join(directory, "private registry.json")
  await writeFile(filename, JSON.stringify(registry))
  const ready = path.join(directory, "runtime.json")
  const runtime = path.join(directory, "controlled-runtime.cjs")
  await writeFile(runtime, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log(${JSON.stringify(version)}); process.exit(0) }
const fs = require("node:fs")
const record = { pid: process.pid, ppid: process.ppid, cwd: process.cwd(), args: process.argv.slice(2), token: process.env.NUREL_ENTRY_CONTROL_TOKEN, workspace: process.env.NUREL_WORKSPACE, config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), database: process.env.OPENCODE_DB }
fs.writeFileSync(process.env.NUREL_ENTRY_CONTROL_READY + ".tmp", JSON.stringify(record))
fs.renameSync(process.env.NUREL_ENTRY_CONTROL_READY + ".tmp", process.env.NUREL_ENTRY_CONTROL_READY)
if (process.env.NUREL_ENTRY_CONTROL_MODE === "database") fs.writeFileSync(process.env.OPENCODE_DB, "controlled runtime reached database")
if (process.env.NUREL_ENTRY_CONTROL_MODE === "leader-exit") {
  ;[0, 1, 2].forEach((fd) => fs.closeSync(fd))
  process.kill(process.ppid, "SIGKILL")
  setInterval(() => {}, 1000)
}
else if (process.env.NUREL_ENTRY_CONTROL_MODE.startsWith("SIG")) setInterval(() => {}, 1000)
else process.exit(process.env.NUREL_ENTRY_CONTROL_MODE === "exit" ? 23 : 0)
`, { mode: 0o700 })
  const env = { HOME: home, PATH: process.env.PATH, LANG: "en_US.UTF-8", TERM: "dumb", NURELCODE_KEY_STORE: "file", NUREL_GIT: process.env.NUREL_TEST_GIT ?? "/usr/bin/git",
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    NUREL_ENTRY_CONTROL_TOKEN: token, NUREL_ENTRY_CONTROL_READY: ready, NUREL_ENTRY_CONTROL_MODE: mode,
    ...(mode === "environment" ? { NURELCODE_REGISTRY: filename } : {}) }
  const args = mode === "invalid" ? ["--entry-invalid"] : [...(mode === "environment" ? [] : ["--registry", filename]), "run", "--workspace", workspace, mode === "database" ? "--runtime" : "--opencode", runtime, "--skip-checks", "--no-status", "--",
    ...(mode === "passthrough" ? ["--help", "--registry", "runtime-owned.json"] : []), "--entry-control", token]
  const child = spawn(process.execPath, [entry, ...args], { cwd: workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  const state = { closed: false, output: [], errors: [] }
  child.stdout.on("data", (chunk) => state.output.push(chunk.toString()))
  child.stderr.on("data", (chunk) => state.errors.push(chunk.toString()))
  const result = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => { state.closed = true; resolve({ code, signal, output: state.output.join(""), errors: state.errors.join("") }) })
  })
  // Keep even startup errors observed while a control waits for its ready file.
  result.catch(() => {})
  const cleanup = async () => {
    const record = await readFile(ready, "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return; throw error })
    const survivor = record && alive(record.pid)
    if (survivor) {
      assert.equal(record.token, token)
      // A closed launcher can leave its runtime behind. Prove the survivor still
      // belongs to this control's original group before signalling that group.
      const proof = spawnSync("ps", ["-p", String(record.pid), "-o", "pgid=,command="], { encoding: "utf8" })
      if (proof.status !== 0) assert.equal(alive(record.pid), false)
      if (proof.status === 0) {
        assert.equal(Number(proof.stdout.trim().split(/\s+/)[0]), child.pid)
        assert.ok(proof.stdout.includes(token))
      }
    }
    if ((!state.closed || survivor) && child.pid) {
      // This is the new process group created above, never a user's process group.
      try { process.kill(-child.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
    }
    if (!state.closed) {
      const stop = new AbortController()
      await Promise.race([result.catch(() => {}), setTimeout(3000, undefined, { signal: stop.signal })]).finally(() => stop.abort())
      assert.equal(state.closed, true, "the owned entry process group must close")
    }
    if (record) {
      const until = Date.now() + 3000
      while (alive(record.pid) && Date.now() < until) await setTimeout(10)
      assert.equal(alive(record.pid), false, "the owned runtime must exit before its workspace is removed")
    }
    await rm(directory, { recursive: true, force: true })
  }
  t.after(cleanup)
  return { child, state, result, ready, token, workspace, database, cleanup }
}
