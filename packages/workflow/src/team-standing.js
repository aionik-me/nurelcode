import path from "node:path"
import { setAsideRecord } from "./lock.js"
import { agentRole, rewardSettings } from "./team-config.js"

// Main's rewards and concerns for team agents' work in this project, after it spot-checked the
// work (workflow_reward): an append-only ledger, .nurel/team/standing/ledger.json, that keeps the
// latest HISTORY entries, oldest first. Each agent's standing counts its latest WINDOW entries, so
// an old concern fades as newer work earns rewards.
const HISTORY = 200
const WINDOW = 20
const KINDS = ["reward", "concern"]
// The tasks whose work main may reward: an approved candidate, being tested, ready or merged.
export const REWARDABLE = ["approved", "testing", "ready", "integrating", "merged"]
const clip = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)

// The ledger's entries; none before the first reward. A damaged ledger is set aside, keeping the
// entries that are still whole (setAsideLedger), never left in the way of rewards and briefs. A
// read-only transaction (setAside false) returns the whole entries and leaves the repair to the next
// writer, rather than taking the lock inside its read or changing what it observes.
export async function readStanding(store, { setAside = true } = {}) {
  const read = await readLedger(store)
  if (!read.damaged) return read.ledger.entries
  if (!setAside) return read.whole
  // Set aside under the store lock, once: another reader or writer may have done it meanwhile.
  return (await store.withStoreLock(() => settledLedger(store))).entries
}

// The notice a damaged ledger set aside left, handed out once: main is told with its next message,
// and the user by a toast (src/team-plugin.js). A damaged ledger met here is set aside first.
export async function takeStandingNotice(store) {
  const read = await readLedger(store)
  if (!read.damaged && !read.ledger.notice) return undefined
  return store.withStoreLock(async () => {
    const ledger = await settledLedger(store)
    if (!ledger.notice) return undefined
    await store.records("standing").write("ledger.json", { version: 1, entries: ledger.entries })
    return typeof ledger.notice.main === "string" && typeof ledger.notice.user === "string" ? ledger.notice : undefined
  })
}

// Records main's reward or concern for an agent's part in a task, checked against the task's
// records: a reward needs approved work by that agent (its coder, or one of its reviewers) and a
// behaviour the user rewards. One entry per agent, task, kind and behaviour. Returns the new entry
// and the agent's standing.
export async function recordStanding(store, registry, { agent, taskID, kind, behaviour, reason, by }) {
  const settings = rewardSettings(registry)
  if (!Object.keys(settings.behaviours).length) throw new Error("The user turned rewards off (nurelcode team set --reward none), so main records no rewards or concerns")
  // The runtime hands a tool's arguments over unchecked: an entry without a kind once counted as a
  // concern and left the ledger unreadable.
  if (!KINDS.includes(kind)) throw new Error('Say which this is with kind: "reward" for a behaviour the user rewards, or "concern" for poor work')
  const task = await store.task(taskID)
  const reviewers = (await Promise.all([...new Set([...task.reviewHistory, task.reviewID].filter(Boolean))]
    .map(async (id) => (await store.records("reviews").read(`${id}.json`))?.reviewer?.agent))).filter(Boolean)
  if (agent !== task.agent && !reviewers.includes(agent))
    throw new Error(`${agent} did no work on ${taskID}: its coder is ${task.agent}${reviewers.length ? ` and its reviewers ${[...new Set(reviewers)].join(", ")}` : ""}`)
  if (kind === "reward" && !Object.hasOwn(settings.behaviours, behaviour ?? ""))
    throw new Error(`Name the behaviour you saw; the user rewards ${Object.entries(settings.behaviours).map(([id, text]) => `${id} (${text})`).join(", ")}`)
  if (kind === "reward" && !REWARDABLE.includes(task.state))
    throw new Error(`${taskID} is ${task.state}: reward work only once its review approved it, and after you checked it (its diff, tests and messages)`)
  const text = clip(reason, 500)
  if (text.length < 10) throw new Error("Give the evidence you checked: what in the task's diff, tests or messages earned this")
  const entry = { at: Date.now(), agent, kind, ...(kind === "reward" ? { behaviour, what: settings.behaviours[behaviour] } : {}), task: taskID, title: clip(task.title, 120), reason: text, by }
  return store.withStoreLock(async () => {
    const ledger = await settledLedger(store)
    if (ledger.entries.some((other) => other.agent === agent && other.task === taskID && other.kind === kind && other.behaviour === entry.behaviour))
      throw new Error(`This ${kind} for ${agent} on ${taskID} is already recorded`)
    const next = [...ledger.entries, entry].slice(-HISTORY)
    // A notice main has not been told yet stays.
    await store.records("standing").write("ledger.json", { ...ledger, entries: next })
    return { entry, standing: standingOf(next, agent) }
  })
}

// The ledger as stored: none is an empty one. Text that is not a record, a record that is not a
// ledger, more entries than it keeps or an entry that is not whole make it damaged (why, and the
// entries that are whole). A read that failed for another reason shows no damage, and stands.
async function readLedger(store) {
  const ledger = await store.records("standing").read("ledger.json").catch((error) => {
    if (!/^Corrupt JSON team record /.test(error.message)) throw error
    return null
  })
  if (ledger === undefined) return { ledger: { version: 1, entries: [] } }
  if (ledger === null || ledger.version !== 1 || !Array.isArray(ledger.entries))
    return { damaged: ledger === null ? "it is not whole JSON" : "it is not a standing ledger", whole: [], dropped: [] }
  const whole = ledger.entries.filter(validEntry)
  const dropped = ledger.entries.filter((entry) => !validEntry(entry))
  if (dropped.length) return { damaged: `${dropped.length === 1 ? "1 entry is" : `${dropped.length} entries are`} not whole`, whole: whole.slice(-HISTORY), dropped }
  if (whole.length > HISTORY) return { damaged: `it holds more than ${HISTORY} entries`, whole: whole.slice(-HISTORY), dropped: [] }
  return { ledger }
}

// Under the store lock: the ledger, a damaged one set aside first.
async function settledLedger(store) {
  const read = await readLedger(store)
  return read.damaged ? setAsideLedger(store, read) : read.ledger
}

/**
 * A damaged ledger is never left in the way (the goal ledger's precedent, src/goal.js): under the
 * store lock it is kept, bytes and all, in .nurel/team/damaged, the team's log says so, and a ledger of
 * its entries that are still whole takes its place in one rename, so a reader without the lock never
 * finds no ledger (which reads as no standing at all). That ledger carries one notice
 * (takeStandingNotice) naming what was not kept, so main can record it again: main is told once, and
 * the user by a toast.
 */
async function setAsideLedger(store, read) {
  const left = read.whole.length ? `its ${plural(read.whole.length, "whole entry stays", "whole entries stay")}` : "standing starts empty"
  const kept = await setAsideRecord(path.join(store.directory, "standing", "ledger.json"), path.join(store.directory, "damaged"), { replace: true, team: store.directory, root: store.workspace,
    note: (kept) => `Set aside the standing ledger, which was damaged (${read.damaged}); its bytes are kept as ${kept}, and ${left}.` })
  if (kept === undefined) throw new Error(`The standing ledger (.nurel/team/standing/ledger.json) is damaged (${read.damaged}) and could not be set aside into .nurel/team/damaged; NurelCode tries again at its next read.`)
  const why = read.dropped.length ? `had ${plural(read.dropped.length, "entry that was", "entries that were")} not whole` : `was damaged (${read.damaged})`
  const named = read.dropped.slice(0, 5).map((entry) => typeof entry?.agent === "string" && typeof entry.task === "string"
    ? `${clip(entry.agent, 60)} on ${clip(entry.task, 60)}${KINDS.includes(entry.kind) ? "" : " (no kind)"}` : "an entry that cannot be read")
  const lost = read.dropped.length ? ` Not kept: ${named.join(", ")}${read.dropped.length > named.length ? ` and ${read.dropped.length - named.length} more` : ""}. `
    + `Record ${read.dropped.length === 1 ? "it" : "them"} again with workflow_reward and kind "reward" or "concern" if ${read.dropped.length === 1 ? "it still applies" : "they still apply"}.` : ""
  const ledger = { version: 1, entries: read.whole, notice: { main: `The standing ledger (your rewards and concerns) ${why}, so it was set aside (kept at ${kept}) and ${left}.${lost}`,
    user: `The standing ledger ${why}; it was set aside (kept at ${kept}) and ${left}.` } }
  await store.records("standing").write("ledger.json", ledger)
  return ledger
}

// An agent's latest entries as counts, its score (rewards less concerns) and the newest three.
export function standingOf(entries, agent) {
  const own = entries.filter((entry) => entry.agent === agent).slice(-WINDOW)
  const rewards = own.filter((entry) => entry.kind === "reward").length
  const concerns = own.length - rewards
  return { rewards, concerns, score: rewards - concerns, recent: own.slice(-3).reverse() }
}

// Each agent's score, for choosing among free coders; empty when rewards or the preference are off.
export function standingScores(registry, entries) {
  const settings = rewardSettings(registry)
  if (!settings.prefer || !Object.keys(settings.behaviours).length) return new Map()
  return new Map([...new Set(entries.map((entry) => entry.agent))].map((agent) => [agent, standingOf(entries, agent).score]))
}

// The two lines a coder's assignment or a reviewer's review input opens with: what main rewards,
// then the agent's own standing and what earned it. Nothing when rewards are off.
export function standingBrief(registry, entries, agent) {
  const settings = rewardSettings(registry)
  const behaviours = Object.values(settings.behaviours)
  if (!behaviours.length) return undefined
  const mine = standingOf(entries, agent)
  const coder = agentRole(registry.specialists[agent] ?? {}) === "coder"
  const said = (entry) => `${entry.kind === "reward" ? `rewarded for ${entry.what}` : "concern"} on "${clip(entry.title, 60)}": ${clip(entry.reason, 160)}`
  return [`[Standing] Main spot-checks finished work and rewards ${behaviours.join("; ")}.${coder && settings.prefer ? " Free coders with higher standing get new work first." : ""}`,
    mine.recent.length ? `Your standing: ${plural(mine.rewards, "reward")}, ${plural(mine.concerns, "concern")}. Latest: ${mine.recent.map(said).join(" · ")}.${mine.concerns ? " Do not repeat what earned a concern." : ""}`
      : "You have no rewards yet."].join("\n")
}

// Main's guidance on rewards, with the behaviours the user rewards; nothing when rewards are off.
export function rewardsGuide(registry) {
  const settings = rewardSettings(registry)
  if (!Object.keys(settings.behaviours).length) return undefined
  return `Now and then, after a task merges or is approved, spot-check it (its diff, tests and messages); when it shows a behaviour the user rewards, call workflow_reward for its coder or reviewer with the task and the evidence you saw, and record a concern the same way for poor work. Never reward work you have not checked. Rewarded: ${Object.entries(settings.behaviours).map(([id, text]) => `${id} (${text})`).join(", ")}. Each agent sees its standing in its next brief${settings.prefer ? ", and free coders with higher standing are picked first" : ""}.`
}

function validEntry(entry) {
  return entry && Number.isSafeInteger(entry.at) && typeof entry.agent === "string" && ["reward", "concern"].includes(entry.kind)
    && typeof entry.task === "string" && typeof entry.reason === "string" && (entry.kind === "concern" || typeof entry.what === "string")
}

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`
}
