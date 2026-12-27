import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { EventEmitter } from "node:events"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { FILE_REQUESTS, localAccess } from "../src/files.js"
import { addImage } from "../src/image-library.js"
import { remoteFiles } from "../src/ui/files-remote.js"
import { tuiRuntime } from "../src/engine/ui.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// A model server that only counts what reaches it: no file request may start a turn.
async function modelServer(t) {
  const requests = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    request.resume()
    response.writeHead(500).end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` }
}

// The runtime serving `project`, and the TUI's half of it as an attached TUI on another machine
// runs it: the runtime's own client, NurelCode's TUI adapter and the Files panel's remote calls.
async function serve(t, { directory, run }, model, { plugins = true } = {}) {
  const project = path.join(directory, "project")
  const registry = teamRegistry()
  registry.providers.lan.baseURL = model.url
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, project)
  if (!plugins) config.plugin = config.plugin.filter(([url]) => !url.endsWith("/inline-commands-plugin.js"))
  const { createOpencodeClient } = await import(path.join(project, ".opencode/node_modules/@opencode-ai/sdk/dist/v2/client.js"))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const client = createOpencodeClient({ baseUrl: base, directory: project })
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: {
    ...privateEnvironment(), HOME: path.join(directory, "home"), OPENCODE_TEST_HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  } }, { name: plugins ? "serve" : "serve-without-plugin", timeout: 100000, stop: stop.signal })
    .then((result) => ({ result }), (error) => ({ error }))
  const ended = exited.then((outcome) => outcome.error ?? new Error("the server exited before it answered"))
  const deadline = AbortSignal.timeout(60000)
  try {
    while (true) {
      t.signal.throwIfAborted()
      const ready = await Promise.race([
        fetch(`${base}/session`, { signal: AbortSignal.any([t.signal, deadline, AbortSignal.timeout(500)]) }).then((response) => response.ok, () => false),
        ended,
      ])
      if (ready === true) break
      if (ready instanceof Error) throw ready
      if (deadline.aborted) throw new Error("the server did not answer within 60 s")
      await setTimeout(250, undefined, { signal: t.signal })
    }
  } catch (error) {
    stop.abort()
    await exited
    throw error
  }
  const events = new EventEmitter()
  const attach = () => {
    // keymap: a keymap runtime's terminal API (src/engine/v1/tui.js tuiProfile); the panel presses no keys.
    const rt = tuiRuntime({ client, keymap: {}, state: { path: { directory: project } }, event: { on(type, listener) {
      events.on(type, listener)
      return () => events.off(type, listener)
    } }, lifecycle: { signal: stop.signal, onDispose(dispose) {
      stop.signal.addEventListener("abort", dispose, { once: true })
      return () => stop.signal.removeEventListener("abort", dispose)
    } } })
    return { rt, files: remoteFiles(rt.serverRequest, rt.files.read) }
  }
  const api = async (route) => (await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(project)}`)).json()
  // The server's own output once it stopped: a refusal prints nothing there.
  return { project, client, attach, api, stop: async () => {
    stop.abort()
    const ended = await exited
    return ended.error?.message ?? `${ended.result.stdout}${ended.result.stderr}`
  } }
}

async function fixture(directory) {
  for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "project", "src", "app.js"), "export const app = 1\n")
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
}

test("installed runtime: a Files panel attached from another machine saves the server's file through its hidden session, verified, and a conflict is refused", { skip: !executable, timeout: 180000 }, (t) =>
  withRuntimeFixture({ name: "files-remote", timeout: 180000, signal: t.signal, runtime: executable }, async (context) => {
    await fixture(context.directory)
    const model = await modelServer(t)
    const server = await serve(t, context, model)
    try {
      const main = (await server.client.session.create({ title: "The user's chat" })).data
      // This machine does not hold the runtime's folder: the panel sees the listing, not the files.
      const names = (await server.client.file.list({ path: "." })).data.map((node) => node.name)
      assert.equal((await localAccess(path.join(context.directory, "elsewhere", "project"), names)).writable, false)
      const panel = server.attach()
      assert.equal(await panel.files.probe(), true, "the server takes file requests")
      const opened = await panel.files.open("src/app.js")
      assert.deepEqual(opened, { text: "export const app = 1\n", harness: false }, "the server's exact text, which the runtime's own read trims")
      await panel.files.save("src/app.js", "export const app = 2\n", { expected: opened.text })
      assert.equal(await readFile(path.join(server.project, "src/app.js"), "utf8"), "export const app = 2\n", "the server's file holds the save")
      assert.equal((await server.client.file.read({ path: "src/app.js" })).data.content, "export const app = 2", "and the runtime reads it back")
      await writeFile(path.join(server.project, "src/app.js"), "export const app = 'someone else'\n")
      await assert.rejects(panel.files.save("src/app.js", "export const app = 3\n", { expected: "export const app = 2\n" }), { code: "ECHANGED", message: /changed on disk since you opened it; not saved/ })
      assert.equal(await readFile(path.join(server.project, "src/app.js"), "utf8"), "export const app = 'someone else'\n", "a conflict leaves the file as it is")
      assert.equal(await panel.files.read("src/app.js"), "export const app = 'someone else'\n", "Revert reads the server's text")
      assert.deepEqual(await panel.files.check("src/new.md"), { harness: false })
      // About 1.5 MB of text, which crosses the runtime's HTTP layer as one message.
      const large = `${"0123456789abcdef".repeat(96 * 1024)}\n`
      await panel.files.save("src/new.md", large, {})
      assert.equal(await readFile(path.join(server.project, "src/new.md"), "utf8"), large)
      // The server measures its files too, so the panel reads none whole that is over its limits.
      assert.deepEqual(await panel.files.sizes(["src/app.js", "src/new.md", "src"]),
        new Map([["src/app.js", Buffer.byteLength("export const app = 'someone else'\n")], ["src/new.md", Buffer.byteLength(large)], ["src", undefined]]))
      // The server's image library reaches the panel's image viewer: its record of an image by the
      // image's sha256, and the user's tags kept there.
      const kept = await addImage(server.project, solidPNG(8, 8, [9, 9, 9]), { source: "read", path: "src/pic.png" })
      assert.deepEqual([...(await panel.files.images([kept.hash])).values()].map((entry) => entry.record.id), [kept.id])
      assert.deepEqual((await panel.files.tags(kept.hash, ["remote"])).record.tags, ["remote"])
      await assert.rejects(panel.files.save("../escape.md", "x\n", {}), /is outside the project folder/)
      // Another attached UI finds the same hidden session by its title.
      assert.equal(await server.attach().files.probe(), true)
      const sessions = (await server.client.session.list({})).data
      const hidden = sessions.filter((session) => session.title === FILE_REQUESTS.session)
      assert.equal(hidden.length, 1, "one hidden session per server")
      assert.notEqual(hidden[0].parentID, undefined, "a child session, which the session list and --continue never offer")
      assert.ok(!sessions.some((session) => session.id === hidden[0].parentID), "of no chat's family")
      assert.deepEqual((await server.client.session.list({ roots: true })).data.map((session) => session.id), [main.id], "the user's chats are the only root sessions")
      assert.deepEqual(await server.api(`/session/${hidden[0].id}/message`), [], "no file request was stored")
      assert.deepEqual(await server.api(`/session/${main.id}/message`), [], "the user's chat is untouched")
      assert.deepEqual(model.requests, [], "no file request started a turn")
      assert.deepEqual(Object.keys((await server.client.session.status()).data), [], "no session is busy")
      // A hidden session deleted meanwhile is found out before the request goes, and made again.
      await server.client.session.delete({ sessionID: hidden[0].id })
      await panel.files.save("src/app.js", "export const app = 4\n", { expected: "export const app = 'someone else'\n" })
      assert.equal(await readFile(path.join(server.project, "src/app.js"), "utf8"), "export const app = 4\n")
      assert.equal((await server.client.session.list({})).data.filter((session) => session.title === FILE_REQUESTS.session).length, 1)
      const printed = await server.stop()
      assert.doesNotMatch(printed, /error|undefined|not found/i, `the server printed nothing about the requests: ${printed}`)
    } finally {
      await server.stop()
    }
  }))

test("installed runtime: a server without NurelCode's file requests leaves the panel read-only, and the request starts no turn", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "files-remote-older", timeout: 120000, signal: t.signal, runtime: executable }, async (context) => {
    await fixture(context.directory)
    const model = await modelServer(t)
    const server = await serve(t, context, model, { plugins: false })
    try {
      const panel = server.attach()
      assert.equal(await panel.files.probe(), false)
      assert.match((await panel.files.open("src/app.js")).reason, /does not take file requests/)
      assert.equal(await readFile(path.join(server.project, "src/app.js"), "utf8"), "export const app = 1\n")
      const [hidden] = (await server.client.session.list({})).data.filter((session) => session.title === FILE_REQUESTS.session)
      assert.equal((await server.api(`/session/${hidden.id}/message`)).length, 2, "without the plugin the runtime keeps each request as a message, in the hidden session only")
      await setTimeout(1000)
      assert.deepEqual(model.requests, [], "and starts no turn")
    } finally {
      await server.stop()
    }
  }))
