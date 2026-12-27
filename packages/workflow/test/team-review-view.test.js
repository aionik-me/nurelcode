import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { testBrowser } from "./fixtures/browser.js"
import { findGodot } from "../src/plugins/godot/install.js"
import { machinePool } from "../src/machine-pool.js"
import { saveRegistry } from "../src/registry.js"
import { measuredOnGrid, privateStateHome } from "./fixtures/vision-frames.js"
import { AS_SEEN, SCENE_ONLY, groupShots, listShots } from "../src/screenshots.js"
import { readTeamLog } from "../src/team-log.js"
import { pluginTool } from "../src/plugin-api.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { bindReviewInput } from "../src/team-review-input.js"
import { reviewViewTool, viewCandidate } from "../src/team-review-view.js"
import { freePort, serveCheckout, waitForPort } from "../src/serve-checkout.js"
import { verifyReviewWorktree } from "../src/team-review-worktree.js"
import { reviewTask } from "./fixtures/review-task.js"
import { fakeGodot } from "./fixtures/fake-godot.js"
import { removeLast } from "./fixtures/remove-last.js"
import { testingTrust, trustTesting } from "../src/test-tiers.js"

const browser = await testBrowser()
const realGodot = await findGodot().catch(() => undefined)
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
// Shots measure their describers' position frames in a state folder of this file's own.
await privateStateHome()
const server = fileURLToPath(new URL("./fixtures/review-app-server.cjs", import.meta.url))
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const PAGE = `<!doctype html><title>Login</title><h1>Sign in</h1><script>console.error("login form failed to load its styles")</script>`
// A canvas scene under a HUD, as a three.js app shows it.
const HANGAR = `<!doctype html><title>Hangar</title><body style="margin:0"><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<div style="position:fixed;left:0;top:0;width:200px;height:100px;background:#f00">HUD</div>
<script>const c = document.getElementById("c"); c.width = innerWidth; c.height = innerHeight; const x = c.getContext("2d"); x.fillStyle = "#00f"; x.fillRect(0, 0, c.width, c.height)</script>`

// A task's candidate under review by code-review in its real review checkout, the reviewer's
// session registered, and the project's serve command set with serve(command). native: the review's
// frozen input is bound to the reviewer's native user, as the review runner leaves it. files are the
// candidate's files in src/api.
async function reviewing(t, { native = false, godot = false, prompt, baseFiles, files = { "index.html": PAGE, "hangar.html": HANGAR } } = {}) {
  const setup = await reviewTask(t, { candidateFiles: files, godot, prompt, baseFiles })
  const execution = createReviewExecution(setup.store)
  const claim = await execution.acquire(setup.review.id)
  t.after(() => execution.release(claim.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  if (native) await execution.confirmSession(claim.ticket, { ...(await execution.beginCreation(claim.ticket)).intent, id: "ses_reviewer" })
  await setup.store.registerReviewer({ sessionID: "ses_reviewer", directory: setup.review.directory, agent: "code-review" })
  const input = native ? await execution.admit(claim.ticket, { text: "Review candidate", system: "Frozen reviewer", planNotes: false }) : undefined
  if (native) {
    await execution.dispatch(claim.ticket)
    await bindReviewInput({ store: setup.store, reviewRunner: execution, directory: setup.review.directory }, { sessionID: "ses_reviewer", agent: "code-review", model: input.payload.model },
      { message: { role: "user", id: "msg_review", sessionID: "ses_reviewer" }, parts: input.payload.parts })
  }
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-view-")))
  removeLast(t, scratch)
  const registry = path.join(scratch, "registry.json")
  await saveRegistry(registry, example)
  // The machine's slots and lower priority, as a review's setup gets them, in a private folder.
  const machine = machinePool({ registry, directory: path.join(scratch, "slots") })
  // The user's own serve setting, allowed as the user allows it (nurelcode testing trust) unless allow is false.
  const serve = async (command, { allow = true } = {}) => {
    await mkdir(path.join(setup.workspace, ".nurel"), { recursive: true })
    await writeFile(path.join(setup.workspace, ".nurel/testing.json"), JSON.stringify({ serve: command }))
    if (allow) await trustTesting(setup.workspace, (await testingTrust(setup.workspace)).hash)
  }
  const view = (args = {}, options = {}) => viewCandidate({ store: setup.store, machine, registry, review: setup.review, args,
    context: { sessionID: "ses_reviewer", messageID: "msg_reviewer", callID: "call_view" }, deadlineAt: Date.now() + 120000, ...options })
  return { ...setup, execution, input, machine, scratch, registry, serve, view }
}

// A process that is gone: killed and reaped, which may take its parent a moment.
async function gone(pid) {
  for (const until = Date.now() + 5000; Date.now() < until; await setTimeout(50)) {
    try { process.kill(pid, 0) } catch (error) { if (error.code === "ESRCH") return true }
  }
  return false
}

test("the port wait finds a server on either loopback address, and stops waiting when its command ended or its time is up", async (t) => {
  const port = await freePort()
  assert.equal(await waitForPort(port, { until: Date.now() + 300 }), undefined, "nothing listens on a port the system just gave out")
  const ended = { value: false }
  const started = Date.now()
  void setTimeout(200).then(() => { ended.value = true })
  assert.equal(await waitForPort(port, { until: Date.now() + 20000, ended: () => ended.value }), undefined)
  assert.ok(Date.now() - started < 3000, "a command that ended is not waited for")
  const late = net.createServer()
  t.after(() => late.close())
  void setTimeout(300).then(() => late.listen(port, "127.0.0.1"))
  assert.equal(await waitForPort(port, { until: Date.now() + 20000 }), "127.0.0.1", "a server that starts listening later is found")
  const six = net.createServer()
  await new Promise((resolve) => six.once("error", resolve).listen(0, "::1", resolve))
  if (six.listening) {
    t.after(() => six.close())
    assert.equal(await waitForPort(six.address().port, { until: Date.now() + 2000 }), "::1", "a server on ::1 only is found there")
  }
  await assert.rejects(waitForPort(await freePort(), { until: Date.now() + 20000, signal: AbortSignal.timeout(200) }), /abort|timeout/i, "the reviewer's abort ends the wait")
})

// A serve command that is the node script given, served from a scratch folder of its own and looked
// at by fetching its page: run(script, options, entry) resolves serveCheckout's answer, its value
// { origin, body }, for serve as resolveServe gives it with the setting's entry (port, listener).
// another(host, { after, port }) is a machine on which another program listens on PORT (or port) at
// host: just before the serve command starts, as any program may take the free port NurelCode gave
// out, or with after a moment after it started, as a daemon the command asks (docker compose) does.
async function scratchServe(t) {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-serve-")))
  removeLast(t, scratch)
  const pool = machinePool({ registry: path.join(scratch, "registry.json"), directory: path.join(scratch, "slots") })
  const command = (script) => `${quote(process.execPath)} -e ${quote(script)}`
  const run = (script, options = {}, entry = {}) => serveCheckout({ workspace: scratch, directory: scratch, serve: { command: command(script), source: ".nurel/testing.json", ...entry },
    deadline: Date.now() + 30000, advice: "or say so", ...options }, async (origin) => ({ origin, body: await (await fetch(origin)).text() }))
  const another = (host, { after = false, port } = {}) => {
    const other = http.createServer((request, response) => response.end("another program"))
    t.after(() => other.close())
    const listen = (options) => new Promise((resolve) => other.listen(port ?? Number(options.env.PORT), host, resolve))
    return { ...pool, run: async (options, observers) => {
      if (!after) await listen(options)
      return pool.run(options, { onSpawn: (group) => {
        observers.onSpawn(group)
        if (after) void setTimeout(300).then(() => listen(options))
      } })
    } }
  }
  return { command, run, another }
}

// Whether one port number can be listened on at 127.0.0.1 and at ::1 at once: not on a machine without IPv6.
async function bothLoopbacks() {
  const four = net.createServer()
  await new Promise((resolve) => four.listen(0, "127.0.0.1", resolve))
  const six = net.createServer()
  const shared = await new Promise((resolve) => six.once("error", () => resolve(false)).listen(four.address().port, "::1", () => resolve(true)))
  await Promise.all([four, six].filter((server) => server.listening).map((server) => new Promise((resolve) => server.close(resolve))))
  return shared
}

// A real Astro site's dev script pinned --port 4718 and moved to 4720 while that was busy: its
// reviewers waited 90 s for PORT on every view and never saw the site.
test("a serve command that listens on one port of its own instead of PORT is served there and stopped with its group; another program's port is never taken", { timeout: 60000 }, async (t) => {
  const pinned = await freePort()
  const run = (await scratchServe(t)).run
  const started = Date.now()
  const served = await run(`require("http").createServer((request, response) => response.end("pinned")).listen(${pinned}, "127.0.0.1")`)
  assert.equal(served.error, undefined)
  assert.deepEqual(served.value, { origin: `http://127.0.0.1:${pinned}`, body: "pinned" })
  assert.deepEqual([served.serve.port, served.warning], [pinned, undefined])
  assert.ok(Date.now() - started < 15000, `found at once, not at the end of the start wait (${Date.now() - started} ms)`)
  assert.equal(await waitForPort(pinned, { until: Date.now() }), undefined, "it stopped with its group")
  // A port another program listens on is not the command's, however long the wait.
  const other = net.createServer()
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  t.after(() => other.close())
  const quiet = await run("setInterval(() => {}, 1000)", { startMs: 2500 })
  assert.match(quiet.error?.message ?? "", /did not listen on port \d+, or on one port of its own, within 3 s/)
})

// Another program took the free port NurelCode gave a serve command before the command started,
// and a reviewer was shown that program's page as the candidate's.
test("a listener on PORT that is not the serve command's own is never looked at: the command is still looked for where it listens, and without it the error names that program and the setting for a daemon's", { timeout: 60000 }, async (t) => {
  const setup = await scratchServe(t)
  const quiet = "setInterval(() => {}, 1000)"
  const strict = `require("http").createServer().listen(process.env.PORT, "127.0.0.1")`
  const held = (port, script) => `port ${port} is held by another program, \\S+ \\(pid ${process.pid}\\), not by the serve command's own processes, so NurelCode did not look at it\\. Leave that program running and set serve in \\.nurel/testing\\.json to a command that listens on another port of its own, ${
    literal(`or, if the serve command starts the app through a daemon (docker compose), to ${JSON.stringify({ command: setup.command(script), listener: "any" })} (with "port" when the daemon publishes the app on a fixed one), or say so.`)}`
  const refused = await setup.run(quiet, { machine: setup.another("127.0.0.1"), startMs: 1500 })
  assert.equal(refused.value, undefined, "the other program's page is not the checkout's")
  assert.match(refused.error?.message ?? "", new RegExp(`did not listen on port ${refused.serve.port}, or on one port of its own, within 2 s: ${held(refused.serve.port, quiet)} It printed nothing\\.$`))
  assert.equal(refused.warning, undefined, "the port another program keeps is not one the serve command left behind")
  const exited = await setup.run(strict, { machine: setup.another("127.0.0.1") })
  assert.match(exited.error?.message ?? "", new RegExp(`exited before it listened on port ${exited.serve.port} \\(exit code 1\\): ${held(exited.serve.port, strict)} Its output: .*EADDRINUSE`, "s"))
  // A dev server that moves past the busy port is looked at where it moved.
  const moved = await freePort()
  const served = await setup.run(`require("http").createServer((request, response) => response.end("moved")).listen(${moved}, "127.0.0.1")`, { machine: setup.another("127.0.0.1") })
  assert.deepEqual([served.error, served.value, served.serve, served.warning], [undefined, { origin: `http://127.0.0.1:${moved}`, body: "moved" },
    { command: served.serve.command, source: ".nurel/testing.json", port: moved }, undefined])
})

// docker compose up starts no listener of its own: the daemon publishes the app, so the project says
// so in serve with listener any. That covers only the port it declares, once the serve command started.
test("with listener any the program listening on the declared port since the serve command started is looked at, and named when its port stays open; one that was there before is not", { timeout: 60000 }, async (t) => {
  const setup = await scratchServe(t)
  const quiet = "setInterval(() => {}, 1000)"
  const daemon = await setup.run(quiet, { machine: setup.another("127.0.0.1", { after: true }) }, { listener: "any" })
  assert.deepEqual([daemon.error, daemon.value, daemon.serve.listener], [undefined, { origin: `http://127.0.0.1:${daemon.serve.port}`, body: "another program" }, "any"])
  assert.equal(daemon.warning, `Port ${daemon.serve.port} still accepts connections after the serve command stopped: the program listening there for it (listener any in serve) is none of its processes and may still run; stop it where it runs.`)
  // The port serve names is given as PORT, and with listener any is the one a daemon publishes on.
  const pinned = await freePort()
  const own = await setup.run(`require("http").createServer((request, response) => response.end("own")).listen(process.env.PORT, "127.0.0.1")`, {}, { port: pinned })
  assert.deepEqual([own.error, own.value, own.serve.port, own.serve.listener, own.warning], [undefined, { origin: `http://127.0.0.1:${pinned}`, body: "own" }, pinned, undefined, undefined])
  const published = await freePort()
  const compose = await setup.run(quiet, { machine: setup.another("127.0.0.1", { after: true, port: published }) }, { port: published, listener: "any" })
  assert.deepEqual([compose.error, compose.value, compose.serve.port], [undefined, { origin: `http://127.0.0.1:${published}`, body: "another program" }, published])
  const before = await setup.run(quiet, { machine: setup.another("127.0.0.1"), startMs: 1500 }, { listener: "any" })
  assert.equal(before.value, undefined, "a program that listened before the serve command started is not what it started")
  assert.match(before.error?.message ?? "", new RegExp(`did not listen on port ${before.serve.port}, or on one port of its own, within 2 s: port ${before.serve.port} was held when the serve command started, by another program, \\S+ \\(pid ${process.pid}\\), so NurelCode did not look at it\\. Leave that program running and set serve in \\.nurel/testing\\.json to a command that listens on another port of its own, or say so\\. It printed nothing\\.$`))
  assert.equal(before.warning, undefined)
})

test("listener any covers only the declared port: a program listening on another port since the serve command started is never looked at", { timeout: 60000 }, async (t) => {
  const setup = await scratchServe(t)
  const elsewhere = await freePort()
  const result = await setup.run("setInterval(() => {}, 1000)", { machine: setup.another("127.0.0.1", { after: true, port: elsewhere }), startMs: 1500 }, { listener: "any" })
  assert.equal(result.value, undefined)
  assert.match(result.error?.message ?? "", new RegExp(`did not listen on port ${result.serve.port}, or on one port of its own, within 2 s\\. It is given that port as PORT and must listen in the foreground, on it or on one port of its own, or start what listens on it; set serve in \\.nurel/testing\\.json to such a command, or say so\\. It printed nothing\\.$`))
  assert.deepEqual([result.serve.listener, result.warning], [undefined, undefined])
})

// HOST=127.0.0.1 is only a hint: next dev listens on every address, and the candidate was reachable
// from the LAN during each review view.
test("a serve command that listens on every address is looked at and said to be reachable from the network; one on loopback is not", { timeout: 60000 }, async (t) => {
  const setup = await scratchServe(t)
  const wide = await setup.run(`require("http").createServer((request, response) => response.end("wide")).listen(process.env.PORT, "0.0.0.0")`)
  assert.deepEqual([wide.error, wide.value?.body, wide.serve.exposed], [undefined, "wide", true])
  assert.equal(wide.warning, `The server on port ${wide.serve.port} listened on every network address, not only on this machine's loopback, so other machines on the network could reach it while it ran: set serve in .nurel/testing.json to a command that binds 127.0.0.1 (such as next dev -H 127.0.0.1).`)
  const loopback = await setup.run(`require("http").createServer((request, response) => response.end("own")).listen(process.env.PORT, "127.0.0.1")`)
  assert.deepEqual([loopback.error, loopback.serve.exposed, loopback.warning], [undefined, undefined, undefined])
})

// A server on ::1 and another program's on 127.0.0.1 can share a port number, and 127.0.0.1 answered first.
test("a serve command is looked at on the address its own process listens on, ::1, while another program listens on 127.0.0.1 with the same port: PORT or a port of its own", { skip: !await bothLoopbacks() && "this machine cannot listen on 127.0.0.1 and ::1 with one port number", timeout: 60000 }, async (t) => {
  const setup = await scratchServe(t)
  const onPort = await setup.run(`require("http").createServer((request, response) => response.end("own")).listen(process.env.PORT, "::1")`, { machine: setup.another("127.0.0.1") })
  assert.deepEqual([onPort.error, onPort.value, onPort.warning], [undefined, { origin: `http://[::1]:${onPort.serve.port}`, body: "own" }, undefined])
  const other = http.createServer((request, response) => response.end("another program"))
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  t.after(() => other.close())
  const pinned = other.address().port
  const own = await setup.run(`require("http").createServer((request, response) => response.end("own")).listen(${pinned}, "::1")`)
  assert.deepEqual([own.error, own.value, own.serve.port, own.warning], [undefined, { origin: `http://[::1]:${pinned}`, body: "own" }, pinned, undefined])
})

test("a project without a serve command, a path that is not a page's, or a changed checkout is refused before anything starts", async (t) => {
  const setup = await reviewing(t)
  await assert.rejects(setup.view(), /This project has no serve command, so the candidate cannot be served for a screenshot: .*serve in \.nurel\/testing\.json or a dev, start or serve script in the candidate's package\.json\. Say in your findings that the UI was not checked in review/)
  await setup.serve(null)
  await assert.rejects(setup.view(), /no serve command \(it is turned off in \.nurel\/testing\.json\)/)
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  for (const bad of ["//evil.example/", "http://127.0.0.1:1/", "login", "/a b", "/\\evil"])
    await assert.rejects(setup.view({ path: bad }), /path is the page's path on the served app, starting with one \//, bad)
  // The user allowed one serve command; a pull brought another, which nobody allowed.
  const pids = path.join(setup.scratch, "pulled-pids.json")
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html --pids ${quote(pids)}`, { allow: false })
  await assert.rejects(setup.view(), /\.nurel\/testing\.json in \S+ has commands the user has not allowed in this version of the file \(serve: .*\), so NurelCode runs none of them\. The user allows them by running nurelcode testing trust .* Say in your findings that the UI was not checked in review, and review the code\.$/)
  await assert.rejects(readFile(pids), { code: "ENOENT" }, "the serve command never started")
  await writeFile(path.join(setup.review.directory, "src/api/app.js"), "tampered\n")
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  await assert.rejects(setup.view(), /Review checkout changed/, "a checkout that is no longer the candidate is not served")
  assert.deepEqual(await listShots(setup.workspace), [], "nothing was recorded")
})

test("a serve command that exits, or never listens on its port, is reported with its output, and no process of it remains", async (t) => {
  const setup = await reviewing(t)
  await setup.serve(`${quote(process.execPath)} -e "console.error('Cannot find module vite'); process.exit(3)"`)
  await assert.rejects(setup.view(), /The serve command `.*` \(\.nurel\/testing\.json\) exited before it listened on port \d+ \(exit code 3\)\. It is given that port as PORT .*Its output: Cannot find module vite/s)
  const pids = path.join(setup.scratch, "pids.json")
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html --pids ${quote(pids)} --no-listen`)
  const started = Date.now()
  await assert.rejects(setup.view({}, { startMs: 1500 }), /did not listen on port \d+, or on one port of its own, within 2 s\. It is given that port as PORT and must listen in the foreground, on it or on one port of its own; set serve in \.nurel\/testing\.json/)
  assert.ok(Date.now() - started < 15000, `the wait is bounded (${Date.now() - started} ms)`)
  for (const pid of JSON.parse(await readFile(pids, "utf8"))) assert.ok(await gone(pid), `process ${pid} of the serve command was stopped with its group`)
  await verifyReviewWorktree(setup.workspace, setup.review)
  assert.deepEqual(await listShots(setup.workspace), [])
})

test("a reviewer's screenshot serves the exact candidate, is recorded with its review and commit, stops the server and puts the checkout back", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const setup = await reviewing(t)
  const asked = []
  const vision = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    asked.push(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content)
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "A Sign in heading on a white page." } }] }))
  })
  vision.listen(0, "127.0.0.1")
  await once(vision, "listening")
  t.after(() => vision.close())
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${vision.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  await measuredOnGrid(registry.providers.ollama, registry.providers.ollama.models.eyes)
  await saveRegistry(setup.registry, registry)
  const pids = path.join(setup.scratch, "pids.json")
  const command = `${quote(process.execPath)} ${quote(server)} src/api/index.html --write --pids ${quote(pids)}`
  await setup.serve(command)
  const result = await setup.view({ question: "Is the sign-in form visible?", wait_ms: 200 })
  assert.equal(result.description, "A Sign in heading on a white page.")
  assert.deepEqual(result.visualReview, { status: "described", model: "ollama/eyes" })
  // The agent's question comes after the subject check; a page without a large canvas gets no physical lens.
  assert.match(asked[0][0].text, /^Start with one line, exactly "Subject: visible", [^\n]+\nQuestion: Is the sign-in form visible\?\nThen, beyond the question, list anything else that looks wrong: broken or overlapping layout[^\n]+\nGive any position as \(x, y\) on a 0-1000 grid of the picture[^\n]+$/)
  assert.match(asked[0][1].image_url.url, /^data:image\/png;base64,/)
  assert.equal(result.cite, `screens: ${result.shot}`)
  assert.equal(result.candidate, setup.review.candidate.commit)
  assert.deepEqual([result.title, result.consoleErrors], ["Login", ["login form failed to load its styles"]])
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.deepEqual(result.serve, { command, source: ".nurel/testing.json" })
  assert.deepEqual(result.restored.toSorted(), [".cache/", "server.log", "src/api/app.js"], "what the server wrote in the checkout is named")
  // The server and the process it started are gone, its port closed, and the checkout is the candidate again.
  for (const pid of JSON.parse(await readFile(pids, "utf8"))) assert.ok(await gone(pid), `process ${pid} was stopped with its group`)
  const shots = await listShots(setup.workspace)
  assert.equal(shots.length, 1)
  const shot = shots[0]
  assert.equal(await waitForPort(shot.serve.port, { until: Date.now() }), undefined, "nothing listens on its port any more")
  await verifyReviewWorktree(setup.workspace, setup.review)
  assert.equal(await readFile(path.join(setup.review.directory, "src/api/app.js"), "utf8"), "candidate\n")
  await assert.rejects(stat(path.join(setup.review.directory, ".cache")), /ENOENT/, "no folder the server made stays behind")
  // Recorded with its task, review round, reviewer and candidate; listed under that review.
  assert.equal(shot.id, result.shot)
  assert.deepEqual([shot.source, shot.agent, shot.session, shot.call, shot.question, shot.description],
    ["review", "code-review", "ses_reviewer", "call_view", "Is the sign-in form visible?", "A Sign in heading on a white page."])
  assert.deepEqual([shot.task.id, shot.review], [setup.task.id, { id: setup.review.id, round: setup.review.round, reviewer: "code-review", active: true }])
  assert.deepEqual(shot.candidate, { commit: setup.review.candidate.commit, tree: setup.review.candidate.tree })
  assert.deepEqual([shot.serve.command, shot.serve.source, shot.restored], [command, ".nurel/testing.json", result.restored])
  assert.equal(groupShots(shots)[0].rounds[0].label, `review ${setup.review.round} · code-review`)
  const log = await readTeamLog(setup.store.directory, { task: setup.task.id })
  assert.ok(log.some((entry) => entry.from === "code-review" && entry.detail.includes(`screens: ${result.shot}`) && entry.detail.includes(setup.review.candidate.commit.slice(0, 10))),
    "the team log names the shot and the candidate")
  // Two views of one review at once run one after the other: neither puts back the other's files.
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html --write`)
  const both = await Promise.all([setup.view({ wait_ms: 0 }), setup.view({ wait_ms: 0 })])
  assert.deepEqual(both.map((item) => item.restored.toSorted()), [[".cache/", "server.log", "src/api/app.js"], [".cache/", "server.log", "src/api/app.js"]])
  await verifyReviewWorktree(setup.workspace, setup.review)
  // Without a vision model the reviewer is told nobody saw it, and to say so.
  await saveRegistry(setup.registry, example)
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const unseen = await setup.view({ wait_ms: 0 })
  assert.equal(unseen.visualReview.status, "unavailable")
  assert.equal(unseen.description, "No vision model is configured, so nobody described this screenshot.")
  assert.match(unseen.note, /say in your findings that the rendering itself was not seen/)
  assert.equal(unseen.restored, undefined, "a server that writes nothing restores nothing")
  // A canvas under overlays is also shot as the scene alone; the reviewer is told which picture is which.
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/hangar.html`)
  const hangar = await setup.view({ wait_ms: 100, width: 320, height: 240 })
  assert.equal(hangar.overlays, `screenshot: ${AS_SEEN}; scene: ${SCENE_ONLY} (hid 1 element over the 320×240 canvas).`)
  assert.deepEqual(hangar.images.map((line) => line.replace(/^\[IMG-[^\]]*\] /, "")), [AS_SEEN, SCENE_ONLY])
  const latest = (await listShots(setup.workspace)).find((item) => item.id === hangar.shot)
  assert.deepEqual([latest.scene, latest.frames.length, latest.overlays.taken], [[latest.frames[1].name], 2, "both"])
  await verifyReviewWorktree(setup.workspace, setup.review)
})

test("a reviewer can reach a late candidate checkpoint without guessing inputs or certifying the full journey", { skip: !browser }, async (t) => {
  const actions = Array.from({ length: 2 }, () => ({ type: "press", key: "Space" }))
  const steps = [{ name: "launch", stableMs: 0, expect: { state: { count: 0 } } },
    ...Array.from({ length: 11 }, (_, i) => ({ name: "relay " + (i + 1), actions, stableMs: 0, expect: { state: { count: 2 * (i + 1) } } })),
    { name: "exit", actions, withinMs: 250, expect: { state: { count: 25 } } }]
  const setup = await reviewing(t, { baseFiles: {
    "test/journey.json": JSON.stringify({ version: 1, width: 800, height: 480, steps }),
    "index.html": `<!doctype html><title>Launch</title><h1 id="count">0</h1>
      <script>window.__nurelPlay = {count:0}
      onkeydown = event => { if (event.code === "Space") document.title = document.querySelector("h1").textContent = "Score " + ++window.__nurelPlay.count }</script>`,
  } })
  const args = { journey_to: "relay 11", question: "Check the score display" }
  await writeFile(path.join(setup.workspace, "test/journey.json"), "{}")
  await assert.rejects(setup.view({ ...args, path: "/?debug=1" }), /only journey_to and question/)
  await assert.rejects(setup.view({ ...args, actions }), /only journey_to and question/)
  await assert.rejects(setup.view({ ...args, journey_to: "skip" }), /Choose a checkpoint.*relay 11/)
  await assert.rejects(setup.view(args, { runWindow: { explicit: true, minutes: 10, until: Date.now() + 28000 } }), /Report the unverified route/)
  assert.deepEqual(await listShots(setup.workspace), [])
  const result = await setup.view(args)
  assert.equal(result.title, "Score 22")
  assert.equal(result.checkpoint.step, 12)
  assert.equal(result.checkpoint.total, 13)
  assert.match(result.scope, /Single candidate frame/)
  await assert.rejects(setup.view({ ...args, journey_to: "exit" }), /Checkpoint exit failed/)
  const shots = await listShots(setup.workspace)
  assert.equal(shots.length, 1)
  const [shot] = shots
  assert.equal(shot.source, "review")
  assert.equal(shot.candidate.commit, setup.review.candidate.commit)
  assert.deepEqual(shot.checkpoint, result.checkpoint)
  assert.equal(shot.journey, undefined)
  assert.equal(shot.frames.length, 1)
  assert.equal(shot.actions.length, 22)
  assert.equal(shot.viewport.width, 800)
  await verifyReviewWorktree(setup.workspace, setup.review)
})

test("a phone checkpoint before the first tap replays in the full route's device mode within its deadline", { skip: !browser }, async (t) => {
  const waits = Array.from({ length: 6 }, () => ({ type: "wait", ms: 5000, until: { screen: "map" } }))
  const steps = [
    { name: "launch", expect: { state: { touch: true } } },
    { name: "map", actions: [{ type: "click", selector: "button" }, ...waits], expect: { state: { screen: "map" } } },
    { name: "finish", actions: [{ type: "tap", selector: "button" }], expect: { state: { screen: "exit" } } },
  ]
  const setup = await reviewing(t, { baseFiles: {
    "test/journey.json": JSON.stringify({ version: 1, width: 390, height: 844, steps }),
    "index.html": `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><button>Show map</button>
      <script>const state = window.__nurelPlay = {touch:navigator.maxTouchPoints > 0, screen:"menu"}
      document.querySelector("button").onclick = function () {
        this.textContent = document.title = state.screen = state.screen === "menu" ? "map" : "exit"
      }</script>`,
  } })
  const result = await setup.view({ journey_to: "map", question: "Verify the map on a phone" },
    { runWindow: { explicit: true, minutes: 10, until: Date.now() + 55000 } })
  assert.equal(result.title, "map")
  const [shot] = await listShots(setup.workspace)
  assert.equal(shot.phoneLayout, 390)
  assert.equal(shot.checkpoint.step, 2)
  assert.equal(shot.actions.some((action) => action.type === "tap"), false)
})

test("the reviewer's tool serves only for its current pending call, and returns the shot to cite", { timeout: 120000 }, async (t) => {
  const setup = await reviewing(t, { native: true, files: { "index.html": "<!doctype html><title>Login</title><h1>Sign in</h1>" } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const pending = (tool, callID) => ({ info: { id: "msg_assistant", role: "assistant", sessionID: "ses_reviewer", parentID: "msg_review", agent: "code-review",
    providerID: setup.input.payload.model.providerID, modelID: setup.input.payload.model.modelID, time: {} }, parts: [{ type: "tool", tool, callID, state: { status: "running" } }] })
  const current = { message: pending("workflow_review_diff", "call_diff") }
  const tool = await pluginTool({ directory: setup.workspace })
  const view = reviewViewTool({ tool, directory: setup.review.directory, store: setup.store, reviewRunner: setup.execution, registry: setup.registry,
    client: { session: { messages: async () => ({ data: [current.message] }) } }, machine: setup.machine })
  const context = { sessionID: "ses_reviewer", messageID: "msg_assistant", callID: "call_view", agent: "code-review", abort: new AbortController().signal }
  await assert.rejects(view.execute({}, context), /Native review tool is not its current pending reviewer call/, "another tool's pending call does not count")
  assert.deepEqual(await listShots(setup.workspace), [], "nothing was served or recorded")
  if (!browser) return t.diagnostic("no Chrome or Chromium on this machine: the served view is not taken")
  current.message = pending("workflow_review_view", "call_view")
  const result = JSON.parse(await view.execute({ wait_ms: 0 }, context))
  assert.equal(result.cite, `screens: ${result.shot}`)
  const repeated = JSON.parse(await view.execute({ wait_ms: 0 }, context))
  assert.equal(repeated.reused, true)
  assert.equal(repeated.shot, result.shot)
  assert.equal((await listShots(setup.workspace)).length, 1)
  await assert.rejects(view.execute({ width: 380 }, context), /Name the new state/)
  const [shot] = await listShots(setup.workspace)
  assert.deepEqual([shot.id, shot.source, shot.call, shot.review.id, shot.candidate.commit], [result.shot, "review", "call_view", setup.review.id, setup.review.candidate.commit])
  await rm(shot.frames[0].file)
  const replacement = JSON.parse(await view.execute({ wait_ms: 0 }, context))
  assert.notEqual(replacement.shot, result.shot)
  const next = { wait_ms: 0, question: "Check header" }
  const first = JSON.parse(await view.execute(next, context))
  const fresh = JSON.parse(await view.execute({ ...next, fresh: true }, context))
  assert.notEqual(first.shot, fresh.shot)
})

// A Godot game as a candidate: its project in src/api, without a serve command.
const GAME = { "project.godot": "config_version=5\n\n[application]\nconfig/name=\"Review Game\"\nrun/main_scene=\"res://main.tscn\"\n\n[rendering]\nrenderer/rendering_method=\"gl_compatibility\"\n",
  "main.tscn": "[gd_scene format=3]\n\n[node name=\"Main\" type=\"Node2D\"]\n\n[node name=\"Floor\" type=\"ColorRect\" parent=\".\"]\noffset_top = 300.0\noffset_right = 1200.0\noffset_bottom = 360.0\ncolor = Color(0.2, 0.7, 0.3, 1)\n" }
// The page a started Godot web build shows: its engine loaded, its status overlay gone, its canvas sized.
const STARTED = `<!doctype html><title>Review Game</title><body style="margin:0"><canvas width="640" height="360" style="width:640px;height:360px;background:#264"></canvas><script>var Engine = function () {}</script>`

test("a Godot candidate without a serve command is exported to the web in its review checkout and that build is shot, while the Godot plugin is ready; the checkout is put back", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const setup = await reviewing(t, { files: GAME })
  await assert.rejects(setup.view(), /This project has no serve command, so the candidate cannot be served/, "without the Godot plugin nothing changes")
  const fake = await fakeGodot(t, { page: STARTED })
  const find = async () => fake
  // Serve turned off (null, shown as none) in .nurel/testing.json stays off: no Godot build either.
  const looked = { count: 0 }
  await setup.serve(null)
  await assert.rejects(setup.view({}, { godot: true, find: async () => { looked.count += 1; return fake } }), /no serve command \(it is turned off in \.nurel\/testing\.json\)/)
  assert.equal(looked.count, 0, "Godot was never looked for")
  await rm(path.join(setup.workspace, ".nurel/testing.json"))
  const result = await setup.view({ question: "Is a green floor visible?", path: "/?review=1", wait_ms: 0 }, { godot: true, find })
  assert.equal(result.cite, `screens: ${result.shot}`)
  assert.deepEqual(result.godot, { project: "src/api", build: "its debug web export, built in the review checkout and removed again" })
  assert.equal(result.serve, undefined)
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html\?review=1$/, "the page's query reaches the build")
  assert.equal(result.title, "Review Game")
  // Built in the review checkout, into its own .nurel, never into the project; all of it put back.
  // Imported first, as export imports what is new, then built.
  const [imported, call] = (await readFile(path.join(fake.bin, "calls.log"), "utf8")).split("\n").filter(Boolean)
  assert.match(imported, / --import$/)
  assert.match(call, new RegExp(`^--headless --log-file \\S+ --path ${setup.review.directory}/src/api --export-debug Web ${setup.review.directory}/\\.nurel/godot/web/\\.building-\\d+-[0-9a-f]{8}/index\\.html$`))
  assert.ok(result.restored.includes("src/api/export_presets.cfg") && result.restored.some((item) => item.startsWith(".nurel")), JSON.stringify(result.restored))
  assert.match(result.restoredNote, /^Godot's export wrote these in the review checkout; NurelCode put the checkout back\.$/)
  await verifyReviewWorktree(setup.workspace, setup.review)
  await assert.rejects(stat(path.join(setup.review.directory, "src/api/export_presets.cfg")), /ENOENT/)
  // Recorded with its review and candidate, and that the engine started before the shot.
  const [shot] = await listShots(setup.workspace)
  assert.deepEqual([shot.id, shot.source, shot.godot, shot.serve, shot.question], [result.shot, "review", { project: "src/api" }, undefined, "Is a green floor visible?"])
  assert.ok(Number.isFinite(shot.ready.ms) && !shot.ready.failed && !shot.ready.timedOut, JSON.stringify(shot.ready))
  assert.equal(shot.candidate.commit, setup.review.candidate.commit)
  const log = await readTeamLog(setup.store.directory, { task: setup.task.id })
  assert.ok(log.some((entry) => entry.detail?.includes(`built for the web from its Godot project src/api (screens: ${result.shot})`)))
  // A candidate whose web build fails is told so, as a finding, and its checkout is put back too.
  await writeFile(path.join(fake.bin, "export-fails"), "")
  await assert.rejects(setup.view({}, { godot: true, find }), /^Error: The candidate's Godot project src\/api did not build for the web with fake Godot: No export template found at the expected path: \/x\/web_nothreads_debug\.zip\. .*A candidate whose web build fails is a finding\.$/)
  await verifyReviewWorktree(setup.workspace, setup.review)
  assert.equal((await listShots(setup.workspace)).length, 1)
})

test("real Godot: a reviewer's look at a Godot candidate exports it with NurelCode's Godot and shoots the running game", { skip: (!realGodot && "No Godot here") || (!browser && "no Chrome or Chromium on this machine"), timeout: 300000 }, async (t) => {
  const setup = await reviewing(t, { files: GAME })
  const result = await setup.view({ question: "Is a green floor visible?" }, { godot: true })
  const [shot] = await listShots(setup.workspace)
  t.diagnostic(`engine started in ${shot.ready?.ms} ms`)
  assert.equal(result.godot?.project, "src/api", JSON.stringify(result))
  assert.ok(Number.isFinite(shot.ready.ms) && !shot.ready.failed && !shot.ready.timedOut, JSON.stringify(shot.ready))
  assert.ok((await stat(shot.frames[0].file)).size > 1000)
  await verifyReviewWorktree(setup.workspace, setup.review)
})

test("a reviewer can focus a search field by selector in the served candidate", { skip: !browser }, async (t) => {
  const setup = await reviewing(t, { files: { "index.html": '<!doctype html><input type="search" oninput="document.title=this.value">' } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const result = await setup.view({ wait_ms: 50, question: "Does the search input accept text?",
    actions: [{ type: "click", selector: 'input[type="search"]' }, { type: "type", text: "Harbor" }] })
  assert.equal(result.title, "Harbor")
  assert.equal(result.candidate, setup.review.candidate.commit)
})

test("visual acceptance checks compare live candidate views, reject inert controls and reuse a passing check", { skip: !browser, timeout: 120000 }, async (t) => {
  const { runImageCheck } = await import("../src/image-tools.js")
  const { reviewerAssignment } = await import("../src/team-review-config.js")
  const prompt = "Acceptance:\n- View(phone): The panel title reads Instruments.\n- View(desktop): The Arm control is visible.\n- View(change): The button changes from Arm to Armed.\n- View(play): An orange circle moves across the sky."
  const setup = await reviewing(t, { native: true, prompt, files: { "index.html": `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{background:#142f51;color:white}button{font-size:30px}</style>
    <h1>Instruments</h1><button id="arm" onclick="this.textContent='Armed'">Arm</button>
    <div id="orb" style="width:60px;height:60px;background:orange;border-radius:50%"></div>
    <script>onkeydown=e=>{ if(e.key==='ArrowRight') document.querySelector('#orb').animate([{transform:'translateX(0)'},{transform:'translateX(240px)'}],{duration:1200,iterations:Infinity}) }</script>` } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  assert.match(reviewerAssignment(setup.task, setup.review), /V4 needs one gameplay capture/)
  const actor = await setup.store.actor({ sessionID: "ses_reviewer", directory: setup.review.directory })
  const approve = (findings) => setup.execution.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings })
  const view = (width, actions = [], frames = 1) => setup.view({ width, height: 720, wait_ms: 40, actions, frames, interval_ms: 170, overlays: "as-is" })
  const phone = await view(390)
  const desktop = await view(1200)
  const inert = await view(390, [{ type: "press", key: "x" }], 2)
  const still = await view(390, [{ type: "press", key: "x" }])
  const armed = await view(390, [{ type: "click", selector: "#arm" }])
  const gameplay = (path) => setup.view({ path, width: 390, height: 720, wait_ms: 40, actions: [{ type: "press", key: "ArrowRight" }], frames: 3, interval_ms: 170, overlays: "as-is" })
  const diagnostic = await gameplay("/?journey=1")
  const play = await gameplay("/?seed=42")
  const findings = [phone, desktop, armed, play].map((result) => result.cite).join("\n")
  await assert.rejects(approve(findings), /V1 requires/)
  await saveRegistry(setup.registry, { version: 1, main: "fixture/eyes", specialists: {}, providers: { fixture: {
    kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { eyes: { id: "eyes", tools: true, vision: true } },
  } } })
  const calls = []
  const check = (expect, ...views) => runImageCheck({ workspace: setup.workspace, registry: setup.registry, candidate: setup,
    args: { ids: views.map((result) => result.shot), expect }, transport: async (_, request) => {
      calls.push(JSON.parse(request.body))
      const evidence = expect === "V4" ? calls.at(-1).messages.at(-1).content.slice(1).map((_, index) =>
        ({ image: index + 1, point: [100 + index * 120, 220], detail: "The circle advances across the field." })) : "Visible in the supplied frames"
      const content = JSON.stringify({ verdict: "matches", evidence, findings: [] })
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] })
    } })
  await assert.rejects(check("V5", desktop), /Choose a required visual check/)
  await assert.rejects(check("V1", desktop), /phone viewport/)
  await assert.rejects(check("V2", phone), /desktop viewport/)
  for (const pair of [[phone, still], [desktop, armed], [armed, phone]]) await assert.rejects(check("V3", ...pair), /before and after/)
  await assert.rejects(check("V4", inert), /changing frames/)
  await assert.rejects(check("V4", diagnostic), /ordinary gameplay/)
  assert.equal(calls.length, 0)
  await check("V1", phone)
  assert.match(JSON.stringify(calls[0]), /The panel title reads Instruments/)
  assert.equal((await check("V1", phone)).metadata.cached, true)
  await check("V2", desktop)
  await check("V3", phone, armed)
  await assert.rejects(approve(findings), /V4 requires/)
  assert.equal((await check("V4", play)).metadata.blocking, false)
  assert.match(JSON.stringify(calls.at(-1)), /one object per distinct work image/)
  assert.equal((await check("V4", play)).metadata.cached, true)
  await assert.rejects(approve(phone.cite), /Cite the passing V2/)
  assert.equal((await approve(findings)).approved, true)
  assert.equal(calls.length, 4)
})

test("phone evidence verifies the mobile layout and rejects missing assets before vision", { skip: !browser, timeout: 60000 }, async (t) => {
  const { runImageCheck } = await import("../src/image-tools.js")
  const setup = await reviewing(t, { native: true, prompt: "Acceptance:\n- View(phone): A full-width illustrated hero is visible.",
    files: { "index.html": `<!doctype html><head><script>
      if (location.search !== "?wide") document.write('<meta name="viewport" content="width=device-width, initial-scale=1">')
      document.title = navigator.maxTouchPoints > 0 && matchMedia("(pointer:coarse)").matches ? "phone" : "desktop"
      if (location.search === "?asset") new Image().src = "/hero.webp?v=1"
      if (location.search === "?tracking") fetch("/metrics")
      if (location.search === "?script") {
        const script = document.createElement("script")
        script.src = "./rank.js"
        document.head.append(script)
      }
    </script></head><h1>Illustrated hero</h1>` } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const view = (path, width = 390) => setup.view({ path, width, height: 844, wait_ms: 75 })
  const wide = await view("/?wide")
  const missing = await view("/?asset")
  const script = await view("/?script")
  const absent = await view("/absent")
  const phone = await view("/?tracking")
  const desktop = await view("/", 1200)
  assert.equal(phone.title, "phone")
  assert.equal(desktop.title, "desktop")
  assert.match(wide.description, /viewport meta tag/)
  assert.match(missing.description, /hero\.webp: HTTP 404/)
  assert.match(absent.description, /absent: HTTP 404/)
  const shots = await listShots(setup.workspace)
  const recorded = (capture) => shots.find((shot) => shot.id === capture.shot)
  assert.equal(recorded(phone).phoneLayout, 390)
  assert.equal(recorded(desktop).phoneLayout, undefined)
  assert.equal(recorded(phone).visualFailure, undefined)
  assert.match(phone.failedRequests[0], /metrics: HTTP 404/)
  const check = (capture) => runImageCheck({ workspace: setup.workspace, registry: setup.registry, candidate: setup,
    args: { ids: [capture.shot], expect: "V1" }, transport: assert.fail })
  await assert.rejects(check(wide), /viewport meta tag/)
  await assert.rejects(check(missing), /hero\.webp: HTTP 404/)
  await assert.rejects(check(absent), /absent: HTTP 404/)
  await assert.rejects(check(script), /rank\.js: HTTP 404/)
})

test("View(touch) requires a visible response to a browser touch on one mobile candidate", { skip: !browser, timeout: 120000 }, async (t) => {
  const { runImageCheck } = await import("../src/image-tools.js")
  const setup = await reviewing(t, { native: true, prompt: "Acceptance:\n- View(touch): The cart button opens an order summary showing a Compass and a total of $42.",
    files: { "index.html": `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>body{margin:0;font:22px system-ui}button{height:60px;width:100%;font-size:26px}section{padding:16px}</style>
      <button id="cart">Cart</button><section id="summary" hidden><h2>Order summary</h2><p>1 × Compass</p><b>Total $42</b></section>
      <div style="height:1200px"></div><div id="noop">Inert target</div>
      <script>
        const touchAtBoot = navigator.maxTouchPoints > 0 && matchMedia("(pointer:coarse)").matches
        cart.onpointerdown = e => {
          if (!touchAtBoot || !e.isTrusted || e.pointerType !== "touch") return
          document.title = "Order summary"
          summary.hidden = false
        }
      </script>` } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const capture = (type, selector, width = 390) => setup.view({ width, height: 844, wait_ms: 20, actions: [{ type, selector }, { type: "wait", ms: 50 }] })
  const click = await capture("click", "#cart")
  const wide = await capture("tap", "#cart", 1152)
  const inert = await capture("tap", "#noop")
  const tap = await capture("tap", "#cart")
  assert.notEqual(click.title, "Order summary")
  assert.equal(wide.title, "Order summary")
  assert.equal(tap.title, "Order summary")
  const shot = (await listShots(setup.workspace)).find((item) => item.id === tap.shot)
  assert.equal(shot.tap.layout, 390)
  assert.equal(shot.frames.length, 2)
  assert.deepEqual(shot.changes, [true])
  await saveRegistry(setup.registry, { version: 1, main: "fixture/eyes", specialists: {}, providers: { fixture: {
    kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { eyes: { id: "eyes", tools: true, vision: true } },
  } } })
  let calls = 0
  const check = (result) => runImageCheck({ workspace: setup.workspace, registry: setup.registry, candidate: setup,
    args: { ids: [result.shot], expect: "V1" }, transport: async () => {
      calls++
      const content = JSON.stringify({ verdict: "matches", evidence: "The order summary shows one Compass and a total of $42.", findings: [] })
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] })
    } })
  for (const invalid of [click, wide, inert]) await assert.rejects(check(invalid), /tap action/)
  assert.equal(calls, 0)
  assert.equal((await check(tap)).metadata.blocking, false)
  assert.equal(calls, 1)
  const actor = await setup.store.actor({ sessionID: "ses_reviewer", directory: setup.review.directory })
  const verdict = await setup.execution.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings: tap.cite })
  assert.equal(verdict.approved, true)
})

test("View(change) reuses phone tap pairs and preserves the intermediate state on a return", { skip: !browser, timeout: 120000 }, async (t) => {
  const { runImageCheck } = await import("../src/image-tools.js")
  const setup = await reviewing(t, { native: true, prompt: "Acceptance:\n- View(change): Move to the left lane.\n- View(change): Move left and return to the center.",
    files: { "index.html": `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>*{-webkit-tap-highlight-color:transparent}span{display:inline-block;width:110px;height:75px}section{font:32px system-ui}</style>
      <span id="left">Left</span><span id="center">Center</span><span id="right">Right</span>
      <section id="lane">center</section><script>onpointerdown=e=>{if(e.pointerType==="touch")lane.textContent=e.target.id}</script>` } })
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const tap = (selector) => ({ type: "tap", selector })
  const view = (...actions) => setup.view({ width: 390, height: 844, wait_ms: 30, actions })
  const single = await view()
  const still = await view(tap("#center"))
  const left = await view(tap("#left"))
  const back = await view(tap("#left"), { type: "wait", ms: 80 }, tap("#center"))
  const wrong = await view(tap("#right"), tap("#center"))
  await saveRegistry(setup.registry, { version: 1, main: "fixture/eyes", specialists: {}, providers: { fixture: {
    kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { eyes: { id: "eyes", tools: true, vision: true } },
  } } })
  const calls = []
  const check = (expect, ...views) => runImageCheck({ workspace: setup.workspace, registry: setup.registry, candidate: setup,
    args: { ids: views.map((result) => result.shot), expect }, transport: async (_, request) => {
      calls.push(JSON.parse(request.body))
      const content = JSON.stringify({ verdict: "matches", evidence: "The lane reads left after the first tap and center after the return.", findings: [] })
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] })
    } })
  await assert.rejects(check("V1", single), /two different single-frame/)
  await assert.rejects(check("V1", still), /visible change/)
  await assert.rejects(check("V1", single, left), /one paired ID/)
  for (const pair of [[left, wrong], [back, left], [left, left]]) await assert.rejects(check("V2", ...pair), /Replay the first shot/)
  assert.equal(calls.length, 0)
  await check("V1", left)
  await check("V2", left, back)
  assert.match(JSON.stringify(calls[1]), /\[\[1,2\],\[2,1\]\]/)
  assert.equal((await check("V2", left, back)).metadata.cached, true)
  assert.equal(calls.length, 2)
  const actor = await setup.store.actor({ sessionID: "ses_reviewer", directory: setup.review.directory })
  const approve = (findings) => setup.execution.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings })
  await assert.rejects(approve(left.cite), /Cite the passing V2/)
  assert.equal((await approve([left.cite, back.cite].join("\n"))).approved, true)
})

test("malformed review actions are refused before preparing a checkout or starting a server", async () => {
  await assert.rejects(viewCandidate({ args: { actions: [{ type: "wait", ms: 6000 }] } }), /wait needs ms/)
  await assert.rejects(viewCandidate({ args: { actions: [{ type: "click", x: 64 }] } }), /click needs integer x and y/)
})

test("Godot model integration requires a cited view of the running candidate before approval", { skip: !realGodot || !browser, timeout: 300000 }, async (t) => {
  const positions = Buffer.from(new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]).buffer)
  const triangle = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: "data:application/octet-stream;base64," + positions.toString("base64"), byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, type: "VEC3", count: 3, componentType: 5126, min: [-1, -1, 0], max: [1, 1, 0] }] })
  const setup = await reviewing(t, { native: true, godot: true, files: { ...GAME, "index.html": "<h1>Unrelated page</h1>", "shape.gltf": triangle, "main.tscn": `[gd_scene load_steps=2 format=3]
[ext_resource type="PackedScene" path="res://shape.gltf" id="1_shape"]
[node name="Main" type="Node3D"]
[node name="Shape" parent="." instance=ExtResource("1_shape")]
[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 4)
[node name="Light" type="DirectionalLight3D" parent="."]
` } })
  const actor = await setup.store.actor({ sessionID: "ses_reviewer", directory: setup.review.directory })
  const approve = (findings) => setup.execution.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings })
  await assert.rejects(approve("Draft looks good"), /workflow_review_view/)
  await setup.serve(`${quote(process.execPath)} ${quote(server)} src/api/index.html`)
  const page = await setup.view({ wait_ms: 0 }, { godot: true })
  await assert.rejects(approve(page.cite), /godot_project/)
  const result = await setup.view({ godot_project: "src/api", question: "Is the triangle centered?" }, { godot: true })
  await assert.rejects(approve("screens: view-1111111111111-aaaaaaaa"), /workflow_review_view/)
  assert.equal((await approve(result.cite)).approved, true)
})

test("a cited game capture cannot stand in for another changed project", async (t) => {
  const { requireGameView } = await import("../src/team-visual-review.js")
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-two-games-")))
  removeLast(t, root)
  const candidate = { commit: "a".repeat(40), tree: "b".repeat(40), files: [] }
  const review = { id: "two-games", directory: root, candidate }
  const citations = []
  for (const project of ["first", "second"]) {
    await mkdir(path.join(root, project))
    await writeFile(path.join(root, project, "project.godot"), GAME["project.godot"])
    candidate.files.push(project + "/main.tscn", project + "/tower.glb")
    const { id } = await saveFrames(root, [solidPNG(16, 16, [project.length, 10, 90])])
    await recordShot(root, id, { source: "review", review: { id: review.id }, candidate: { commit: candidate.commit, tree: candidate.tree },
      godot: { project }, ready: { ms: 50 } })
    citations.push("screens: " + id)
  }
  await assert.rejects(requireGameView(root, review, citations[0]), /missing game \(second\)/)
  const failed = await saveFrames(root, [solidPNG(16, 16, [4, 2, 1])])
  await recordShot(root, failed.id, { source: "review", review: { id: review.id }, candidate: { commit: candidate.commit, tree: candidate.tree },
    godot: { project: "second" }, ready: { ms: 50 }, visualFailure: "tower.glb: HTTP 404" })
  await assert.rejects(requireGameView(root, review, citations[0] + "\nscreens: " + failed.id), /missing game \(second\)/)
  await requireGameView(root, review, citations.join("\n"))
})
