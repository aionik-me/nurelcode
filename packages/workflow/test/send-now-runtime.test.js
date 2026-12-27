import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { sendNow } from "../src/send-now.js"
import { ownParts } from "../src/engine/v1/parts.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The installed runtime leaves a message written during a turn unanswered when that turn is stopped
// (Esc); send now stops the turn and the message gets its answer: it is sent again in its place,
// once, with the parts it was written with.
for (const mode of ["busy", "stopped"]) test(`installed runtime: send now answers a queued message (${mode})`, { skip: !executable, timeout: 240000 }, (t) => withRuntimeFixture({ name: t.name, timeout: 230000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-send-now", context: 65536, contextMode: "manual" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  await writeFile(trace, "")
  const config = buildConfig(registry, filename, project)
  config.plugin.unshift([new URL("./fixtures/send-now-provider.js", import.meta.url).href, { trace }])
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  const port = await freePort()
  const stop = new AbortController()
  const running = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "send-now", timeout: 220000, stop: stop.signal }).catch(() => {})
  try {
    const url = `http://127.0.0.1:${port}`
    const query = `directory=${encodeURIComponent(project)}`
    // The server answers within seconds on a quiet Mac; a Linux box took most of a minute, and a Mac
    // at a load average of 100 once longer than the minute this test had in all.
    for (let i = 0; i < 750 && !(await fetch(`${url}/session?${query}`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false)); i++) await sleep(200)
    const call = (method, route, body) => fetch(`${url}${route}?${query}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const session = await (await call("POST", "/session", { title: "send now" })).json()
    const rows = async () => (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    const statuses = {}
    const messages = async () => (await (await call("GET", `/session/${session.id}/message`)).json())
    await call("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "FIRST_MESSAGE" }] })
    for (let i = 0; i < 100 && !(await rows()).length; i++) await sleep(100)
    await call("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "SECOND_MESSAGE" }] })
    for (let i = 0; i < 50 && (await messages()).length < 3; i++) await sleep(100)
    if (mode === "stopped") {
      // Esc: the turn stops and the queued message is left unanswered.
      await call("POST", `/session/${session.id}/abort`)
      await sleep(2000)
      assert.deepEqual((await rows()).map((row) => row.turn), [0], "the stopped turn starts no reply to the queued message")
    }
    // The real session's state and history, read again before send now starts and at each of its waits,
    // as the TUI's store has them.
    const live = { state: "idle", history: [] }
    const refresh = async () => {
      live.state = (await (await call("GET", "/session/status")).json())[session.id]?.type ?? "idle"
      live.history = await messages()
    }
    await refresh()
    const history0 = live.history.at(-1).info.id
    assert.equal(live.state, mode === "busy" ? "busy" : "idle")
    // The engine UI's steps, over the server's HTTP API as its TUI client sends them.
    const calls = []
    const result = await sendNow({ sessionID: session.id, state: () => live.state,
      waiting: () => {
        const infos = live.history.map((message) => message.info)
        const last = infos.findLastIndex((message) => message.role === "assistant")
        return { ids: live.state === "busy" && infos[last]?.time?.completed ? [] : infos.slice(last + 1).filter((message) => message.role === "user").map((message) => message.id) }
      },
      wait: async (ms) => { await sleep(ms); await refresh() },
      stop: async (id) => { calls.push("stop"); assert.equal((await call("POST", `/session/${id}/abort`)).ok, true) },
      resend: async (id, messageID) => {
        calls.push("resend")
        const message = live.history.find((item) => item.info.id === messageID)
        assert.equal((await call("DELETE", `/session/${id}/message/${messageID}`)).ok, true)
        assert.equal((await call("POST", `/session/${id}/prompt_async`, { agent: message.info.agent, model: message.info.model, parts: ownParts(message.parts) })).status, 204)
        return true
      } })
    assert.deepEqual(calls, mode === "busy" ? ["stop", "resend"] : ["resend"])
    assert.deepEqual(result, { sent: 1 })
    for (let i = 0; i < 100 && (await rows()).length < 2; i++) await sleep(100)
    await sleep(1000)
    const after = await messages()
    assert.deepEqual((await rows()).map((row) => [row.turn, row.second]), [[0, false], [1, true]], "one reply reads the queued message")
    assert.deepEqual(after.map((message) => [message.info.role, message.parts.filter((part) => part.type === "text").map((part) => part.text).join("").replace(/\.+$/, "")]),
      [["user", "FIRST_MESSAGE"], ["assistant", "working"], ["user", "SECOND_MESSAGE"], ["assistant", "ANSWER 1"]])
    assert.equal(after[1].info.error?.name, "MessageAbortedError")
    assert.deepEqual(after[2].parts.map((part) => part.type), ["text"], "the message sent again has its own part, once")
    assert.notEqual(after[2].info.id, history0, "it was sent again as a new message")
  } finally {
    stop.abort()
    await running
  }
}))
