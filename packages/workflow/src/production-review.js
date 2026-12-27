import { createHash, randomUUID } from "node:crypto"
import { claimReview, readAction, settleReview } from "./production-records.js"
import { noticeProduction } from "./production-guard.js"
import { productionDetails } from "./ui/production-model.js"
import { loadRegistry } from "./registry.js"
import { agentRole } from "./team-config.js"
import { askAgent } from "./engine/index.js"

// "Ask a reviewer" on a production step waiting for a decision (the Production view, nurelcode
// production review, or main's workflow_production_review): an enabled reviewer agent reads the step
// with a production lens (blast radius, the rollback's validity, config syntax, startup crash risk,
// data loss) in a session of its own that may only read, and its verdict and findings land on the
// step's record, where the view shows them. Advisory: it never decides the step. A library, not a plugin.

// The answer ends with its verdict line (brief); one quoted or weighed before it is not the verdict.
const VERDICT = /^\s*VERDICT:\s*(approve|deny)\b.*$/gim

/**
 * Runs the review asked for on a step, once across every process: the request is claimed under the
 * records' lock (claimReview) before the reviewer is asked, and its outcome is published only for
 * that claim, so concurrent callers start one reviewer session and no verdict overwrites another. A
 * claim whose owner is gone, or that ran past REVIEW_CLAIM_MS, is taken over. ctx: { workspace,
 * client, directory, registry }. Resolves the record, or undefined when nothing was claimed here.
 */
export async function runProductionReview(ctx, id) {
  const record = await readAction(ctx.workspace, id)
  if (record?.state !== "pending" || !["requested", "running"].includes(record.review?.state)) return
  const loaded = ctx.registry ? await loadRegistry(ctx.registry).catch(() => undefined) : undefined
  const reviewer = Object.entries(loaded?.specialists ?? {}).find(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer")?.[0]
  const token = randomUUID()
  const claimed = await claimReview(ctx.workspace, id, { token, reviewer: reviewer ?? null })
  if (!claimed) return
  if (!reviewer) return settleReview(ctx.workspace, id, token, { ...claimed.review, state: "failed", error: "no reviewer agent is enabled; decide it yourself or ask main", at: Date.now() })
  const answer = await askAgent(ctx.client, { directory: ctx.directory ?? ctx.workspace, agent: reviewer, title: `Production review of ${id}`, text: brief(claimed, ctx.workspace) })
    .then((result) => ({ result }), (error) => ({ error }))
  const verdict = answer.result && [...answer.result.text.matchAll(VERDICT)].at(-1)
  const review = verdict
    ? { ...claimed.review, state: "done", at: Date.now(), sessionID: answer.result.sessionID, verdict: { approve: verdict[1].toLowerCase() === "approve", findings: `${answer.result.text.slice(0, verdict.index)}${answer.result.text.slice(verdict.index + verdict[0].length)}`.trim().slice(0, 2000) } }
    : { ...claimed.review, state: "failed", at: Date.now(), error: answer.error ? String(answer.error.message).slice(0, 300) : "its answer named no verdict" }
  const updated = await settleReview(ctx.workspace, id, token, review)
  // A claim lost while the reviewer read (taken over as stale) publishes nothing.
  if (!updated) return
  await noticeProduction(ctx, updated, review.state === "done" ? "reviewed" : "review-failed")
  // Main hears the verdict of a coder's step with urgent team mail; the view shows it for anyone.
  if (review.state === "done" && updated.requester?.taskID) await mailVerdict(ctx, updated).catch(() => undefined)
  return updated
}

/** What the reviewer is asked: the step in full, the lens, and the one line its answer ends with. */
export function brief(record, workspace) {
  return [`You review one production step before anyone decides it. You only read: change nothing, and run nothing that changes anything. The project is ${workspace}; read the files the step names if that helps.`,
    "", productionDetails(record), "",
    "Judge it on: blast radius (what can break, and for whom); the rollback (is it real and verified; for a deletion or a migration, is it honestly irreversible); config syntax (would the files it changes parse); startup crash risk (missing env vars, ports, imports or paths); and data loss.",
    "Give your findings in a few lines, then end with exactly one line: VERDICT: approve, or VERDICT: deny."].join("\n")
}

async function mailVerdict(ctx, record) {
  const { teamStore } = await import("./team-store.js")
  const { sendMail } = await import("./team-mail.js")
  const store = await teamStore(ctx.workspace, { initialize: false })
  const task = await store.task(record.requester.taskID)
  await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true,
    body: `[Production review ${record.id}] The reviewer ${record.review.reviewer} advises ${record.review.verdict.approve ? "approving" : "denying"} it: ${record.review.verdict.findings}\nAdvisory only: decide it with workflow_production_review.` },
  { noticeTask: task.id, deliveryKey: createHash("sha256").update(`production-reviewed:${record.id}:${record.review.at}`).digest("hex") })
}
