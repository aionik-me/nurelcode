import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import cacheLayoutPlugin from "../src/cache-layout-plugin.js"
import { cacheLayoutStore } from "../src/cache-layout-store.js"
import { userEnvironment } from "../src/cache-layout.js"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { removeLast } from "./fixtures/remove-last.js"

const environment = (date = "Sun Oct 11 2026") => `You are powered by the model named fixture.\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /workspace/task\n  Workspace root folder: /workspace\n  Is directory a git repo: yes\n  Platform: darwin\n  Today's date: ${date}\n</env>`
const normal = (date) => ({ model: "fixture", messages: [{ role: "system", content: `Shared policy\n${environment(date)}\nMore shared policy` }, { role: "user", content: "Review 日本語." }], tools: [{ type: "function", function: { name: "read", parameters: {} } }] })

for (const asRequest of [false, true]) for (const kind of ["new", "old", "unknown"]) test(`environment layout freezes ${kind} session admission across restart for ${asRequest ? "Request" : "URL"}`, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-layout-session-"))
  removeLast(t, workspace)
  const store = await cacheLayoutStore(workspace)
  const sent = []
  let calls = 0
  const start = async () => {
    const input = { directory: "/workspace/task", worktree: "/workspace", client: { session: { async get({ path: request }) {
      calls++
      return { data: { id: request.id, time: { created: kind === "new" ? store.created + 1 : kind === "old" ? store.created - 1 : undefined } } }
    } } } }
    const hooks = await cacheLayoutPlugin(input, { workspace })
    const config = { provider: { fixture: { options: { fetch: async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response("ok") } } } } }
    await hooks.config(config)
    return config.provider.fixture.options.fetch
  }
  const headers = { "x-session-affinity": "ses_layout" }
  const send = async (body) => {
    const transport = await start()
    const url = "http://fixture.invalid/v1/chat/completions"
    const init = { method: "POST", headers, body: JSON.stringify(body) }
    return transport(asRequest ? new Request(url, init) : url, asRequest ? undefined : init)
  }
  const first = normal()
  await send(first)
  const resumed = normal("Mon Oct 12 2026")
  resumed.messages.push({ role: "assistant", content: "Finding." }, { role: "user", content: "Continue." })
  await send(resumed)
  assert.equal(calls, 1, "durable layout is never reclassified on resume")
  assert.deepEqual(sent[0].tools, first.tools)
  if (kind !== "new") {
    assert.deepEqual(sent, [first, resumed], "old/unknown sessions retain every request byte")
    return
  }
  assert.doesNotMatch(sent[0].messages[0].content, /Working directory|Today's date|\/workspace/)
  assert.equal(sent[0].messages[1].content, `${environment()}\n\nReview 日本語.`)
  assert.deepEqual(sent[1].messages.slice(0, 2), sent[0].messages, "date and first-user prefix are frozen")
  const summary = { ...resumed, messages: [{ role: "system", content: "Native summarizer." }, ...resumed.messages.slice(1), { role: "user", content: "Summarize." }] }
  await send(summary)
  assert.deepEqual(sent[2].messages[1], sent[0].messages[1], "summary receives the same frozen first-user prefix")
})

test("concurrent layout stores publish one immutable session choice", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-layout-publish-"))
  removeLast(t, workspace)
  const stores = await Promise.all([cacheLayoutStore(workspace), cacheLayoutStore(workspace)])
  assert.equal(stores[0].created, stores[1].created)
  const entries = await Promise.all(stores.map((store, index) => store.admit("ses_one", environment(String(index)), store.created + 1)))
  assert.deepEqual(entries[0], entries[1])
  assert.deepEqual(await (await cacheLayoutStore(workspace)).admit("ses_one", "Changed", 0), entries[0])
})

test("layout state refuses symlinked folders and malformed rollout metadata", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-layout-state-"))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "outside"))
  await symlink(path.join(workspace, "outside"), path.join(workspace, ".nurel"), "dir")
  assert.equal(await cacheLayoutStore(workspace), undefined)
  assert.deepEqual(await readdir(path.join(workspace, "outside")), [], "no state or ignore file is written through .nurel symlink")
  await rm(path.join(workspace, ".nurel"))
  const store = await cacheLayoutStore(workspace)
  assert.ok(store)
  await writeFile(path.join(workspace, ".nurel/cache-layout/rollout.json"), "not JSON", { mode: 0o600 })
  assert.equal(await cacheLayoutStore(workspace), undefined)
})

test("environment relocation preserves multipart images, authored text and unsupported shapes", () => {
  const body = normal()
  body.messages[1].content = [{ type: "text", text: "Look." }, { type: "image_url", image_url: { url: "data:image/png;base64,fixture" } }]
  const original = structuredClone(body)
  const input = { directory: "/workspace/task", worktree: "/workspace" }
  const changed = userEnvironment(body, input, environment())
  assert.deepEqual(body, original)
  assert.deepEqual(changed.messages[1].content.slice(1), body.messages[1].content.slice(1))
  assert.equal(changed.messages[1].content[0].text, `${environment()}\n\nLook.`)
  assert.deepEqual(userEnvironment(changed, input, environment()), changed, "idempotent prefix")
  body.messages[1].content.reverse()
  assert.equal(userEnvironment(body, input, environment()), body, "an unsupported first-user shape is never partially rewritten")
})

const executable = process.env.NURELCODE_TEST_OPENCODE
for (const legacy of [false, true]) test(`installed native ${legacy ? "pre-existing" : "new"} session and resume keep their render prefix`, { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    registry.compaction = { auto: false, prune: false }
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-layout", context: 524288, contextMode: "manual", generation: { reasoningRetention: "all", repetitionGuard: false } })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, compact: false }])
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const oldConfig = structuredClone(config)
    oldConfig.plugin.find((entry) => Array.isArray(entry) && entry[0].endsWith("/cache-layout-plugin.js"))[1] = {}
    const firstEnv = legacy ? { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(oldConfig) } : env
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Review the project."], { cwd: project, env: firstEnv }, { name: "new-session", timeout: 20000 })
    const sessionID = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(sessionID)
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionID, "Continue."], { cwd: project, env }, { name: "resumed-session", timeout: 20000 })
    const [normal, resumed] = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    if (legacy) {
      assert.match(normal.messages[0].content, /Here is some useful information about the environment/)
      assert.doesNotMatch(normal.messages.find((message) => message.role === "user").content, /^You are powered by the model named/)
    }
    if (!legacy) {
      assert.doesNotMatch(normal.messages[0].content, /Here is some useful information about the environment/)
      assert.match(normal.messages.find((message) => message.role === "user").content, /^You are powered by the model named/)
    }
    assert.equal(JSON.stringify(resumed.messages.slice(0, normal.messages.length)), JSON.stringify(normal.messages))
    assert.deepEqual(resumed.tools, normal.tools)
  }))
