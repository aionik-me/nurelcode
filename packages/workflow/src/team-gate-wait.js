import { createHash } from "node:crypto"
import { lstat, stat } from "node:fs/promises"
import path from "node:path"
import { sendMail } from "./team-mail.js"
import { logTeam } from "./team-log.js"
import { effectiveTesting } from "./team-test-tiers.js"
import { SETTINGS_FILE } from "./test-tiers.js"

// A merge gate with no test command to run waits for one rather than failing or retrying: the task
// stays at the gate (testing), and main hears once what to set. Nothing new polls. A gate is released
// when a project test setting is written through the setting path (workflow_team_propose, its undo
// in /lessons, nurelcode testing init), and on the root's own pass when .nurel/testing.json changed
// since it parked (by hand too: its mtime and size, one stat) or the project's settings now have a
// full test command (detection: a test script added). The root then runs each released gate again on
// its same review (src/team-plugin.js), where a task that started with no full test command takes up
// the project's current one (effectiveTesting in src/team-test-tiers.js). One record per task, in
// gate-waits/<task id>.json: waiting, then released, and gone only once its review has started again
// (or its task went on), so a refused or interrupted start is tried again on the next pass.

/** Parks the task's gate on review reviewID until a project test setting changes, and tells main once per park. */
export async function parkGate(store, task, reviewID) {
  const records = store.records("gate-waits")
  const prior = await records.read(`${task.id}.json`).catch(() => undefined)
  if (prior?.status === "waiting" && prior.reviewID === reviewID) return prior
  const record = { version: 1, taskID: task.id, reviewID, status: "waiting", parks: (prior?.reviewID === reviewID ? prior.parks : 0) + 1, at: Date.now(),
    stamp: await settingsStamp(store.workspace), detail: gateWaitText(task, (await effectiveTesting(store, task).catch(() => undefined))?.refusal) }
  await records.write(`${task.id}.json`, record)
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: record.detail }).catch(() => undefined)
  await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: `Automatic team notice: ${record.detail}` },
    // Keyed by what it says too: the same review parked again for another reason (its project's
    // commands not allowed, once a hand edit set them) is news.
    { noticeTask: task.id, deliveryKey: createHash("sha256").update(`gate-wait:${reviewID}:${record.parks}:${record.detail}`).digest("hex") })
  return record
}

/**
 * The gates to run again, for the root's pass over tasks: those released, and those whose project test
 * settings changed since they parked, released here. Each stays until settleGate takes it out.
 */
export async function readyGates(store, tasks) {
  const records = store.records("gate-waits")
  const all = (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map((name) => records.read(name).catch(() => undefined)))).filter(Boolean)
  const stamp = await settingsStamp(store.workspace)
  const changed = await Promise.all(all.filter((record) => record.status === "waiting").map(async (record) => {
    const task = tasks.find((item) => item.id === record.taskID)
    return record.stamp !== stamp || task && Boolean((await effectiveTesting(store, task).catch(() => undefined))?.settings?.full) ? record : undefined
  }))
  await release(store, changed.filter(Boolean))
  return (await Promise.all(all.map((record) => records.read(`${record.taskID}.json`).catch(() => undefined)))).filter((record) => record?.status === "released")
}

/**
 * The outcome of running a released gate again: resumed, the review's resume (undefined when its task
 * went on). A started review, or a task gone on, takes the gate out; any refusal (a review still
 * cleaning up answers busy) keeps it for the next pass. Resolves whether this outcome is new, to tell
 * once. A gate that parked again meanwhile is a new record and is left alone.
 */
export function settleGate(store, record, resumed) {
  const records = store.records("gate-waits")
  return store.withStoreLock(async () => {
    const current = await records.read(`${record.taskID}.json`)
    if (current?.status !== "released" || !sameGate(current, record)) return false
    if (!resumed || resumed.started) {
      await records.remove(`${record.taskID}.json`)
      return Boolean(resumed)
    }
    const refusal = resumed.reason ?? "no reason was recorded"
    if (current.refusal === refusal) return false
    await records.write(`${record.taskID}.json`, { ...current, refusal })
    return true
  })
}

/** Releases every waiting gate of the project at workspace; a project without a team has none. */
export async function releaseGates(workspace) {
  if (!await lstat(path.join(workspace, ".nurel", "team")).then(() => true, () => false)) return
  const { teamStore } = await import("./team-store.js")
  const store = await teamStore(workspace)
  const records = store.records("gate-waits")
  await release(store, (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map((name) => records.read(name).catch(() => undefined))))
    .filter((record) => record?.status === "waiting"))
}

// The one release: each gate still waiting as it was read is marked released.
async function release(store, waiting) {
  if (!waiting.length) return
  const records = store.records("gate-waits")
  await store.withStoreLock(() => Promise.all(waiting.map(async (record) => {
    const current = await records.read(`${record.taskID}.json`)
    if (current?.status === "waiting" && sameGate(current, record)) await records.write(`${record.taskID}.json`, { ...current, status: "released", releasedAt: Date.now() })
  })))
}

// One park of one review: a gate parked again, by the same review or another, is a new one even
// within the same millisecond.
function sameGate(left, right) {
  return left.reviewID === right.reviewID && left.parks === right.parks && left.at === right.at
}

// The project's .nurel/testing.json as one stat sees it (mtime and size), null when it has none.
function settingsStamp(workspace) {
  return stat(path.join(workspace, SETTINGS_FILE)).then((info) => `${info.mtimeMs}:${info.size}`, () => null)
}

// What main and the user read: why the gate waits, and the one step that ends the wait. refusal: the
// project's test commands are in a .nurel/testing.json the user has not allowed (effectiveTesting).
function gateWaitText(task, refusal) {
  if (refusal) return `Merge gate waiting: ${task.agent}'s approved candidate for task ${task.id} (${task.title.slice(0, 200)}) started without a test command, and the project's are not allowed: ${refusal} Tell the user; the gate runs once they are.`
  return `Merge gate waiting: ${task.agent}'s approved candidate for task ${task.id} (${task.title.slice(0, 200)}) has no test command to run; none is set for this project (.nurel/testing.json) and none could be detected. Set testing.full with workflow_team_propose (the command that runs this project's tests) and the gate runs.`
}
