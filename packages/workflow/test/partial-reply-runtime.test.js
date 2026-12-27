import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { interruptedTurn } from "../src/status.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// The live failure: a remote host killed while main was mid-reply reopened with main's turn
// interrupted and nothing of the text it had streamed, which the runtime stores only once a text part
// ends. Here the server is SIGKILLed while the remote-resume stand-in model streams a slow reply; the
// next server puts the kept text into the stored reply, and the turn that picks up carries it.
test("installed runtime: a reply its server was killed in the middle of keeps the text it streamed, shown and sent when main picks up", { skip: !executable, timeout: 150000 }, (t) => {
  // Each run's own spawn handle and process group: the only authority this test has to signal a server.
  const spawned = new Map()
  return withRuntimeFixture({ name: t.name, timeout: 140000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1",
    onSpawn: (child, launch) => spawned.set(launch.name, { pid: child.pid, group: launch.group }) }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "tmp"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    const modelPort = await freePort()
    const model = spawn(process.execPath, [new URL("./fixtures/remote-resume/model.js", import.meta.url).pathname, String(modelPort)], { stdio: ["ignore", "pipe", "inherit"] })
    t.after(() => model.kill("SIGKILL"))
    const requests = []
    createInterface({ input: model.stdout }).on("line", (line) => requests.push(JSON.parse(line)))
    const registry = { version: 1, main: "fixture/main", specialists: {}, compaction: { auto: false, prune: false },
      providers: { fixture: { kind: "openai-compatible", baseURL: `http://127.0.0.1:${modelPort}/v1`, models: { main: { id: "fixture-tui", tools: true, context: 65536, contextMode: "manual" } } } } }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const config = buildConfig(registry, filename, project)
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache", TMPDIR: "tmp" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file",
      SHELL: "/bin/sh", ENV: "/dev/null", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
    const until = async (check, what, timeout = 30000) => {
      const deadline = performance.now() + timeout
      while (performance.now() < deadline) {
        const value = await check()
        if (value) return value
        await setTimeout(100)
      }
      throw new Error(`${what} did not happen within ${timeout / 1000} s`)
    }
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const servers = []
    // The runtime's binary serves itself, with no launcher between, so its group is the server's own.
    const serve = async ({ anyExit = false } = {}) => {
      const stop = new AbortController()
      const name = `serve-${servers.length}`
      const server = { stop, running: run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name, timeout: 60000, stop: stop.signal, anyExit })
        .then((value) => ({ value }), (error) => ({ error })) }
      servers.push(server)
      await until(() => fetch(`${base}/global/health`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false), "the server's start")
      return Object.assign(server, spawned.get(name))
    }
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(project)}`,
        { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) })
      const text = await response.text()
      assert.ok(response.ok, `${method} ${route}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    }
    const reply = async (sessionID) => (await api("GET", `/session/${sessionID}/message`)).findLast((message) => message.info.role === "assistant")
    const folder = path.join(project, ".nurel", "partial-replies")
    const record = (sessionID) => readFile(path.join(folder, `${sessionID}.json`), "utf8").then(JSON.parse, () => undefined)
    try {
      // Killed mid-reply: its kill is expected, and its run returns once its whole group is gone.
      const first = await serve({ anyExit: true })
      const session = await api("POST", "/session", { title: "Partial reply" })
      await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Slow fixture turn" }] })
      // A record is written at most once a second while the reply streams.
      const streamed = await until(async () => {
        const value = await record(session.id)
        return value?.text.includes("SLOW-CHUNK 4 ") && value
      }, "a kept record of the streaming reply")
      const running = await reply(session.id)
      const part = running.parts.find((item) => item.id === streamed.partID)
      assert.deepEqual([part.type, part.text, part.time.end], ["text", "", undefined], "the runtime stores nothing of the text while it streams")
      assert.equal(streamed.pid, first.pid, "the reply streams in the server this test spawned")
      process.kill(-first.group, "SIGKILL")
      const killed = await first.running
      assert.deepEqual([killed.value?.code, killed.value?.signal], [null, "SIGKILL"], killed.error?.message)
      const kept = await record(session.id)
      assert.ok(kept.text.startsWith("SLOW-CHUNK 0 SLOW-CHUNK 1 ") && kept.text.length >= streamed.text.length, "the record outlives the killed server")
      assert.equal(kept.messageID, running.info.id)

      const second = await serve()
      const restored = await until(async () => {
        const message = await reply(session.id)
        return message.parts.find((item) => item.id === kept.partID)?.text ? message : undefined
      }, "the kept text in the stored reply")
      const text = restored.parts.find((item) => item.id === kept.partID)
      assert.equal(text.text, kept.text, "the stored reply holds the text the killed server had streamed")
      assert.equal(text.time.end, kept.at, "ended where the stream was last heard")
      assert.equal(restored.info.time.completed, undefined, "the reply itself stays unfinished")
      await until(async () => !(await readdir(folder).catch(() => [])).some((name) => name.endsWith(".json")), "the record's removal")
      const turn = interruptedTurn(await api("GET", `/session/${session.id}/message`))
      assert.equal(turn?.kind, "ended", "main's turn still reads as interrupted, so the notice offers to resume it")
      assert.equal(turn.at, kept.at)

      // The message the terminal UI sends to resume main (src/tui-app.jsx resumeMain).
      await api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Your last turn was interrupted at 10:00 (NurelCode ended while it ran) before it finished. Pick up where you left off." }] })
      const resume = await until(() => requests.find((request) => request.kind === "resume"), "main's resumed request")
      assert.ok(resume.reply.startsWith("SLOW-CHUNK 0 SLOW-CHUNK 1 "), `the resumed turn carries the reply so far: ${resume.reply.slice(0, 80)}`)
      second.stop.abort()
      assert.ok((await second.running).value)
    } finally {
      for (const server of servers) server.stop.abort()
      await Promise.all(servers.map((server) => server.running))
    }
  })
})
