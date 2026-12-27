import { randomUUID } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import { HOST, alive, isLocal } from "./lock.js"
import { readReview } from "./team-review-record.js"

// An agent's restart, from the terminal UI, for a team coder or reviewer: its turn is stopped and
// started again on the same task or review. Nothing is cancelled and no budget is reset. The UI
// cannot reach the broker that runs the turn (the runtime runs its server apart from the UI), so
// it publishes a request that the root of the process running the turn takes up and answers in
// the same record.
// A request no root has answered within this time is not taken up any more.
const RESTART_MS = 2 * 60000
// How long a stopped turn may take to settle before its restart is given up.
const SETTLE_MS = 20000
// The broker's refusals as the user reads them; any other reason is passed on as it is.
const PLAIN = [[/^busy$|still busy/i, "its turn is still stopping; try again in a moment"],
  [/^already settled/, "its last turn already ended, so there is nothing to start again; main gives it its next step"]]

export async function requestRestart(store, { kind, taskID, reviewID, session }) {
  const id = `restart-${randomUUID().replaceAll("-", "")}`
  await store.records("restarts").publish(`${id}.json`, { version: 1, id, kind, taskID, reviewID: reviewID ?? null, session, at: Date.now(), status: "requested" })
  return id
}

export function readRestart(store, id) {
  return store.records("restarts").read(`${id}.json`)
}

// Claimed under the store lock, so one root takes each request: the root of the process whose
// broker runs the turn, or any root when no live process runs it. Requests older than RESTART_MS,
// answered or not, are removed, under the lock too: every writer of the store takes it.
export async function claimRestarts(store, now = Date.now()) {
  const records = store.records("restarts")
  // Each request's name with what is due for it: expired (removed), or the request to claim.
  const due = async () => (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map(async (name) => {
    const request = await records.read(name).catch(() => undefined)
    if (!Number.isSafeInteger(request?.at) || now - request.at >= RESTART_MS) return { name, expired: true }
    if (request.version !== 1 || request.status !== "requested" || `${request.id}.json` !== name || !["coder", "review"].includes(request.kind)
      || ![request.taskID, request.session].every((id) => /^[\w-]{1,200}$/.test(id ?? ""))
      || request.kind === "review" && !/^review-[a-f0-9]{32}$/.test(request.reviewID ?? "")) return undefined
    const owner = await store.records(request.kind === "review" ? "review-runners" : "runners")
      .read(`${request.kind === "review" ? request.reviewID : request.taskID}.json`).catch(() => undefined)
    return owner?.status === "active" && alive(owner.pid, owner.host, owner) && !isLocal(owner) ? undefined : { name, request }
  }))).filter(Boolean)
  if (!(await due()).length) return []
  return store.withStoreLock(async () => {
    const found = await due()
    await Promise.all(found.filter((item) => item.expired).map((item) => records.remove(item.name).catch(() => undefined)))
    const claimed = found.flatMap((item) => item.request ? [item.request] : [])
    await Promise.all(claimed.map((request) => records.write(`${request.id}.json`, { ...request, status: "restarting", pid: process.pid, host: HOST })))
    return claimed
  })
}

export function finishRestart(store, request, outcome) {
  return store.withStoreLock(() => store.records("restarts").write(`${request.id}.json`, { ...request, status: "done", doneAt: Date.now(), ...outcome }), { operation: "restart.finish" })
}

// The root's part. The turn stops through the runtime, as a dropped connection would end it, and
// its broker settles it as interrupted; then the unfinished input is resumed. A review stopped
// this way is retired without a verdict and its round refunded, so the same reviewer takes the
// candidate again. restarting holds the task meanwhile: the root's own sweep neither resumes it
// nor tells the coordinator it stopped. identity is the one the root acts on the task with, its
// holder's (src/team-plugin.js act). Returns { started, reason }.
export async function restartTurn({ store, broker, reviews, client, restarting }, request, identity) {
  const task = await store.task(request.taskID)
  restarting.add(task.id)
  try {
    const outcome = request.kind === "review" ? await restartReview({ store, reviews, client }, task, identity, request.reviewID)
      : await restartCoder({ store, broker, client }, task, identity)
    if (outcome.started) return { started: true, ...(outcome.reviewID ? { reviewID: outcome.reviewID } : {}) }
    return { started: false, reason: PLAIN.find(([pattern]) => pattern.test(outcome.reason ?? ""))?.[1] ?? outcome.reason ?? "no reason was recorded" }
  } finally { restarting.delete(task.id) }
}

async function restartCoder({ store, broker, client }, task, identity) {
  if (!["running", "fixing"].includes(task.state)) return { started: false, reason: `its task is ${task.state}, with no coder turn to start again` }
  if (!task.sessionID) return { started: false, reason: "its task is still being set up; its turn starts once setup is done" }
  const runner = await store.records("runners").read(`${task.id}.json`)
  if (runner?.status === "active" && alive(runner.pid, runner.host, runner)) {
    if (!isLocal(runner)) return { started: false, reason: "another NurelCode process runs its turn; restart it from there" }
    const unstopped = await stopTurn(client, { path: { id: task.sessionID }, query: { directory: task.worktree } }, () => broker.wait(task.id))
    if (unstopped) return unstopped
  }
  return broker.resume(identity, task.id)
}

async function restartReview({ store, reviews, client }, task, identity, reviewID) {
  const unstopped = await stopReviewTurn({ store, reviews, client }, task, reviewID)
  if (unstopped) return { started: false, reason: unstopped }
  const current = await store.task(task.id)
  if (current.state === "waiting-review" && !current.reviewID) {
    const { review } = await readReview(store, reviewID, { active: false, deadline: false })
    const fresh = await reviews.request(identity, { taskID: task.id, reviewer: review.reviewer.agent, place: false })
    return { started: true, reviewID: fresh.reviewID }
  }
  return reviews.resume(identity, reviewID)
}

/**
 * Stops a reviewer's running turn as a restart stops it, and starts nothing: the root's review
 * watchdog stops a stalled reviewer this way (src/team-plugin.js watchReview). What follows is the
 * root's, within its bounds, as after any review that ends without a verdict: a review retired by
 * the stop gets its fresh one at most AUTO_FRESH_REVIEWS times, and main hears past them what it can
 * do (src/team-reminders.js startFreshReview, notifyRefundedReview); one left interrupted is resumed
 * RECOVERY_ATTEMPTS times. The watchdog once restarted a stalled reviewer, and a restart starts its
 * fresh review itself, outside those bounds: a reviewer that hung on every try was restarted forever
 * and main never heard. Returns why it did not stop, or undefined once no turn of it runs.
 */
export async function stopReviewTurn({ store, reviews, client }, task, reviewID) {
  if (task.state !== "reviewing" || task.reviewID !== reviewID) return `its review is no longer running: the task is ${task.state}`
  const runner = await store.records("review-runners").read(`${reviewID}.json`)
  if (runner?.status !== "active" || !alive(runner.pid, runner.host, runner)) return
  if (!isLocal(runner)) return "another NurelCode process runs its review; restart it from there"
  const { review } = await readReview(store, reviewID, { active: false, deadline: false })
  if (!review.sessionID) return "its review is still being set up; its turn starts once setup is done"
  return (await stopTurn(client, { path: { id: review.sessionID }, query: { directory: review.directory } }, () => reviews.wait(reviewID)))?.reason
}

// A turn starts again only once the runtime acknowledged its stop and its broker settled it. Short of
// both it may still run, so nothing is started beside it: its task, receipt and budgets stay as they
// were. Returns the refusal, or undefined once the turn is stopped.
async function stopTurn(client, session, wait) {
  const acknowledged = await Promise.resolve().then(() => client.session.abort(session)).then((response) => response?.data === true, () => false)
  if (!acknowledged) return { started: false, reason: "its stop was not confirmed, so it may still be running and nothing was restarted; try again, or check the task" }
  const bound = new AbortController()
  const outcome = await Promise.race([Promise.resolve().then(wait).then(() => "settled", () => "failed"),
    setTimeout(SETTLE_MS, "late", { ref: false, signal: bound.signal })]).finally(() => bound.abort())
  if (outcome === "failed") return { started: false, reason: "its stop was not confirmed: the end of its turn could not be settled, so nothing was restarted; try again, or check the task" }
  if (outcome === "late") return { started: false, reason: `its turn had not stopped ${SETTLE_MS / 1000} s after the stop request, so nothing was restarted; the team resumes it once it has` }
}
