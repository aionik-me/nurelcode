import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { keyStore } from "../src/keys.js"
import { clearCommand } from "../src/project-clear.js"
import { projectCache, projectScope } from "../src/project-scope.js"
import { cachedConnect, connectCacheWritten, documentKey, eraseConnectProject, readConnect, readMedia, readRoles, useConnectCache } from "../src/nurel-connect.js"
import { request, upload } from "../src/endpoints.js"
import { nurelFolders } from "../src/folders.js"
import { openRuntimeLog, closeRuntimeLog } from "../src/runtime-log.js"

const gateway = { kind: "nurel", baseURL: "https://gateway.invalid/v1", apiKeyEnv: "KEY", models: {} }
const receipt = (project) => ({ schema: "nurel.project-history/v1", project, can_delete: true, status: "deleted", complete: true, remaining: 0,
  verified: true, stores: { exchanges: 0, caches: 0, logs: 0 }, receipt: "done" })
const reply = (value) => Response.json(value, { headers: { "Cache-Control": "private, no-store" } })

async function sample(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "nc-clear-")))
  t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = path.join(home, "project")
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, "source"), "keep")
  await writeFile(path.join(workspace, ".nurel", "memory"), "private")
  return { env: { HOME: home, PATH: process.env.PATH }, workspace, registry: path.join(home, "registry.json"), write() {} }
}

test("project identity is stable under concurrent creation, unique per project and opaque", async (t) => {
  const { env, workspace } = await sample(t)
  const ids = await Promise.all(Array.from({ length: 6 }, () => projectScope(workspace, env, true)))
  assert.equal(new Set(ids.map((scope) => scope.id)).size, 1)
  assert.notEqual((await projectScope(env.HOME, env, true)).id, ids[0].id)
  assert.doesNotMatch(ids[0].id, /project/)
})

test("clear preview, cancellation, missing identity and local-only erasure", async (t) => {
  const options = await sample(t)
  const { workspace, env } = options
  const target = path.join(workspace, ".nurel", "memory")
  const root = await projectScope(workspace, env)
  const history = path.join(nurelFolders(env).state, "project-prompts", root.key)
  await mkdir(history, { recursive: true })
  await writeFile(path.join(history, "history.jsonl"), "old")
  await clearCommand([], options)
  await assert.rejects(clearCommand(["--apply"], options), /Cannot verify/)
  await clearCommand(["--apply", "--local-only"], { ...options, ask: async () => "yes" })
  assert.equal(await readFile(target, "utf8"), "private")
  await clearCommand(["--apply", "--local-only"], { ...options, ask: async () => "CLEAR " + workspace + " LOCAL ONLY" })
  await assert.rejects(readdir(history), { code: "ENOENT" })
  assert.deepEqual(await readdir(workspace), ["source"])
})

test("clear accepts outer horizontal padding only and explains a mismatched confirmation", async (t) => {
  const options = await sample(t)
  const workspace = path.join(options.env.HOME, "project  with spaces")
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  const target = path.join(workspace, ".nurel", "note")
  await writeFile(target, "keep")
  const phrase = `CLEAR ${workspace} LOCAL ONLY`
  const output = []
  const confirm = (answer) => clearCommand(["--apply", "--local-only"], { ...options, workspace,
    write: (text) => output.push(text), ask: async () => answer })
  for (const mismatch of [phrase.replace("  ", " "), phrase.replace("CLEAR ", "CLEAR  "), phrase.toLowerCase(),
    phrase + " extra", "CLEAR " + workspace, "ERASE EVERYTHING " + workspace + " LOCAL ONLY", "\n" + phrase]) {
    await confirm(mismatch)
    assert.match(output.at(-1), /did not match.*Nothing deleted/)
    assert.equal(await readFile(target, "utf8"), "keep")
  }
  await confirm(" \t " + phrase + " \u00a0\t")
  await assert.rejects(readFile(target), { code: "ENOENT" })
  assert.equal(await readFile(path.join(options.workspace, ".nurel", "memory"), "utf8"), "private")
})

test("a final space belonging to the project name is required", async (t) => {
  const options = await sample(t)
  const workspace = options.workspace + " "
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await projectScope(workspace, options.env, true)
  await writeFile(options.registry, JSON.stringify({ version: 1, main: null, specialists: {}, providers: { first: gateway } }))
  const lines = []
  await clearCommand(["--apply"], { ...options, workspace, ask: async () => "CLEAR " + options.workspace,
    write: (text) => lines.push(text), transport: async () => assert.fail("wrong path reached Connect") })
  assert.match(lines.at(-1), /Nothing deleted/)
})

test("whole-project removal requires its own phrase, keeps the directory and never follows a symlink", async (t) => {
  const options = await sample(t)
  const { workspace, env } = options
  await mkdir(path.join(workspace, ".git"))
  await writeFile(path.join(env.HOME, "outside"), "other")
  await symlink(env.HOME, path.join(workspace, "link"))
  const args = ["--apply", "--local-only", "--everything"]
  await clearCommand(args, { ...options, ask: async () => "CLEAR " + workspace + " LOCAL ONLY" })
  assert.ok((await readdir(workspace)).includes(".git"))
  await clearCommand(args, { ...options, ask: async () => "ERASE EVERYTHING " + workspace + " LOCAL ONLY" })
  assert.deepEqual(await readdir(workspace), [])
  assert.equal(await readFile(path.join(env.HOME, "outside"), "utf8"), "other")
})

test("Connect project deletion requires a matching final receipt and an independent read back", async (t) => {
  const { workspace, env } = await sample(t)
  const { id } = await projectScope(workspace, env, true)
  const calls = []
  const result = receipt(id)
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers["x-nurel-project"], req.headers.authorization, req.headers["cache-control"], req.headers["idempotency-key"]])
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, no-store" }).end(JSON.stringify(result))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const provider = { ...gateway, baseURL: "http://127.0.0.1:" + server.address().port + "/v1" }
  const scoped = { ...env, KEY: "private", NUREL_PROJECT_SCOPE: id }
  await assert.rejects(eraseConnectProject(provider, "11111111-1111-1111-1111-111111111111", scoped), /Invalid Connect/)
  assert.equal(await eraseConnectProject(provider, id, scoped), "done")
  assert.deepEqual(calls, ["GET", "DELETE", "GET"].map((method) => [method, "/nurel/v1/projects/" + id + "/history", id, "Bearer private", "no-store", id]))
  result.remaining = 1
  await assert.rejects(eraseConnectProject(provider, id, scoped), /incomplete/)
  result.project = "other"
  await assert.rejects(eraseConnectProject(provider, id, scoped), /not confirmed/)
  assert.equal(calls.at(-1)[0], "GET")
})

test("disabled or changed Connect destinations block deletion without sending credentials", async (t) => {
  const options = await sample(t)
  const { workspace, env, registry } = options
  const scope = await projectScope(workspace, env, true)
  env.KEY = "synthetic"
  const config = { version: 1, main: null, specialists: {}, providers: { current: gateway } }
  await writeFile(registry, JSON.stringify({ ...config, disabledProviders: { old: gateway } }))
  const calls = []
  options.transport = async (url) => { calls.push(url); return reply(receipt(scope.id)) }
  options.ask = async () => "CLEAR " + workspace
  await assert.rejects(clearCommand(["--apply"], options), /Cannot verify/)
  await writeFile(registry, JSON.stringify(config))
  options.ask = async () => {
    await writeFile(registry, JSON.stringify({ ...config, providers: { new: gateway } }))
    return "CLEAR " + workspace
  }
  await assert.rejects(clearCommand(["--apply"], options), /gateways changed/)
  assert.equal(calls.length, 0)
  assert.equal(await readFile(scope.file, "utf8"), scope.id)
  assert.equal(await readFile(path.join(workspace, ".nurel", "memory"), "utf8"), "private")
})

test("both remote acknowledgements must prove erasure in every store", async (t) => {
  const { workspace, env } = await sample(t)
  const { id } = await projectScope(workspace, env, true)
  const record = receipt(id)
  for (const invalid of [
    { verified: undefined }, { verified: false }, { complete: false }, { remaining: "0" }, { status: "pending" },
    { receipt: " " }, { receipt: "other" }, { project: "another" }, { stores: undefined },
    ...["caches", "logs", "exchanges", "pending"].map((name) => ({ stores: { ...record.stores, [name]: 1 } })),
  ]) for (const bad of [2, 3]) {
    let call = 0
    await assert.rejects(eraseConnectProject(gateway, id, { ...env, KEY: "synthetic" }, async () =>
      reply(++call === bad ? { ...record, ...invalid } : record)), /incomplete/)
  }
  for (const response of [Response.json(record), Response.json(record, { status: 202, headers: { "Cache-Control": "no-store" } })])
    await assert.rejects(eraseConnectProject(gateway, id, { ...env, KEY: "synthetic" }, async () => response), /incomplete/)
})

test("Connect metadata, chat, media jobs and file uploads use the launch identity only on Connect", async (t) => {
  const { workspace, env } = await sample(t)
  const { id } = await projectScope(workspace, env, true)
  const scoped = { ...env, KEY: "synthetic", NUREL_PROJECT_SCOPE: id }
  const seen = []
  const transport = async (url, init) => {
    seen.push([new URL(url).pathname, new Headers(init.headers).get("X-Nurel-Project")])
    return Response.json({ schema: "nurel.connect/v1", roles: {}, models: [], data: [] })
  }
  await readConnect(gateway, scoped, transport)
  await readRoles(gateway, scoped, transport)
  await readMedia(gateway, scoped, transport)
  const extra = { headers: { "x-nurel-project": "spoof" } }
  for (const route of ["chat/completions", "images/generations", "videos", "meshes", "audio/speech"])
    await (await request(gateway, route, {}, scoped, 1000, transport, "test", undefined, extra)).json()
  await upload(gateway, "files", new FormData(), scoped, 1000, transport)
  await (await request({ ...gateway, kind: "openai-compatible" }, "chat/completions", {}, scoped, 1000, transport, "test", undefined, extra)).json()
  assert.equal(seen.length, 10)
  assert.ok(seen.slice(0, -1).every(([, project]) => project === id))
  assert.equal(seen.at(-1)[1], null)
})

test("Connect discovery shares simultaneous reads only within a project and keeps scoped cache keys opaque", async (t) => {
  const options = await sample(t)
  const { env, workspace } = options
  const ids = await Promise.all([workspace, env.HOME].map(async (root) => (await projectScope(root, env, true)).id))
  const [first, second] = ids.map((id) => ({ ...env, KEY: "same-account", NUREL_PROJECT_SCOPE: id }))
  const seen = []
  const transport = async (url, init) => {
    const headers = new Headers(init.headers)
    const id = headers.get("X-Nurel-Project")
    seen.push([id, headers.get("If-None-Match")])
    return Response.json({ schema: "nurel.connect/v1", models: [], roles: {}, data: [], rev: ids.indexOf(id) + 1 }, { headers: { ETag: '"one"' } })
  }
  const shared = path.join(env.HOME, "connect-cache.json")
  await useConnectCache(shared, first)
  await readConnect(gateway, first, transport)
  assert.equal(cachedConnect(gateway, second), undefined)
  await useConnectCache(shared, second)
  await readConnect(gateway, second, transport)
  await connectCacheWritten()
  await assert.rejects(readFile(shared), { code: "ENOENT" })
  const files = ids.map((id) => projectCache(env, id))
  for (const [index, scope] of [first, second].entries())
    assert.deepEqual(Object.keys(JSON.parse(await readFile(files[index], "utf8")).documents), [documentKey(gateway, scope)])
  assert.equal(cachedConnect(gateway, first).doc.rev, 1)
  assert.equal(cachedConnect(gateway, second).doc.rev, 2)
  assert.deepEqual(seen.splice(0), ids.map((id) => [id, null]))
  await Promise.all([first, second, first].map((scope) => readMedia(gateway, scope, transport)))
  assert.deepEqual(seen, ids.map((id) => [id, null]))
  assert.ok(!documentKey(gateway, first).includes(ids[0]))
  assert.ok(!documentKey(gateway, first).includes(first.KEY))
  await clearCommand(["--apply", "--local-only"], { ...options, ask: async () => "CLEAR " + workspace + " LOCAL ONLY" })
  await assert.rejects(readFile(files[0]), { code: "ENOENT" })
  assert.ok(await readFile(files[1], "utf8"))
})

test("clear preflights every gateway before deletion and keeps local project state until all verify", async (t) => {
  const options = await sample(t)
  const { workspace, env, registry } = options
  const scope = await projectScope(workspace, env, true)
  env.NURELCODE_KEY_STORE = "file"
  await keyStore({ env }).set("KEY", "synthetic")
  const config = { version: 1, main: null, specialists: {}, providers: { first: gateway, second: { ...gateway, baseURL: "https://second.invalid/v1" } } }
  await writeFile(registry, JSON.stringify(config))
  const opened = await openRuntimeLog(env, new Date(), scope.key)
  const other = await openRuntimeLog(env, new Date(), (await projectScope(env.HOME, env, true)).key)
  for (const log of [opened, other]) {
    await log.handle.write("synthetic")
    await closeRuntimeLog(log)
  }
  options.ask = async () => "CLEAR " + workspace
  const calls = []
  let stage = "unavailable"
  options.transport = async (url, init) => {
    const name = new URL(url).hostname
    calls.push([name, init.method])
    if (name === "second.invalid" && stage === "unavailable") return Response.json({}, { status: 404 })
    if (name === "second.invalid" && stage === "blocked" && init.method === "DELETE")
      return reply({ ...receipt(scope.id), verification_blocker: "legacy_inference" })
    if (name === "second.invalid" && stage === "partial" && init.method === "DELETE") return reply({ ...receipt(scope.id), verified: false })
    return reply(receipt(scope.id))
  }
  await clearCommand([], options)
  await clearCommand(["--apply"], { ...options, ask: async () => "cancel" })
  assert.equal(env.KEY, undefined)
  assert.equal(calls.length, 0)
  await assert.rejects(clearCommand(["--apply"], options), /Cannot verify.*second/)
  assert.equal(env.KEY, "synthetic")
  assert.deepEqual(calls.map((item) => item[1]), ["GET", "GET"])
  stage = "blocked"
  await assert.rejects(clearCommand(["--apply"], options), (error) => {
    assert.match(error.message, /Some remote data may already be deleted/)
    assert.ok(error.message.includes(scope.id))
    return true
  })
  assert.equal(await readFile(scope.file, "utf8"), scope.id)
  assert.equal(await readFile(path.join(workspace, ".nurel", "memory"), "utf8"), "private")
  stage = "partial"
  await assert.rejects(clearCommand(["--apply"], options), /second is unverified/)
  assert.equal(await readFile(scope.file, "utf8"), scope.id)
  assert.equal(await readFile(opened.file, "utf8"), "synthetic")
  assert.equal(await readFile(path.join(workspace, ".nurel", "memory"), "utf8"), "private")
  stage = "complete"
  const messages = []
  options.write = (text) => messages.push(text)
  options.ask = async () => "CLEAR " + workspace + " "
  await clearCommand(["--apply"], options)
  assert.deepEqual(messages.filter((text) => text.includes("verified deletion.")).map((text) => text.split(" ")[0]), ["first", "second"])
  assert.deepEqual(calls.slice(-6).map((item) => item[1]), ["GET", "GET", "DELETE", "GET", "DELETE", "GET"])
  await assert.rejects(readFile(scope.file), { code: "ENOENT" })
  await assert.rejects(readFile(opened.file), { code: "ENOENT" })
  assert.equal(await readFile(other.file, "utf8"), "synthetic")
  assert.deepEqual(await readdir(workspace), ["source"])
})

test("clear leaves external worktrees and redirected project identifiers untouched", async (t) => {
  const options = await sample(t)
  const { workspace, env } = options
  const metadata = path.join(workspace, ".git", "worktrees", "other")
  await mkdir(metadata, { recursive: true })
  const external = path.join(env.HOME, "external")
  await writeFile(external, "outside")
  await writeFile(path.join(metadata, "gitdir"), external)
  await assert.rejects(clearCommand(["--apply", "--local-only", "--everything"], {
    ...options, ask: async () => "ERASE EVERYTHING " + workspace + " LOCAL ONLY",
  }), /Another worktree/)
  assert.equal(await readFile(path.join(workspace, ".nurel", "memory"), "utf8"), "private")
  const other = await projectScope(env.HOME, env, true)
  await symlink(other.file, (await projectScope(workspace, env)).file)
  await assert.rejects(clearCommand([], options), /redirected Connect project/)
  assert.equal(await readFile(other.file, "utf8"), other.id)
})

test("clear drops only the selected project's deletion records, including failure messages", async (t) => {
  const options = await sample(t)
  const { workspace, env } = options
  const folder = path.join(nurelFolders(env).data, "runtime")
  await mkdir(folder, { recursive: true })
  const file = path.join(folder, "session-deletions.jsonl")
  const sibling = { directory: env.HOME, title: "keep" }
  const history = [{ workspace, by: "tidy", error: "private" }, { by: "prune", deleted: [{ directory: workspace, title: "private" }, sibling] }]
  await writeFile(file, history.map((record) => JSON.stringify(record)).join("\n"))
  await clearCommand(["--apply", "--local-only"], { ...options, ask: async () => "CLEAR " + workspace + " LOCAL ONLY" })
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { by: "prune", deleted: [sibling] })
})

test("project clear --check only preflights the existing project and never confirms or erases", async (t) => {
  const options = await sample(t)
  const { workspace, env, registry } = options
  const lines = []
  const calls = []
  const settings = { version: 1, main: null, specialists: {}, providers: { east: gateway, west: { ...gateway, baseURL: "https://west.invalid/v1" } } }
  await writeFile(registry, JSON.stringify(settings))
  env.KEY = "synthetic"
  options.ask = () => assert.fail("No prompt during a read-only check")
  options.write = (line) => lines.push(line)
  options.transport = () => assert.fail("No network without a saved project identity")
  await assert.rejects(clearCommand(["--check"], options), /No saved project identity/)
  assert.equal((await projectScope(workspace, env)).id, undefined)
  const scope = await projectScope(workspace, env, true)
  for (const flag of ["--apply", "--local-only", "--everything"])
    await assert.rejects(clearCommand(["--check", flag], options), /on its own/)
  let ready = false
  options.transport = async (url, init) => {
    const host = new URL(url).host
    calls.push([host, init.method, init.headers["X-Nurel-Project"]])
    if (!ready) return Response.json({ error: { message: "private server details" } }, { status: host === "west.invalid" ? 403 : 404 })
    return reply({ schema: "nurel.project-history/v1", project: scope.id, can_delete: true, status: "pending" })
  }
  await assert.rejects(clearCommand(["--check"], options), (error) => {
    assert.match(error.message, /east .*HTTP 404/)
    assert.match(error.message, /west .*HTTP 403/)
    assert.doesNotMatch(error.message, /private server details|synthetic/)
    return true
  })
  const transport = options.transport
  options.transport = async (url, init) => {
    assert.equal(init.method, "GET")
    const code = new URL(url).host === "west.invalid" ? "project_unknown" : "not_found"
    return Response.json({ error: { code, message: "private server details" } }, { status: 404 })
  }
  await assert.rejects(clearCommand(["--check"], options), (error) => {
    assert.match(error.message, /east .*history route may be missing/)
    assert.match(error.message, /west .*no matching project history/)
    assert.match(error.message, /No deletion started/)
    assert.doesNotMatch(error.message, /private server details|synthetic/)
    return true
  })
  options.transport = transport
  ready = true
  await clearCommand(["--check"], options)
  const requests = [["gateway.invalid", "GET", scope.id], ["west.invalid", "GET", scope.id]]
  assert.deepEqual(calls, [...requests, ...requests])
  assert.match(lines.join(""), /Worker cleanup still requires verified deletion receipts/)
  assert.match(lines.join(""), /reports deletion still pending/)
  options.transport = async (_, init) => {
    assert.equal(init.method, "GET")
    return reply({ schema: "nurel.project-history/v1", project: scope.id, can_delete: true,
      status: "pending", verification_blocker: "legacy_inference", message: "private details" })
  }
  await assert.rejects(clearCommand(["--check"], options), (error) => {
    assert.match(error.message, /Waiting or retrying cannot verify/)
    assert.doesNotMatch(error.message, /private details/)
    return true
  })
  assert.equal(await readFile(scope.file, "utf8"), scope.id)
  assert.equal(await readFile(path.join(workspace, ".nurel", "memory"), "utf8"), "private")
})
