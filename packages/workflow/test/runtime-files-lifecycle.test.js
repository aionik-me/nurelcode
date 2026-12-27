import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { verifyRuntime } from "../src/runtime-verify.js"
import { removeLast } from "./fixtures/remove-last.js"

// The SDK is the pinned runtime's real package; the candidate is Node, not a Native runtime. Its
// loopback server derives every Files/Changes answer from C25's actual private Git repositories.
const modules = process.env.NURELCODE_TEST_PLUGIN_MODULES
// late-handler listens at once but attaches its request handler 1.5 s later, as 1.19.4's server
// does under load: a request accepted before then is never answered. C25 asks only once the server
// announces it is listening; a request in that gap would hold it until this stand-in ends itself.
for (const mode of ["normal", "exit42", "exit0-holdpipe", "late-handler", "exit-before-listening"]) test(`C25 grades the server lifetime, not just its Files answers: ${mode}`, {
  skip: modules ? false : "needs the runtime SDK in NURELCODE_TEST_PLUGIN_MODULES", timeout: 30000,
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-files-lifetime-"))
  removeLast(t, directory)
  const candidate = path.join(directory, "candidate")
  await writeFile(candidate, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), http = require("node:http"), cp = require("node:child_process")
const args = process.argv.slice(2)
if (args[0] === "--version") { console.log("1.19.4"); process.exit(0) }
if (args[0] !== "serve") process.exit(2)
const fixture = path.dirname(process.cwd()), mode = ${JSON.stringify(mode)}
const trace = { pid: process.pid, requests: [] }
const save = () => fs.writeFileSync(path.join(fixture, "files-server-lifetime.json"), JSON.stringify(trace))
save()
process.on("exit", code => { trace.actualExit = code; save() })
if (mode === "exit-before-listening") process.exit(42)
const git = (cwd, ...values) => cp.execFileSync("git", values, { cwd, encoding: "utf8" })
const handle = (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1")
  const directory = url.searchParams.get("directory")
  if (!directory || !path.resolve(directory).startsWith(fixture + path.sep)) return response.writeHead(403).end()
  const expected = "Basic " + Buffer.from(process.env.OPENCODE_SERVER_USERNAME + ":" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64")
  if (request.headers.authorization !== expected) return response.writeHead(401).end()
  trace.requests.push({ route: url.pathname, directory, method: request.method }); save()
  const plain = path.basename(directory) === "files-plain"
  const repository = plain ? undefined : git(directory, "rev-parse", "--show-toplevel").trim()
  const status = () => {
    if (plain) return []
    const modified = git(repository, "diff", "--name-only", "-z", "HEAD", "--", "app").split("\\0").filter(Boolean)
    const added = git(repository, "ls-files", "--others", "--exclude-standard", "-z", "--", "app").split("\\0").filter(Boolean)
    return [...modified.map(file => {
      const counts = git(repository, "diff", "--numstat", "HEAD", "--", file).split("\\t")
      return { file, status: "modified", additions: Number(counts[0]), deletions: Number(counts[1]) }
    }), ...added.map(file => ({ file, status: "added", additions: fs.readFileSync(path.join(repository, file), "utf8").split("\\n").length - 1, deletions: 0 }))].sort((a,b) => a.file < b.file ? -1 : 1)
  }
  const value = url.pathname === "/path" ? { worktree: plain ? "/" : repository, directory }
    : url.pathname === "/file" ? fs.readdirSync(directory, { withFileTypes: true }).map(entry => ({ name: entry.name, path: path.join(directory, entry.name), type: entry.isDirectory() ? "directory" : "file", ignored: false }))
    : url.pathname === "/file/status" ? []
    : url.pathname === "/vcs" ? { branch: "main" }
    : url.pathname === "/vcs/status" ? status()
    : url.pathname === "/vcs/diff" ? status().map(item => ({ ...item, patch: item.status === "added" ? "" : git(repository, "diff", "--no-color", "HEAD", "--", item.file) }))
    : undefined
  if (value === undefined) return response.writeHead(404).end()
  const body = JSON.stringify(value)
  if (mode.startsWith("exit") && plain && trace.requests.filter(item => path.basename(item.directory) === "files-plain").length === 4) response.once("finish", () => {
    if (mode === "exit42") process.exit(42)
    // Its exit precedes the expected stop, but close waits on this owned child's inherited pipes.
    trace.holderPID = cp.spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 1200)"], { stdio: ["ignore", "inherit", "inherit"] }).pid
    save(); process.exit(0)
  })
  response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body)
}
const port = Number(args[args.indexOf("--port") + 1])
const server = http.createServer().on("connection", () => { if (!trace.announced) { trace.early = (trace.early ?? 0) + 1; save() } })
server.listen(port, "127.0.0.1", () => setTimeout(() => {
  server.on("request", handle)
  trace.announced = true
  save()
  console.log("opencode server listening on http://127.0.0.1:" + port)
}, mode === "late-handler" ? 1500 : 0))
if (mode === "late-handler") setTimeout(() => process.exit(9), 10000)
`, { mode: 0o700 })
  const report = await verifyRuntime({ candidate, modules, only: ["files"], keep: true })
  const trace = JSON.parse(await readFile(path.join(report.workspace, "files-server-lifetime.json"), "utf8"))
  assert.deepEqual(report.checks.map((check) => check.id), ["C25"])
  assert.equal(trace.requests.length, mode === "exit-before-listening" ? 0 : 20)
  assert.equal(trace.early, undefined, "no connection before the server announced it listens")
  assert.ok(trace.requests.every((request) => request.method === "GET" && !/session|message|prompt/.test(request.route)))
  if (mode.startsWith("exit")) assert.equal(trace.actualExit, mode === "exit0-holdpipe" ? 0 : 42)
  t.diagnostic(JSON.stringify({ mode, serverPID: trace.pid, holderPID: trace.holderPID, actualExit: trace.actualExit, requests: trace.requests.length, announced: Boolean(trace.announced), grade: report.checks[0], workspace: report.workspace }))
  assert.equal(report.checks[0].ok, ["normal", "late-handler"].includes(mode), "valid Files answers do not excuse a server exit before its stop")
  if (mode === "exit-before-listening") {
    assert.equal(trace.announced, undefined)
    assert.match(report.checks[0].detail, /server ended before it announced it was listening: exit 42/)
    assert.deepEqual(JSON.parse(await readFile(path.join(report.workspace, "files-observation.json"), "utf8")).events, [])
  }
  // A negative grade keeps its failure evidence too; it goes with the workspace, and its folder with the
  // last of it (a run that leaves it fails, test/run.js).
  for (const folder of [report.workspace, report.diagnostics].filter(Boolean)) await rm(folder, { recursive: true, force: true })
  if (report.diagnostics) await rmdir(path.dirname(report.diagnostics)).catch(() => {})
})
