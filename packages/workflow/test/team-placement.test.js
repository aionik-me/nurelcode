import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { createTeamBroker } from "../src/team-broker.js"
import { createTaskSetup } from "../src/team-setup.js"
import { writerPermissions } from "../src/team-writer.js"
import { buildConfig } from "../src/config.js"
import { freezeTask } from "../src/team-config.js"
import { sendMail } from "../src/team-mail.js"
import { getReviewRunner } from "../src/team-review-runner.js"
import { holdLane } from "../src/team-placement.js"
import teamPlugin from "../src/team-plugin.js"

// Placement needs a committed workspace and a coordinator, not a reviewed candidate: building
// one took ~80 Git starts, and where each start costs 0.3-2 s (macOS assesses Homebrew's git)
// that alone outlasted a 30 s budget. The starts still create real worktrees.
;["serial", "parallel", "unrelated-refusal", "all-busy", "named-busy", "spread", "named-interrupted", "broken-bridge"].forEach((scenario) => test("actual auto-start " + scenario + " respects atomic admission", { timeout: 120000 }, async (t) => {
  const repo = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: repo.directory }
  await repo.store.registerCoordinator(coordinator)
  const base = repo.head()
  const registry = teamRegistry()
  registry.team = { ...registry.team, merge: "manual" }
  // A model that does at least what glm-coder's does, so parallel-coder may take its named work.
  const worker = { id: "fixture-spill", tools: true, context: 524288, contextMode: "manual", outputMode: "server" }
  registry.providers.spill = { kind: "openai-compatible", baseURL: "http://spill.invalid:8091/v1", models: { worker } }
  registry.specialists["parallel-coder"] = { ...registry.specialists["glm-coder"], model: "spill/worker" }
  if (scenario === "spread") {
    // Two servers of two openings each; the preferred one has two coders, so only a held lane
    // keeps two starts made together from both landing there.
    registry.providers.other = { kind: "openai-compatible", baseURL: "http://other.invalid:8092/v1", models: { worker } }
    registry.specialists["parallel-coder-2"] = { ...registry.specialists["parallel-coder"] }
    registry.specialists["other-coder"] = { ...registry.specialists["parallel-coder"], model: "other/worker" }
    registry.team = { ...registry.team, concurrency: { "http://spill.invalid:8091": 2, "http://other.invalid:8092": 2 }, prefer: { "http://spill.invalid:8091": 10 } }
  }
  const filename = path.join(repo.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  const sessions = []
  const gate = Promise.withResolvers()
  const controls = { reads: 0 }
  const userMessage = { info: { id: "msg_coord_u", sessionID: coordinator.sessionID, role: "user" }, parts: [{ id: "prt_coord_u", sessionID: coordinator.sessionID, messageID: "msg_coord_u", type: "text", text: "Run the placement tasks" }] }
  const assistantMessage = { info: { id: "msg_coord_a", sessionID: coordinator.sessionID, role: "assistant", parentID: "msg_coord_u", agent: "nurel" }, parts: [] }
  const transcript = [userMessage, assistantMessage]
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => {
      const session = { id: "ses_auto_" + sessions.length, directory: args.query.directory, ...args.body }
      sessions.push(session)
      return { data: session }
    },
    message: async (args) => ({ data: transcript.find((message) => message.info.id === args.path.messageID) }),
    messages: async () => ({ data: transcript }), status: async () => ({ data: {} }), abort: async () => ({ data: true }),
    prompt: async (args) => {
      args.signal.throwIfAborted()
      return new Promise((_, reject) => args.signal.addEventListener("abort", () => reject(args.signal.reason), { once: true }))
    },
  } }
  const broker = await createTeamBroker({ workspace: repo.directory, registry: filename, client,
    permissionFor: (task) => writerPermissions(task), prepare: createTaskSetup({ store: repo.store }),
    readRegistry: async () => {
      controls.reads++
      if (scenario === "unrelated-refusal") throw new Error("Fixture registry unavailable")
      // Pause after selection, before admission, so both tool calls see the
      // same free coder. The actual store still arbitrates every start.
      if (controls.reads === 2) gate.resolve()
      if (scenario === "parallel" || scenario === "spread") await gate.promise
      if (scenario === "all-busy") await repo.store.createTask({
        snapshot: freezeTask(registry, controls.reads === 1 ? "glm-coder" : "parallel-coder"),
        coordinator, title: "Competing task", prompt: "Another start won this coder",
        baseCommit: base.commit, baseTree: base.tree,
      })
      return registry
    } })
  const options = buildConfig(registry, filename, repo.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const current = { hooks: await teamPlugin({ directory: repo.directory, client }, options) }
  const context = { sessionID: coordinator.sessionID, messageID: "msg_coord_a", agent: "nurel" }
  await current.hooks["chat.message"]({ agent: "nurel", sessionID: coordinator.sessionID }, { message: userMessage.info, parts: userMessage.parts })
  const start = (title) => current.hooks.tool.workflow_task_start.execute({ agent: "auto", title, prompt: "Synthetic independent task" }, context).then(JSON.parse)
  try {
    if (scenario === "unrelated-refusal") {
      await assert.rejects(start("Refused"), /Fixture registry unavailable/)
      assert.equal(controls.reads, 1)
      assert.equal((await repo.store.tasks()).filter((task) => ["glm-coder", "parallel-coder"].includes(task.agent)).length, 0)
      return
    }
    if (scenario === "named-busy") {
      // A task named for a busy coder is picked up by the free equivalent coder, and main is told
      // which model it runs. Everything that follows the task follows the substitute.
      const holding = await repo.store.createTask({ snapshot: freezeTask(registry, "glm-coder"), coordinator, title: "Holding", prompt: "Already working", baseCommit: base.commit, baseTree: base.tree })
      const started = await current.hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Named", prompt: "Synthetic independent task" }, context).then(JSON.parse)
      assert.equal(started.agent, "parallel-coder")
      assert.equal(started.placed, "glm-coder is busy, so parallel-coder took it on spill.invalid:8091 with fixture-spill instead of /weights/glm.gguf")
      const task = await repo.store.task(started.id)
      assert.deepEqual([task.agent, task.snapshot.agent, task.snapshot.model.reference], ["parallel-coder", "parallel-coder", "spill/worker"])
      // Mail to the substitute reaches its task; mail to the named coder still reaches the coder's own.
      const actor = await repo.store.actor(coordinator)
      assert.equal((await sendMail(repo.store, actor, { to: "parallel-coder", body: "Use the shared types" })).to, started.id)
      assert.equal((await sendMail(repo.store, actor, { to: "glm-coder", body: "Keep going" })).to, holding.id)
      // A later main session sees the substitute holding the work.
      const later = { sessionID: "ses_later", directory: repo.directory }
      await repo.store.registerCoordinator(later)
      const listed = await current.hooks.tool.workflow_task_status.execute({}, { ...later, agent: "nurel", abort: new AbortController().signal }).then(JSON.parse)
      assert.deepEqual(listed.filter((item) => item.id === started.id).map((item) => [item.agent, item.heldBy]), [["parallel-coder", coordinator.sessionID]])
      // The substitute's coder session is the one the review route accepts as the task's owner.
      for (let tries = 0; tries < 200 && (await repo.store.task(started.id)).state === "queued"; tries++) await new Promise((resolve) => setTimeout(resolve, 25))
      const bound = await repo.store.task(started.id)
      assert.equal(bound.state, "running", "review preflight waits for actual task admission and setup")
      const prepared = await getReviewRunner(repo.directory).preflight({ sessionID: bound.sessionID, directory: bound.worktree }, { taskID: bound.id, reviewer: "code-review" })
      assert.deepEqual([prepared.taskID, prepared.reviewer], [started.id, "code-review"])
      // After a restart the root reads the same substitute, model and lane back from the records.
      await current.hooks.dispose()
      current.hooks = await teamPlugin({ directory: repo.directory, client }, options)
      const recovered = await current.hooks.tool.workflow_task_status.execute({ task_id: started.id }, { ...context, abort: new AbortController().signal }).then(JSON.parse)
      assert.deepEqual([recovered.agent, recovered.model], ["parallel-coder", "spill/worker"])
      return
    }
    if (["named-interrupted", "broken-bridge"].includes(scenario)) {
      // An earlier main session left glm-coder's task interrupted. Its task is released only when
      // glm-coder is the coder chosen for the new work.
      const old = { sessionID: "ses_old", directory: repo.directory }
      await repo.store.registerCoordinator(old)
      const admitted = await repo.store.createTask({ snapshot: freezeTask(registry, "glm-coder"), coordinator: old, title: "Left behind", prompt: "Earlier work", baseCommit: base.commit, baseTree: base.tree })
      await repo.store.transition(admitted.id, { revision: admitted.revision, state: admitted.state, phase: "interrupted" })
      const named = () => current.hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Named", prompt: "Synthetic independent task" }, context).then(JSON.parse)
      if (scenario === "broken-bridge") {
        await writeFile(path.join(repo.directory, ".nurel/bridge.json"), "{")
        const before = await repo.store.task(admitted.id)
        await assert.rejects(named(), /JSON|property|position|end/i)
        assert.deepEqual(await repo.store.task(admitted.id), before, "invalid bridge settings cannot release an earlier coordinator's task")
        assert.equal(controls.reads, 0, "refusal precedes placement and broker admission")
        assert.equal((await repo.store.tasks()).length, 1)
        return
      }
      const release = holdLane(repo.store, registry, registry.specialists["glm-coder"].model)
      const elsewhere = await named()
      release()
      assert.equal(elsewhere.agent, "parallel-coder", "glm-coder's server is full, so the equivalent coder takes the work")
      assert.equal(elsewhere.released, undefined)
      assert.deepEqual([(await repo.store.task(admitted.id)).state, (await repo.store.task(admitted.id)).phase], ["queued", "interrupted"], "the earlier session's task is left alone")
      const chosen = await named()
      assert.equal(chosen.agent, "glm-coder")
      assert.equal(chosen.released.id, admitted.id, "chosen now, so its interrupted task is released and main is told")
      assert.equal((await repo.store.task(admitted.id)).state, "cancelled")
      return
    }
    if (scenario === "spread") {
      // Two starts made together: the second sees the lane the first holds and takes the other server.
      const outcomes = await Promise.all([start("One"), start("Two")])
      const lanes = await Promise.all(outcomes.map(async (outcome) => (await repo.store.task(outcome.id)).snapshot.model.lane))
      assert.deepEqual(lanes.sort(), ["other.invalid:8092", "spill.invalid:8091"])
      return
    }
    if (scenario === "all-busy") {
      await assert.rejects(start("Raced"), /Every selected coder was taken by another start/)
      assert.equal(controls.reads, 2, "retry is bounded by the initially ranked candidates")
      assert.ok((await repo.store.tasks()).filter((task) => ["glm-coder", "parallel-coder"].includes(task.agent)).every((task) => task.title === "Competing task"))
      return
    }
    const outcomes = scenario === "parallel" ? await Promise.allSettled([start("One"), start("Two")])
      : [{ status: "fulfilled", value: await start("One") }, { status: "fulfilled", value: await start("Two") }]
    const tasks = (await repo.store.tasks({ activeOnly: true })).filter((task) => ["glm-coder", "parallel-coder"].includes(task.agent))
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 2, "a concurrent winner must not strand another free coder")
    assert.deepEqual(tasks.map((task) => task.agent).sort(), ["glm-coder", "parallel-coder"])
  } finally {
    gate.resolve()
    const tasks = await repo.store.tasks()
    await Promise.allSettled(tasks.map((task) => broker.cancel(coordinator, task.id)))
    await Promise.allSettled(tasks.map((task) => broker.wait(task.id)))
    await current.hooks.dispose()
  }
}))
