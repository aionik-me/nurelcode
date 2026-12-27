import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { agentRole, freezeReviewer } from "./team-config.js"
import { readStanding, standingBrief } from "./team-standing.js"
import { equivalentAgents, holdLane, liveLoad, placeInTurn, placements } from "./team-placement.js"
import { loadRegistry, resolveModel } from "./registry.js"
import { detectContext } from "./context.js"
import { runGit, verifyPinnedCandidate } from "./team-worktree.js"
import { readReview, readReviewTimeout } from "./team-review-record.js"
import { effectiveTaskBase } from "./team-base.js"
import { readTaskBase } from "./team-base-record.js"
import { readReviewFailure } from "./team-review-recovery.js"
import { readReviewRefund, reviewRoundsUsed } from "./team-review-refunds.js"
import { readTier } from "./team-test-tiers.js"
import { frozenTuning, readOverlay, tunedDefaults } from "./tuning.js"
import { modelIdentity } from "./model-identity.js"


// Admission precedes checkout creation and native session initialization. The
// task pointer, not an orphan review record, authorizes the later runner.
export function createReviewAdmissions({ store, registry, readRegistry = () => loadRegistry(registry, store.workspace), discoveryFetch = fetch, env = process.env }) {
  const reviews = store.records("reviews")
  const preparations = new WeakMap()
  // The lane hold of each prepared placement, released once its review is admitted.
  const holds = new WeakMap()
  const candidateBase = async (task, base) => {
    await verifyPinnedCandidate(store.workspace, task, task.candidate)
    if (task.candidate.tree === base.tree || !task.candidate.files?.length)
      throw new Error("Empty task candidate: no changes from the effective task base; implement and commit the task before requesting review")
    const parent = (await runGit(store.workspace, ["rev-list", "--parents", "-n", "1", task.candidate.commit])).toString().trim()
    if (parent !== `${task.candidate.commit} ${base.commit}`) throw new Error("Review candidate parent differs from the effective task base")
  }
  const owner = async (identity, task) => {
    const actor = await store.actor(identity)
    if (!(actor.role === "coder" && actor.taskID === task.id
      || actor.role === "coordinator" && actor.sessionID === task.coordinator.sessionID)) throw new Error("Only the owning coordinator or this task's coder may request its review")
  }
  const existing = async (task, reviewer, { adoptAny = false, preferred } = {}) => {
    if (task.reviewFailureID) {
      const outcome = await readReviewFailure(store, task.reviewFailureID)
      if (!outcome || outcome.failure.taskID !== task.id || outcome.failure.round > task.counters.reviewRounds) throw new Error("Damaged task failed-review evidence")
    }
    if (task.reviewTimeoutID) {
      const outcome = await readReviewTimeout(store, task.reviewTimeoutID)
      if (!outcome || outcome.taskID !== task.id || outcome.round > task.counters.reviewRounds) throw new Error("Damaged task review-timeout evidence")
    }
    if (!task.reviewID) return null
    if (await readReviewRefund(store, task.reviewID)) throw new Error("Infrastructure-ended round must finish refund settlement before a fresh review")
    if (await readReviewFailure(store, task.reviewID)) throw new Error("Failed round must finish stop reconciliation before another explicit review request")
    if (await readReviewTimeout(store, task.reviewID)) throw new Error("Timed-out round must finish stop reconciliation before another explicit review request")
    const { review } = await readReview(store, task.reviewID)
    // Competing placements of the same preference may choose different idle
    // agents. The first exact admission wins, even if the later choice differs.
    const sameRequest = preferred && preferred === (review.reviewer.requested ?? review.reviewer.agent)
    if (!adoptAny && !sameRequest && review.reviewer.agent !== reviewer) throw new Error("An exact-candidate review is already assigned to a different reviewer")
    return review
  }
  const eligible = (task, expected) => {
    if (!task.candidate || !["waiting-review", "reviewing", "approved", "testing", "ready"].includes(task.state)) throw new Error("Review requires a submitted exact task candidate")
    if (!Number.isSafeInteger(task.deadlineAt) || Date.now() >= task.deadlineAt) throw new Error("Task deadline expired before review admission")
    if (expected?.candidate !== undefined && recordDigest(expected.candidate) !== recordDigest(task.candidate)
      || expected?.writeEpoch !== undefined && (!Number.isSafeInteger(expected.writeEpoch) || expected.writeEpoch !== task.writeEpoch))
      throw new Error("Native submission candidate or write epoch changed before review admission")
  }
  // A reviewer someone names is a preference (src/team-placement.js): while its server has room it
  // reviews, otherwise an equivalent reviewer with room does, or it runs its model on another
  // server. A task's active review keeps its reviewer; only its actual or originally requested
  // name adopts it. Placements are made one at a time, each holding its lane until its
  // review is admitted (at most a minute), so reviews requested together see each other.
  const placeReviewer = async (task, reviewer, { adoptAny = false } = {}) => {
    if (task.reviewID) {
      const { review } = await readReview(store, task.reviewID)
      const active = review.reviewer.agent
      if (adoptAny || reviewer === undefined) return { agent: active }
      if (reviewer !== active && reviewer !== review.reviewer.requested)
        throw new Error("An exact-candidate review is already assigned to a different reviewer")
      return { agent: active, ...(active !== reviewer ? { note: `${reviewer} was not started: this candidate's review is already with ${active}` } : {}) }
    }
    const registry = await readRegistry()
    if (reviewer !== undefined && (!Object.hasOwn(registry.specialists, reviewer) || agentRole(registry.specialists[reviewer]) !== "reviewer")) return { agent: reviewer }
    const agents = reviewer === undefined
      ? Object.keys(registry.specialists).filter((id) => registry.specialists[id].enabled && agentRole(registry.specialists[id]) === "reviewer")
      : equivalentAgents(registry, reviewer)
    if (!agents.length) throw new Error("No reviewer is enabled. Enable a reviewer in the registry or submit without one to use the direct merge gate.")
    return placeInTurn(store, async () => {
      const reviews = new Map()
      const load = await liveLoad(store, registry, { fetch: discoveryFetch, env, reviews })
      const fallback = reviewer ?? agents[0]
      const choice = placements(registry, { agents, preferred: reviewer, load, reviews, kind: "review", authorTask: task, env })[0]
        ?? { agent: fallback, reference: registry.specialists[fallback].model }
      const release = holdLane(store, registry, choice.reference, choice.agent)
      setTimeout(release, 60000).unref?.()
      return { ...choice, release }
    })
  }
  // Freeze effort after resolving the reviewer's actual route (src/task-profiles.js).
  const selectReviewer = async (reviewer, model, task) => {
    const selectedRegistry = structuredClone(await readRegistry())
    freezeReviewer(selectedRegistry, reviewer, model)
    const selected = resolveModel(selectedRegistry, model ?? selectedRegistry.specialists[reviewer].model)
    const local = selected.provider.kind === "ollama" || selected.provider.contextSource === "llama.cpp"
    // The reviewer is about to run: an idle-unloaded Ollama model is loaded rather than refused.
    const evidence = selected.model.contextMode !== "manual" && local ? await detectContext(selected, env, discoveryFetch, { load: true }) : null
    if (evidence) {
      selected.model.context = evidence.context
      if (selected.model.outputMode === "server") selected.model.serverOutput = evidence.serverOutput ?? null
    }
    const tier = (await readTier(store, task).catch(() => undefined))?.tier
    // The reviewer model's tuning overlay as adopted now (src/tuning.js); one that cannot be applied gives none.
    const overlay = await readOverlay(registry, modelIdentity(selected.provider, selected.model)).catch(() => undefined)
    const snapshot = freezeReviewer(selectedRegistry, reviewer, model, standingBrief(selectedRegistry, await readStanding(store).catch(() => []), reviewer), tier,
      overlay && { ...frozenTuning(overlay, "reviewer"), effort: tunedDefaults(overlay, "reviewer").effort })
    snapshot.model.contextEvidence = evidence ? { ...evidence, verifiedAt: Date.now() } : null
    // A detached verdict must retain the exact candidate evidence it was admitted with.
    snapshot.compaction = { ...snapshot.compaction, auto: false }
    return snapshot
  }
  // A coder's named reviewer is placed here; request binds to the name the coder asked for.
  const preflight = async (identity, { taskID, reviewer: requested }) => {
    const task = await store.task(taskID)
    await owner(identity, task)
    if (!["running", "fixing", "waiting-review", "reviewing", "approved", "testing", "ready"].includes(task.state)
      || !Number.isSafeInteger(task.deadlineAt) || Date.now() >= task.deadlineAt) throw new Error("Task cannot prepare a review in this state or after its deadline")
    const base = await effectiveTaskBase(store.workspace, task)
    const placed = await placeReviewer(task, requested)
    try {
      const reviewer = placed.agent
      const adopted = await existing(task, reviewer)
      if (adopted) return Object.freeze({ taskID, requested, reviewer, reviewID: adopted.id, ...(placed.note ? { placed: placed.note } : {}) })
      if (!["running", "fixing", "waiting-review"].includes(task.state)) throw new Error("A new review requires a writable or waiting-review task")
      if (!Number.isSafeInteger(task.snapshot.team.reviewRounds) || task.snapshot.team.reviewRounds < 1
        || reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds) throw new Error("Task review round limit reached")
      const snapshot = await selectReviewer(reviewer, placed.reference, task)
      return await store.withStoreLock(async () => {
        const current = await store.task(taskID)
        await owner(identity, current)
        if (current.state !== task.state || current.writeEpoch !== task.writeEpoch || current.snapshotDigest !== task.snapshotDigest
          || current.counters.reviewRounds !== task.counters.reviewRounds || current.deadlineAt <= Date.now() || current.reviewID !== task.reviewID)
          throw new Error("Task changed during review preflight")
        if (recordDigest(await readTaskBase(store, current)) !== recordDigest(base)) throw new Error("Task base changed during review preflight")
        const prepared = Object.freeze({ taskID, requested, reviewer, snapshot, snapshotDigest: task.snapshotDigest, writeEpoch: task.writeEpoch, round: task.counters.reviewRounds, base,
          ...(placed.note ? { placed: placed.note } : {}) })
        preparations.set(prepared, recordDigest(prepared))
        if (placed.release) holds.set(prepared, placed.release)
        return prepared
      })
    } catch (error) {
      placed.release?.()
      throw error
    }
  }
  // place: the named reviewer is a preference; without it (a rebase's prior reviewer) it is exact.
  const request = async (identity, { taskID, reviewer: requested, candidate, writeEpoch, prepared, place = false, adoptAny = false }) => {
    const expected = { candidate, writeEpoch }
    const asked = typeof requested === "string" ? requested.trim() || undefined : undefined
    const adopt = adoptAny || asked === undefined
    const task = await store.task(taskID)
    await owner(identity, task)
    eligible(task, expected)
    const base = await effectiveTaskBase(store.workspace, task)
    const placed = prepared ? { agent: prepared.reviewer, note: prepared.placed } : place || asked === undefined ? await placeReviewer(task, asked, { adoptAny: adopt }) : { agent: asked }
    try {
      const reviewer = placed.agent
      const adopted = await existing(task, reviewer, { adoptAny: adopt })
      if (adopted) {
        await candidateBase(task, base)
        return await store.withStoreLock(async (transaction) => {
          const current = await transaction.task(taskID)
          await owner(identity, current)
          eligible(current, expected)
          if (recordDigest(await readTaskBase(store, current)) !== recordDigest(base)) throw new Error("Task base changed during review adoption")
          const prior = await existing(current, reviewer, { adoptAny: adopt })
          if (!prior || prior.id !== adopted.id) throw new Error("Active review changed during admission adoption")
          return { ...prior, adopted: true, ...(placed.note ? { placed: placed.note } : {}) }
        })
      }
      if (task.state !== "waiting-review") throw new Error("A new review requires a waiting-review task")
      if (!Number.isSafeInteger(task.snapshot.team.reviewRounds) || task.snapshot.team.reviewRounds < 1) throw new Error("Invalid frozen review round bound")
      if (reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds) throw new Error("Task review round limit reached")
      if (prepared && (preparations.get(prepared) !== recordDigest(prepared) || prepared.taskID !== taskID || prepared.requested !== requested
        || prepared.snapshotDigest !== task.snapshotDigest || prepared.writeEpoch !== task.writeEpoch || prepared.round !== task.counters.reviewRounds || recordDigest(prepared.base) !== recordDigest(base)))
        throw new Error("Review preflight does not match this task epoch, reviewer or round")
      const snapshot = prepared ? prepared.snapshot : await selectReviewer(reviewer, placed.reference, task)
      await candidateBase(task, base)
      return await store.withStoreLock(async (transaction) => {
        const current = await transaction.task(taskID)
        await owner(identity, current)
        eligible(current, expected)
        if (recordDigest(await readTaskBase(store, current)) !== recordDigest(base)) throw new Error("Task base changed during review admission")
        const prior = await existing(current, reviewer, { adoptAny: adopt, preferred: place || prepared ? asked : undefined })
        if (prior) return { ...prior, adopted: true }
        if (current.revision !== task.revision || current.state !== "waiting-review" || current.snapshotDigest !== task.snapshotDigest
          || recordDigest(current.candidate) !== recordDigest(task.candidate)) throw new Error("Task candidate changed during review admission")
        if (reviewRoundsUsed(current) >= current.snapshot.team.reviewRounds) throw new Error("Task review round limit reached")
        if (prepared && preparations.get(prepared) !== recordDigest(prepared)) throw new Error("Review preflight changed before publication")
        const id = `review-${randomUUID().replaceAll("-", "")}`
        const admitted = { version: 2, id, taskID, coordinator: current.coordinator, directory: path.join(store.workspace, ".nurel/reviews", id),
          candidate: current.candidate, base: { commit: base.commit, tree: base.tree }, artifacts: current.snapshot.team.artifacts ?? [],
          reviewer: { agent: reviewer, ...(asked && asked !== reviewer ? { requested: asked } : {}), snapshot, snapshotDigest: recordDigest(snapshot) }, round: current.counters.reviewRounds + 1,
          taskSnapshotDigest: current.snapshotDigest, taskDeadlineAt: current.deadlineAt, createdAt: Date.now(), baseReceiptID: base.receiptID }
        await reviews.publish(`${id}.json`, { ...admitted, identityHash: recordDigest(admitted), sessionID: null })
        // A replacement owns the candidate now. Leave the old failure in its
        // receipt without telling main to request another review.
        const previous = current.reviewHistory?.at(-1)
        await transaction.transition(taskID, { revision: current.revision, state: current.state, reviewID: id,
          ...(previous && current.lastError?.startsWith(`Review ${previous} `) ? { lastError: null } : {}),
          counters: { reviewRounds: admitted.round } })
        return { ...await reviews.read(`${id}.json`), ...(placed.note ? { placed: placed.note } : {}) }
      })
    } finally {
      (placed.release ?? holds.get(prepared))?.()
    }
  }
  return { request, preflight }
}
