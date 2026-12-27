import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { validateRegistry } from "../src/registry.js"
import { freezeTask, teamPolicy } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { removeLast } from "./fixtures/remove-last.js"

function registry(example) {
  const current = structuredClone(example)
  current.providers.lan.parallelSlots = 3
  current.providers.lan.models.glm.id = "fixture-main"
  current.providers.lan.models.glm.slot = 0
  for (const agent of Object.values(current.specialists)) agent.enabled = false
  current.providers.cloud = {
    kind: "openrouter", baseURL: "https://cloud.invalid/api/v1", apiKeyEnv: "CLOUD_KEY", models: {
      writer: { id: "fixture/writer", tools: true, context: 32768, output: 4096 },
      lead: { id: "fixture/lead", tools: true, context: 32768, output: 4096, offered: true },
    },
  }
  current.specialists["cloud-coder"] = { kind: "agent", role: "coder", model: "cloud/writer", enabled: true }
  current.team = { concurrency: { "https://cloud.invalid/api": 2 }, merge: "manual" }
  return validateRegistry(current)
}

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function fixture(t, { retained = false, cloudCoordinator = true, concurrency = 2 } = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cloud-lanes-")))
  removeLast(t, directory)
  const current = registry(example)
  current.team.concurrency["https://cloud.invalid/api"] = concurrency
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const worker = async (name = "cloud-coder") => {
    current.specialists[name] = { ...current.specialists["cloud-coder"] }
    const task = await store.createTask({
      snapshot: freezeTask(current, name), coordinator: { sessionID: "ses_main", directory },
      title: "Cloud task", prompt: "Synthetic task", baseCommit: "1".repeat(40), baseTree: "2".repeat(40),
    })
    await mkdir(task.worktree, { recursive: true })
    const sessionID = "ses_" + name
    const bound = await store.bindSession(task.id, { revision: task.revision, sessionID })
    await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
    return { actor: { sessionID, directory: task.worktree }, modelReference: "cloud/writer", taskID: task.id, signal: t.signal }
  }
  const prior = retained ? await worker() : undefined
  const main = { main: true, reference: current.main, provider: current.providers.lan, model: current.providers.lan.models.glm }
  const cloud = {
    coordinator: true, reference: "cloud/lead", provider: current.providers.cloud,
    model: current.providers.cloud.models.lead, policy: teamPolicy(current, current.providers.cloud),
  }
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: cloudCoordinator ? [main, cloud] : [main], pollMs: 5 })
  const coordinator = {
    actor: { sessionID: "ses_main", directory }, modelReference: "cloud/lead",
    native: { userID: "msg_cloud_user", assistantID: "msg_cloud_assistant" }, signal: t.signal,
  }
  return { current, directory, store, scheduler, worker, prior, coordinator }
}

test("an offered OpenRouter coordinator remains admitted beside a worker on the same gateway", () => {
  const current = registry(example)
  const config = buildConfig(current, "/private/tmp/cloud-lanes-registry.json", "/private/tmp/cloud-lanes-project", { CLOUD_KEY: "synthetic-key" })
  assert.ok(config.provider.cloud.models.lead)
  const lanes = config.plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1].lanes
  assert.ok(lanes.some((lane) => lane.reference === "cloud/lead" && lane.coordinator), "The offered cloud model must be a usable coordinator lane")
})

test("generic compatible servers and explicit local context keep physical slot exclusions", () => {
  const current = registry(example)
  const lanes = () => buildConfig(validateRegistry(current), "/private/tmp/cloud-lanes-registry.json", "/private/tmp/cloud-lanes-project", { CLOUD_KEY: "synthetic-key" })
    .plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1].lanes
  current.providers.cloud.kind = "openai-compatible"
  assert.equal(lanes().some((lane) => lane.reference === "cloud/lead"), false)
  Object.assign(current.providers.cloud, { contextSource: "llama.cpp", parallelSlots: 3 })
  current.providers.cloud.models.writer.slot = 1
  current.providers.cloud.models.lead.slot = 1
  assert.equal(lanes().some((lane) => lane.reference === "cloud/lead"), false)
  current.providers.cloud.models.lead.slot = 2
  assert.equal(lanes().some((lane) => lane.reference === "cloud/lead"), true)
  delete current.providers.cloud.models.writer.slot
  delete current.providers.cloud.models.lead.slot
  current.providers.cloud.kind = "openrouter"
  assert.equal(lanes().some((lane) => lane.reference === "cloud/lead"), false)
})

test("a retained OpenRouter task does not reserve the gateway against coordinator switching", { timeout: 10000 }, async (t) => {
  const { scheduler, coordinator, prior, store } = await fixture(t, { retained: true })
  const frozen = (await store.task(prior.taskID)).snapshot
  const ticket = await scheduler.acquire(coordinator)
  assert.equal(ticket.lane, "cloud.invalid:443")
  await scheduler.finish(ticket, { outcome: "not-dispatched" })
  assert.deepEqual((await store.task(prior.taskID)).snapshot, frozen)
})

test("the coordinator can switch OpenRouter models while the original cloud worker holds its lease", { timeout: 10000 }, async (t) => {
  const { scheduler, coordinator, worker, store } = await fixture(t)
  const coding = await worker()
  const frozen = (await store.task(coding.taskID)).snapshot
  const working = await scheduler.acquire(coding)
  await scheduler.dispatch(working)
  const ticket = await scheduler.acquire(coordinator)
  await scheduler.dispatch(ticket, coordinator.native)
  const held = (await scheduler.inspect(working.lane)).leases
  assert.equal(held.length, 2)
  assert.equal(held.find((lease) => lease.token === working.token).modelReference, "cloud/writer")
  assert.equal(held.find((lease) => lease.token === ticket.token).modelReference, "cloud/lead")
  assert.deepEqual((await store.task(coding.taskID)).snapshot, frozen)
  assert.equal((await store.task(coding.taskID)).counters.modelRequests, 1)
  await scheduler.finish(ticket, { finishReason: "stop" })
  await scheduler.finish(working, { finishReason: "stop" })
})

test("switching the cloud coordinator never frees an unknown worker lease or grants another worker over its capacity", { timeout: 10000 }, async (t) => {
  const { scheduler, coordinator, worker } = await fixture(t, { concurrency: 1 })
  const working = await scheduler.acquire(await worker())
  await scheduler.dispatch(working)
  await scheduler.finish(working, { outcome: "transport-error" })
  const ticket = await scheduler.acquire(coordinator)
  const controller = new AbortController()
  const waiting = scheduler.acquire({ ...await worker("cloud-next"), signal: controller.signal })
  const rejected = assert.rejects(waiting, /abort|cancel fixture/i)
  const deadline = Date.now() + 2000
  while ((await scheduler.inspect(working.lane)).queue.length !== 1 && Date.now() < deadline) await setTimeout(5)
  assert.equal((await scheduler.inspect(working.lane)).queue.length, 1)
  await scheduler.finish(ticket, { outcome: "not-dispatched" })
  const retained = await scheduler.inspect(working.lane)
  assert.equal(retained.leases.length, 1)
  assert.equal(retained.leases[0].token, working.token)
  assert.equal(retained.leases[0].state, "unknown")
  assert.equal(retained.queue.length, 1)
  controller.abort(new Error("Cancel fixture waiter"))
  await rejected
  assert.equal((await scheduler.inspect(working.lane)).leases[0].token, working.token)
})

test("OpenRouter workers already share the configured destination capacity and queue excess work", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t, { cloudCoordinator: false })
  const a = await worker("cloud-a")
  const b = await worker("cloud-b")
  const c = await worker("cloud-c")
  const first = await scheduler.acquire(a)
  const second = await scheduler.acquire(b)
  assert.equal(first.lane, second.lane)
  let granted = false
  const waiting = scheduler.acquire(c).then((ticket) => { granted = true; return ticket })
  const deadline = Date.now() + 2000
  while ((await scheduler.inspect(first.lane)).queue.length !== 1 && Date.now() < deadline) await setTimeout(5)
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 2)
  assert.equal((await scheduler.inspect(first.lane)).queue.length, 1)
  assert.equal(granted, false)
  await scheduler.finish(first, { outcome: "not-dispatched" })
  const third = await waiting
  await scheduler.finish(second, { outcome: "not-dispatched" })
  await scheduler.finish(third, { outcome: "not-dispatched" })
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 0)
})
