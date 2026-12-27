import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { RUNTIME, transcript } from "../src/engine/index.js"
import { normalized, soloRegistry, withCouncil } from "./fixtures/model-visible.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { historicalHarness } from "./fixtures/historical-harness.js"
import { RUNTIME_PROMPT, call, converse, lastUser, sha, stepOf, teamReply, wireServer, wireView, workspace } from "./fixtures/wire-capture.js"
import { withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const legacy = process.env.NURELCODE_TEST_LEGACY_WORKFLOW
const UPDATE = process.env.UPDATE_GOLDENS === "1"
const WIRE = new URL("./fixtures/model-visible/wire/", import.meta.url)
// The model server the golden registries name, which this test's own server stands in for.
const GOLDEN_SERVER = "192.168.231.21:8080"
const systemOf = (request) => JSON.stringify(request.body.messages.filter((message) => message.role === "system"))

// What each role's model receives, captured on the wire from the pinned runtime running NurelCode
// with the golden snapshot's registry (test/model-visible.test.js), the scripted model on loopback.
// The captures are kept beside the goldens, which check them against their own text; this test
// checks that the runtime still sends them, and UPDATE_GOLDENS=1 writes them anew.
test("installed runtime: main, a coder and a reviewer receive what their captures hold, and a coder keeps its system through compaction", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "model-visible-team", timeout: 300000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const server = await wireServer(t, teamReply(), Object.values(teamRegistry().providers.lan.models).map((model) => model.id))
    const project = await workspace(directory, { committed: true })
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    await converse({ runtime: executable, directory, run, project, registry, servers: [server], messages: [{ agent: "nurel", text: "Capture: start the coding task." }],
      done: () => server.requests.some((request) => request.agent === "code-review") })
    const normalize = normalizer(directory, server)
    const coder = server.requests.filter((request) => request.agent === "nurel-writer")
    await checkCapture("main-team", wireView(server.requests.find((request) => request.agent === "nurel").body, normalize))
    await checkCapture("coder", wireView(coder[0].body, normalize))
    await checkCapture("reviewer", wireView(server.requests.find((request) => request.agent === "code-review").body, normalize))
    // The coder's frozen system reaches every one of its requests unchanged: its next step, the
    // summary of its compacted context and its turn continued after that summary.
    const summaries = server.requests.filter((request) => request.agent === transcript.summaryAgent)
    assert.ok(summaries.length >= 1 && coder.length >= 3, `the coder compacted and went on: ${server.requests.map((request) => request.agent).join(", ")}`)
    assert.deepEqual([...new Set([...coder, ...summaries].map(systemOf))], [systemOf(coder[0])])
    // Its Bash names its scratch folder for temporary work, as its assignment does, never the runtime's own folder as pre-approved.
    const bash = coder[0].body.tools.find((tool) => tool.function.name === "bash").function.description
    assert.match(bash, /For temporary work outside your worktree use your scratch folder, named in your assignment/)
    assert.doesNotMatch(bash, /pre-approved/)
    assert.match(JSON.stringify(coder[0].body.messages), /Your scratch folder for temporary work outside the worktree: \S+\/\.nurel\/scratch\/task-[a-f0-9]{32}\./)
    // Main's Bash names a folder of NurelCode's for temporary work, never the runtime's own, whose path carries the runtime's name.
    const main = server.requests.find((request) => request.agent === "nurel").body.tools.find((tool) => tool.function.name === "bash").function.description
    assert.match(main, /For temporary work outside the workspace use `[^`]+\/nurelcode` \(create it with mkdir -p first\)/)
    for (const description of [bash, main]) assert.match(description, /Set workdir for each folder/)
    assert.doesNotMatch(main, /pre-approved|\/opencode`/)
  }))

// Blender and Godot set up on this machine, in a project that shows no 3D or Godot work.
test("installed runtime: in a web project main and a coder receive what their captures hold with Blender and Godot set up", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "model-visible-plugins", timeout: 300000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const server = await wireServer(t, teamReply(), Object.values(teamRegistry().providers.lan.models).map((model) => model.id))
    const project = await workspace(directory, { committed: true })
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    await converse({ runtime: executable, directory, run, project, registry, servers: [server], plugins: ["blender", "godot"], messages: [{ agent: "nurel", text: "Capture: start the coding task." }],
      done: () => server.requests.some((request) => request.agent === "nurel-writer") })
    const normalize = normalizer(directory, server)
    await checkCapture("main-team-plugins", wireView(server.requests.find((request) => request.agent === "nurel").body, normalize))
    await checkCapture("coder-plugins", wireView(server.requests.find((request) => request.agent === "nurel-writer").body, normalize))
  }))

test("installed runtime: a cold council member receives what its capture holds, its agent's tools only", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "model-visible-council", timeout: 300000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const main = await wireServer(t, councilReply, ["/weights/glm.gguf"])
    const member = await wireServer(t, councilReply, ["second:latest"])
    const project = await workspace(directory, { committed: false })
    // The golden's member runs on Ollama; here it runs on a second server of the same kind as main's.
    const registry = withCouncil(soloRegistry())
    registry.providers.lan.baseURL = main.url
    registry.providers.second = { kind: "openai-compatible", baseURL: member.url, timeoutMs: 600000, models: { second: registry.providers.ollama.models.second } }
    delete registry.providers.ollama.models.second
    registry.council.members.second.model = "second/second"
    await converse({ runtime: executable, directory, run, project, registry, servers: [main, member], messages: [{ agent: "nurel", text: "Capture: ask the council." }],
      done: () => member.requests.some((request) => request.agent === "council") })
    await checkCapture("council-member", wireView(member.requests.find((request) => request.agent === "council").body, normalizer(directory, member)))
  }))

// The previous release (NURELCODE_TEST_LEGACY_WORKFLOW, its packages/workflow folder on the same
// pinned runtime) admits a coder, which the upgrade stops mid-turn; the current harness resumes it.
// Its session keeps the prefix it began with (src/prefix-stability.js): every resumed request sends
// the system its admission froze.
test("installed runtime: a coder the previous release admitted resumes after the upgrade with the system it was admitted with", { skip: !executable || !legacy, timeout: 300000 }, async (t) => {
  const previous = await historicalHarness(legacy, RUNTIME.version)
  return withRuntimeFixture({ name: "model-visible-upgrade", timeout: 300000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const hold = Promise.withResolvers()
    const resumed = { phase: false }
    const script = teamReply()
    // Before the upgrade the coder's second step is never answered; after it, main resumes the task.
    const server = await wireServer(t, async (request, earlier) => {
      if (!resumed.phase && request.agent === "nurel-writer" && earlier.some((item) => item.agent === "nurel-writer")) return hold.promise
      if (resumed.phase && request.agent === "nurel" && lastUser(request.body).includes("Capture: resume"))
        return { delta: stepOf(request.body) === 0 ? call("workflow_task_resume", { task_id: resumed.task }) : { content: "Resumed." } }
      return script(request, earlier)
    }, Object.values(teamRegistry().providers.lan.models).map((model) => model.id))
    const project = await workspace(directory, { committed: true })
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    const before = await converse({ runtime: executable, directory, run, project, registry, servers: [server], harness: previous, messages: [{ agent: "nurel", text: "Capture: start the coding task." }],
      done: () => server.requests.filter((request) => request.agent === "nurel-writer").length >= 2 })
    const admitted = server.requests.filter((request) => request.agent === "nurel-writer")
    const [task] = await (await teamStore(project)).tasks()
    Object.assign(resumed, { phase: true, task: task.id })
    hold.resolve({ delta: { content: "Cut off by the upgrade." } })
    await converse({ runtime: executable, directory, run, project, registry, servers: [server], messages: [{ agent: "nurel", session: before.sessions[0], text: `Capture: resume ${task.id}.` }],
      done: () => server.requests.filter((request) => request.agent === "nurel-writer").length > admitted.length + 1 })
    const after = server.requests.filter((request) => request.agent === "nurel-writer").slice(admitted.length)
    assert.ok(after.length >= 2, `the resumed coder went on: ${server.requests.map((request) => request.agent).join(", ")}`)
    assert.deepEqual([...new Set(after.map(systemOf))], [systemOf(admitted[0])], "every resumed request sends the system the coder was admitted with")
    const admittedSystem = JSON.parse(systemOf(admitted[0]))[0].content
    t.diagnostic(`the admitted system: ${admittedSystem.length} characters; the runtime's default prompt in it: ${sha(admittedSystem.slice(0, RUNTIME_PROMPT.chars)) === RUNTIME_PROMPT.sha256}`)
  })
})

// Main asks the council; its member posts once a turn and reports when closing.
function councilReply({ agent, body }) {
  const step = stepOf(body)
  const prompt = lastUser(body)
  if (agent === "nurel") return { delta: step === 0 && prompt.includes("Capture:") ? call("workflow_council_ask", { question: "Is this project ready for its first file?" }) : { content: "Noted." } }
  if (agent === "council") return { delta: step > 0 ? { content: "Posted." } : prompt.includes("[Council closing")
    ? call("workflow_council_report", { text: "Ready.", verdict: "support" }) : call("workflow_council_post", { text: "The project is empty and ready.", verdict: "support" }) }
  return { delta: { content: "Done." } }
}

// A capture's volatile parts as the goldens write them: the run's folders, ids and dates, the
// operating system's temporary folder, the machine's system and shell that the runtime's Bash names,
// and the stand-in server as the golden registry's.
function normalizer(directory, server) {
  const folders = [directory, path.join(directory, "project")]
  return (text) => normalized(text, folders).replaceAll(server.host, GOLDEN_SERVER).replaceAll(tmpdir(), "<os-tmp>")
    .replace(/Be aware: OS: [^,\n]+, Shell: [^\n]+/g, "Be aware: OS: <os>, Shell: <shell>")
}

async function checkCapture(role, view) {
  const file = new URL(`${role}.json`, WIRE)
  if (UPDATE) await mkdir(WIRE, { recursive: true })
  if (UPDATE) await writeFile(file, `${JSON.stringify(view, null, 1)}\n`)
  const expected = JSON.parse(await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return "null"; throw error }))
  assert.deepEqual(view, expected, `What ${role}'s model receives changed; regenerate the captures with UPDATE_GOLDENS=1 and NURELCODE_TEST_OPENCODE set, then the goldens`)
}
