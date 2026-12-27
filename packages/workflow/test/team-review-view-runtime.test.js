import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { testBrowser } from "./fixtures/browser.js"
import { buildConfig } from "../src/config.js"
import { galleryData } from "../src/gallery-server.js"
import { privateEnvironment } from "../src/privacy.js"
import { listShots } from "../src/screenshots.js"
import { teamStore } from "../src/team-store.js"
import { testingTrust, trustTesting } from "../src/test-tiers.js"
import { FRAME_QUESTION } from "../src/vision-frame.js"
import { citedShots } from "../src/ui/image-model.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const browser = await testBrowser()
const server = fileURLToPath(new URL("./fixtures/review-app-server.cjs", import.meta.url))
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const OLD_PAGE = "<!doctype html><title>Welcome</title><h1>Welcome</h1>\n"
const NEW_PAGE = "<!doctype html><title>Login</title><h1>Sign in</h1><script>console.error('RV-CONSOLE-ERROR styles missing')</script>\n"

// One llama.cpp-style server with three slots (coordinator 0, reviewer 1, coder 2), each role on a
// script, and the vision helper's model on the same server. The reviewer looks at the served
// candidate with workflow_review_view, then cites the shot it returned in its verdict.
async function teamServer(t) {
  const requests = []
  const vision = []
  const turns = { coordinator: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const results = (body) => body.messages.filter((message) => message.role === "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
  // Each role's next step follows from the tool results it has, so a request without tools (a
  // session title, say) takes no step. The runtime overwrites only a file the coder has read.
  const coder = (body) => [call("read", { filePath: "index.html" }), call("write", { filePath: "index.html", content: NEW_PAGE }), call("workflow_task_commit", { message: "feat: show the sign in page" }),
    call("workflow_review_request", { reviewer: "code-review" })][results(body).length] ?? { content: "coder finished." }
  const reviewer = (body) => {
    const done = results(body)
    if (!done.length) return call("workflow_review_view", { question: "Is the sign in page shown?", wait_ms: 0 })
    if (done.length > 1) return { content: "reviewer finished." }
    const shot = done[0].includes('"cite"') ? JSON.parse(done[0]) : undefined
    return call("workflow_review_verdict", shot ? { approved: true, findings: `The candidate shows the Sign in page the task asks for (${shot.cite}); its console reports ${shot.consoleErrors.join("; ")}.` }
      : { approved: false, findings: `The candidate could not be viewed: ${done[0]}` })
  }
  const coordinator = (body) => {
    const turn = turns.coordinator++
    if (!results(body).length) return call("workflow_task_start", { agent: "glm-coder", title: "Sign in page", prompt: "Make index.html show a Sign in heading, commit it and request a code-review.", paths: ["index.html"] })
    const done = results(body)
    const started = JSON.parse(done[0])
    const last = done.at(-1)
    if (/"state":"(merged|failed|rejected|timed-out|cancelled)"/.test(last) || turn > 400) return { content: `Task ${started.id} finished.` }
    if (/"state":"ready"/.test(last) && !done.some((result) => /"queued":/.test(result))) return call("workflow_task_integrate", { task_id: started.id })
    return call("workflow_task_status", { task_id: started.id })
  }
  const listener = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body.model === "eyes:latest") {
      vision.push(body.messages.at(-1).content)
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "RV-SEEN A Sign in heading on a white page." } }] }))
    }
    requests.push(body)
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    if (role === "coordinator" && turns.coordinator > 1) await setTimeout(200)
    const delta = { coordinator, reviewer, coder }[role](body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => listener.close(resolve)))
  return { requests, vision, results, url: `http://127.0.0.1:${listener.address().port}/v1` }
}

// A process that is gone: killed and reaped, which may take its parent a moment.
async function gone(pid) {
  for (const until = Date.now() + 5000; Date.now() < until; await setTimeout(50)) {
    try { process.kill(pid, 0) } catch (error) { if (error.code === "ESRCH") return true }
  }
  return false
}

test("installed runtime: a reviewer screenshots the candidate its review serves, cites it, and the shot is recorded with that review and commit", { skip: !executable ? "needs NURELCODE_TEST_OPENCODE" : !browser && "no Chrome or Chromium on this machine", timeout: 240000 }, async (t) => {
  await withRuntimeFixture({ name: "team-review-view", timeout: 220000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.nurel"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Review view fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "index.html"), OLD_PAGE)
    await git(["add", "index.html"])
    await git(["commit", "-qm", "fixture base"])
    // The project's serve command: the tiny app server, which records its pids outside the project.
    const pids = path.join(directory, "serve-pids.json")
    const command = `${quote(process.execPath)} ${quote(server)} index.html --pids ${quote(pids)}`
    await writeFile(path.join(project, ".nurel/testing.json"), JSON.stringify({ serve: command }))
    // The user saw its command (nurelcode testing trust): a run without a prompt refuses an unseen one.
    const seen = { HOME: path.join(directory, "home"), XDG_STATE_HOME: path.join(directory, "state") }
    await trustTesting(project, (await testingTrust(project, seen)).hash, seen)
    const model = await teamServer(t)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = model.url
    registry.providers.ollama.baseURL = model.url
    registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
    registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
    registry.team = { ...registry.team, test: "grep -q 'Sign in' index.html" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder make index.html a Sign in page and get it reviewed"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
      XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config), NURELCODE_BROWSER: browser,
    } }, { name: "team-review-view", timeout: 200000 })
    const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
    assert.doesNotMatch(logs.join("\n"), /failed to load plugin|plugin config hook failed/)
    assert.match(stdout, /finished\./)
    const store = await teamStore(project)
    const [task] = await store.tasks()
    assert.equal(task.state, "merged", JSON.stringify(task.lastError ?? task.state))
    const review = await store.records("reviews").read(`${task.reviewID}.json`)
    const verdict = await store.records("review-verdicts").read(`${review.id}.json`)
    assert.equal(verdict.approved, true, verdict.findings)
    // The reviewer saw what the vision helper said about the served page, and what the page reported.
    const viewResult = model.requests.filter((body) => body.id_slot === 1).flatMap((body) => model.results(body)).find((text) => text.includes('"cite"'))
    assert.match(viewResult, /RV-SEEN A Sign in heading/)
    assert.match(verdict.findings, /RV-CONSOLE-ERROR styles missing/)
    // The image library also captions the shot's frame, in the background and once (src/image-captions.js).
    // The helper's position frame is measured once, on a picture of its own, before it describes the shot.
    const calibrations = model.vision.filter((content) => content[0]?.text === FRAME_QUESTION)
    assert.equal(calibrations.length, 1)
    const described = model.vision.filter((content) => !calibrations.includes(content) && !/image library/.test(content.find((part) => part.type === "text")?.text ?? ""))
    assert.equal(described.length, 1)
    assert.ok(model.vision.length - calibrations.length - described.length <= 1, "the library captions the frame at most once")
    assert.match(described[0].find((part) => part.type === "image_url").image_url.url, /^data:image\/png;base64,/)
    // Recorded with its task, review round, reviewer and candidate commit; the verdict cites it.
    const shots = await listShots(project)
    assert.equal(shots.length, 1)
    const shot = shots[0]
    assert.deepEqual([shot.source, shot.agent, shot.task.id, shot.review.id, shot.review.round, shot.review.reviewer],
      ["review", "code-review", task.id, review.id, review.round, "code-review"])
    assert.deepEqual(shot.candidate, { commit: review.candidate.commit, tree: review.candidate.tree })
    assert.deepEqual([shot.serve.command, shot.serve.source, shot.title, shot.description], [command, ".nurel/testing.json", "Login", "RV-SEEN A Sign in heading on a white page."])
    assert.deepEqual(citedShots(verdict.findings), [shot.id], "the verdict cites the shot as screens: <id>")
    const gallery = await galleryData(project)
    assert.deepEqual(gallery.groups.map((group) => [group.task.id, group.rounds.map((round) => [round.label, round.shots.map((item) => item.id)])]),
      [[task.id, [[`review ${review.round} · code-review`, [shot.id]]]]], "the gallery shows the shot under its review")
    // The checkout stayed the candidate: the gate verified it before and after its test there.
    const check = await store.records(`review-checks/${review.id}`).read("test.json")
    assert.deepEqual([check.status, check.verifiedAfter], ["passed", true])
    assert.equal((await execute("git", ["show", "HEAD:index.html"], { cwd: project })).stdout, NEW_PAGE, "the reviewed candidate merged")
    // Neither the server nor the process it started outlived the screenshot.
    for (const pid of JSON.parse(await readFile(pids, "utf8"))) assert.ok(await gone(pid), `serve process ${pid} was stopped`)
  })
})
