import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { workflowThreads } from "../src/ui/workflow-model.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("native coders and a reviewer message each other by name, each sees who works on what, and main gets copies, not the traffic", { skip: !executable, timeout: 420000 }, t =>
  withRuntimeFixture({ name: "native-peer-mail", timeout: 415000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api", "project/test"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await runGit(project, ["config", "user.name", "Fixture"])
    await runGit(project, ["config", "user.email", "fixture@nurel.invalid"])
    await writeFile(path.join(project, "package.json"), '{"type":"module"}\n')
    await writeFile(path.join(project, "src/api/parse.js"), "export const parse = (text) => text.trim()\n")
    await writeFile(path.join(project, "src/api/use.js"), "import { parse } from \"./parse.js\"\nexport const use = (text) => parse(text)\n")
    await writeFile(path.join(project, "test/base.test.js"), "import { test } from \"node:test\"\ntest(\"base\", () => {})\n")
    await runGit(project, ["add", "package.json", "src", "test"])
    await runGit(project, ["commit", "-qm", "peer mail base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists["coder-a"] = { ...registry.specialists["glm-coder"] }
    registry.specialists["coder-b"] = { ...registry.specialists["glm-coder"] }
    delete registry.specialists["glm-coder"]
    registry.team = { ...registry.team, test: "node --test", merge: "auto" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.plugin.push([new URL("./fixtures/peer-mail-provider.js", import.meta.url).href, { workspace: project, evidence: directory }])
    config.agent.title = { disable: true }
    config.agent.nurel.steps = 100
    const output = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Collect the peer mail team"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 400000 })
    const collection = output.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
      .find(event => event.type === "tool_use" && event.part.tool === "workflow_agent_result" && event.part.state.input.task_id === "peer-mail-probe")
    assert.ok(collection, "the native supervisor dispatched its collection tool")
    assert.equal(collection.part.state.status, "completed", collection.part.state.error ?? "the native collection tool did not complete")
    const report = JSON.parse(await readFile(path.join(directory, "peer-mail-report.json"), "utf8"))
    const alpha = report.tasks.find(task => task.agent === "coder-a")
    const beta = report.tasks.find(task => task.agent === "coder-b")
    const pairs = report.log.map(entry => `${entry.from} -> ${entry.to}`)
    t.diagnostic(`team mail: ${JSON.stringify(Object.groupBy(pairs, pair => pair))}`)
    const requests = (actor) => report.requests.filter(request => request.actor === actor)
    // Each tool result an agent got, paired with the tool that produced it.
    const outcome = (actor, tool) => requests(actor).flatMap(request => request.results.map((result, index) => ({ tool: request.tools.slice(-request.results.length)[index], result })))
      .filter(item => item.tool === tool)

    // coder-a learned of coder-b, who started after it, before it sent its update.
    // The peer may arrive in the starting roster or in the later start notice.
    const sent = requests("coder-a").findIndex(request => request.tools.includes("workflow_message"))
    assert.ok(sent > 0, "coder-a messaged a peer")
    assert.match(requests("coder-a")[sent].context, /\[Team now(?:\]|:)[^\n]*coder-b: "Read parsed values in use"[^\n]*paths src\/api\/use\.js/, "coder-a was told what coder-b works on and where")
    assert.match(requests("coder-b")[0].context, /\[Team now\][^\n]*coder-a: "Return an object from parse"[^\n]*paths src\/api\/parse\.js/, "coder-b's assignment names coder-a and its paths")
    const reviewerTold = requests("reviewer").find(request => request.commit === report.rejected)
    assert.match(reviewerTold.context, /\[Team now\] You review coder-a's work; message it as coder-a\./, "the reviewer is told whose work it reviews")
    assert.match(reviewerTold.system, /paused until your verdict/, "the reviewer's guide says the coder answers with its fix")

    // coder -> coder: delivered by name, noticed, read and answered.
    const update = report.log.find(entry => entry.from === "coder-a" && entry.to === "coder-b")
    assert.ok(update, "coder-a's update reached coder-b's mailbox")
    assert.equal(update.task, beta.id)
    assert.match(outcome("coder-b", "write")[0].result, /\[1 new message from coder-a — read with workflow_inbox\]/, "coder-b's next tool result carried the notice")
    const inboxB = JSON.parse(outcome("coder-b", "workflow_inbox")[0].result)
    assert.deepEqual(inboxB.messages.map(message => [message.from.agent, message.intent, message.body]), [["coder-a", "update", update.body]], "coder-b read coder-a's update")
    const reply = report.log.find(entry => entry.from === "coder-b" && entry.to === "coder-a")
    assert.equal(reply.intent, "reply")
    assert.equal(reply.re, update.id, "coder-b answered the update it read")

    // reviewer -> coder: delivered by name; the coder is paused in review, so it reads it with its fix.
    const question = report.log.find(entry => entry.from === "code-review" && entry.to === "coder-a")
    assert.ok(question, "the reviewer's question reached coder-a's mailbox")
    assert.equal(question.intent, "question")
    const asked = JSON.parse(outcome("reviewer", "workflow_message")[0].result)
    assert.equal(asked.wake.delivered, false, "a coder in review is not woken")
    assert.equal(asked.wake.reason, "coder-a is paused while its candidate is reviewed or tested and reads this mail when it next works")
    const fix = requests("coder-a").find(request => request.user.includes("[Mailbox:"))
    assert.match(fix.user, /\[Mailbox: 2 unread messages from (coder-b, code-review|code-review, coder-b) — read with workflow_inbox\]/, "coder-a's fix names its unread mail")
    const inboxA = JSON.parse(outcome("coder-a", "workflow_inbox")[0].result)
    assert.deepEqual(inboxA.messages.map(message => message.from.agent).toSorted(), ["code-review", "coder-b"], "coder-a read the reviewer's question and coder-b's reply")

    // Main is informed without relaying: it got a quiet copy of the interface change, and nothing else from the peers.
    const copies = report.log.filter(entry => entry.to === "coordinator" && entry.from !== "coordinator")
    assert.deepEqual(copies.map(entry => [entry.from, entry.intent, entry.urgent, entry.body]), [["coder-a", "update", false, `cc of your team's update to coder-b: ${update.body}`]])
    assert.deepEqual(JSON.parse(outcome("coder-a", "workflow_message")[0].result).cc.to, `coordinator-${alpha.coordinator.sessionID}`)
    assert.ok(!requests("coordinator").some(request => request.user.includes("Urgent mail from coder-a")), "the copy never woke main")
    assert.ok(alpha.state === "merged" && beta.state === "merged")

    // The Workflow view shows the peer conversations as threads.
    const view = workflowThreads({ rows: report.log.map((entry, index) => ({ ...entry, source: `log:${index}` })), tasks: report.tasks.map(task => ({ ...task, review: null })), main: "nurel" })
    const peer = view.threads.find(thread => thread.id === update.id)
    assert.deepEqual(peer.messages.map(message => [message.from, message.to, message.intent]), [["coder-a", "coder-b", "update"], ["coder-b", "coder-a", "reply"]], "the update and its reply are one thread")
    assert.ok(view.threads.some(thread => thread.messages.some(message => message.from === "code-review" && message.to === "coder-a" && message.intent === "question")), "the reviewer's question is a thread")
  }))
