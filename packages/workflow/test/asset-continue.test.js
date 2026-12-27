import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { createTeamBroker } from "../src/team-broker.js"
import { planAssets } from "../src/assets.js"
import { assetGate, assetTable } from "../src/team-review-checks.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { partsModel } from "./fixtures/glb.js"
import { teamEventPlugin } from "./fixtures/session-events.js"

const execute = promisify(execFile)

async function setupRepo(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-continue-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const git = (args, cwd = workspace) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(workspace, "models"), { recursive: true })
  await writeFile(path.join(workspace, "README.md"), "# Street\n")
  await git(["add", "."])
  await git(["commit", "-qm", "initial"])
  await planAssets(workspace, {
    assets: [
      { id: "pedestrian", file: "models/pedestrian.glb", role: "character", phase: "base", size_m: 1.7 },
      { id: "car", file: "models/car.glb", role: "prop", phase: "base", size_m: 4.0 },
    ],
  })
  return { workspace, git }
}

test("continue_from carries a rejected task's frozen assets when assets is omitted, keeps explicit assets, and surfaces carriedFrom in the start answer", async (t) => {
  const { workspace, git } = await setupRepo(t)
  const registry = teamRegistry()
  const sessions = []
  const transcript = []
  let broker
  const client = {
    session: {
      async list(args) { return { data: sessions.filter((item) => item.directory === args.query.directory) } },
      async create(args) {
        const created = { id: `ses_child_${sessions.length}`, directory: args.query.directory, title: args.body.title, parentID: args.body.parentID }
        sessions.push(created)
        return { data: created }
      },
      async messages() { return { data: transcript } },
      async status() { return { data: {} } },
      async abort() { return { data: true } },
      async prompt(args) {
        const actor = await broker.store.actor({ sessionID: args.path.id, directory: args.query.directory })
        const bound = await broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? `msg_u_${sessions.length}` })
        const answer = { info: { id: `msg_a_${sessions.length}`, sessionID: args.path.id, parentID: bound.messageID, role: "assistant", agent: "nurel-writer", modelID: args.body.model.modelID, providerID: args.body.model.providerID, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done" }] }
        transcript.splice(0, transcript.length, answer)
        return { data: answer }
      },
    },
  }
  broker = await createTeamBroker({ workspace, client, readRegistry: async () => registry, bootstrap: async () => {}, discoveryFetch: async () => new Response(JSON.stringify([{ id: 2, n_ctx: 262144 }])) })
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await broker.registerCoordinator(coordinator)

  // Start a task holding both assets, commit both models on its branch, and mark it rejected.
  const first = await broker.start(coordinator, {
    agent: "glm-coder",
    title: "Build pedestrian and car",
    prompt: "Goal\nDeliver models/pedestrian.glb and models/car.glb.\nAcceptance\n- Both models pass asset checks.",
    paths: ["models/"],
    assets: ["pedestrian", "car"],
  })
  await broker.wait(first.id)
  const firstNow = await broker.store.task(first.id)
  await mkdir(path.join(firstNow.worktree, "models"), { recursive: true })
  await writeFile(path.join(firstNow.worktree, "models/pedestrian.glb"), partsModel([{ name: "Body", triangles: 80, size: [0.5, 1.7, 0.4] }]))
  await writeFile(path.join(firstNow.worktree, "models/car.glb"), partsModel([{ name: "Chassis", triangles: 120, size: [1.8, 1.4, 4.0] }]))
  await git(["add", "models/pedestrian.glb", "models/car.glb"], firstNow.worktree)
  await git(["commit", "-qm", "deliver models"], firstNow.worktree)
  const waiting = await broker.store.transition(firstNow.id, { revision: firstNow.revision, state: "waiting-review", phase: "waiting-review" })
  const reviewing = await broker.store.transition(waiting.id, { revision: waiting.revision, state: "reviewing", phase: "reviewing" })
  await broker.store.transition(reviewing.id, { revision: reviewing.revision, state: "rejected", phase: "ended" })

  // Continue the rejected task at the broker with NO assets argument: both IDs freeze again from
  // the manifest at the new base, salvaged models reach the new worktree, and the policy gate
  // measures both committed models with non-null stats and zero unplanned-model failures.
  const continued = await broker.start(coordinator, {
    agent: "glm-coder",
    title: "Fix pedestrian walk loop",
    prompt: "Goal\nFix walk clip loop mode on models/pedestrian.glb.\nAcceptance\n- Both models remain valid.",
    paths: ["models/"],
    continueFrom: first.id,
  })
  await broker.wait(continued.id)
  const continuedNow = await broker.store.task(continued.id)
  assert.deepEqual(Object.keys(continuedNow.snapshot.assets?.targets ?? {}).sort(), ["car", "pedestrian"])
  assert.equal(continuedNow.snapshot.assets.carriedFrom, first.id)
  if (await git(["status", "--porcelain"], continuedNow.worktree)) {
    await git(["add", "models/pedestrian.glb", "models/car.glb"], continuedNow.worktree)
    await git(["commit", "-qm", "commit salvaged models"], continuedNow.worktree)
  }
  const candidateCommit = await git(["rev-parse", "HEAD"], continuedNow.worktree)
  assert.notEqual(candidateCommit, continuedNow.baseCommit, "continued candidate branch must carry the inherited models")
  const measured = await assetGate(continuedNow.worktree, continuedNow.snapshot.assets, {
    workspace,
    policy: true,
    baseCommit: continuedNow.baseCommit,
    candidateCommit,
  })
  const byId = Object.fromEntries(measured.files.map((entry) => [entry.id, entry]))
  assert.equal(byId.pedestrian?.stats?.ok, true)
  assert.equal(byId.pedestrian?.stats?.triangles, 80)
  assert.equal(byId.car?.stats?.ok, true)
  assert.equal(byId.car?.stats?.triangles, 120)
  for (const entry of measured.files) {
    assert.equal(entry.failures.some((line) => /unplanned|no frozen asset target/i.test(line)), false, entry.failures.join("; "))
  }
  const table = assetTable(measured)
  assert.match(table, /- pedestrian \(models\/pedestrian\.glb, character, base phase/)
  assert.match(table, /triangles 80 of /)
  assert.match(table, /- car \(models\/car\.glb, prop, base phase/)
  assert.match(table, /triangles 120 of /)
  assert.doesNotMatch(table, /unplanned|no frozen asset target/i)

  // Cancel the carried task, then continue with an EXPLICIT assets list: taken as given.
  await broker.cancel(coordinator, continued.id)
  const explicit = await broker.start(coordinator, {
    agent: "glm-coder",
    title: "Fix car only",
    prompt: "Goal\nAdjust models/car.glb.\nAcceptance\n- Car passes.",
    paths: ["models/"],
    continueFrom: first.id,
    assets: ["car"],
  })
  await broker.wait(explicit.id)
  const explicitNow = await broker.store.task(explicit.id)
  assert.deepEqual(Object.keys(explicitNow.snapshot.assets?.targets ?? {}), ["car"])
  assert.equal(explicitNow.snapshot.assets.carriedFrom, undefined)
  assert.deepEqual(Object.keys(explicitNow.snapshot.assets.scene?.others ?? {}), ["pedestrian"])

  // Cancel explicit task, then verify workflow_task_start's answer reports carried assets when omitted.
  await broker.cancel(coordinator, explicit.id)
  const registryFile = path.join(workspace, "workflow.json")
  await writeFile(registryFile, JSON.stringify(registry))
  const userMsg = { info: { id: "msg_plugin_u", sessionID: "ses_plugin_main", role: "user" }, parts: [{ id: "prt_plugin_u", sessionID: "ses_plugin_main", messageID: "msg_plugin_u", type: "text", text: "Fix the pedestrian" }] }
  const asstMsg = { info: { id: "msg_plugin_a", sessionID: "ses_plugin_main", role: "assistant", parentID: "msg_plugin_u", agent: "nurel" }, parts: [] }
  const pluginTranscript = [userMsg, asstMsg]
  const pluginClient = {
    session: {
      ...client.session,
      message: async (args) => ({ data: pluginTranscript.find((m) => m.info.id === args.path.messageID) }),
      messages: async (args) => ({ data: args?.path?.id === "ses_plugin_main" ? pluginTranscript : transcript }),
      get: async () => ({ error: { name: "NotFoundError" } }),
    },
  }
  const launched = buildConfig(registry, registryFile, workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: workspace, client: pluginClient }, { ...launched, plugins: ["blender"] })
  t.after(() => hooks.dispose?.())
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_plugin_main" }, { message: userMsg.info, parts: userMsg.parts })
  const started = JSON.parse(await hooks.tool.workflow_task_start.execute({
    agent: "glm-coder",
    title: "Continue pedestrian and car via tool",
    prompt: "Goal\nFix pedestrian loop in models/pedestrian.glb.\nAcceptance\n- Pedestrian loops.",
    paths: ["models/"],
    continue_from: first.id,
  }, { sessionID: "ses_plugin_main", messageID: "msg_plugin_a" }))
  assert.deepEqual(Object.keys(started.assets?.frozen ?? {}).sort(), ["car", "pedestrian"])
  assert.equal(started.assets.carriedFrom, first.id)
  assert.match(started.assets.note, new RegExp(`Carried from continued task ${first.id}`))
})
