import { recordDigest } from "../../src/record-digest.js"
import { validCommandResult } from "../../src/team-command.js"
import { taskTestIdentity, validTaskTest } from "../../src/team-task-tests.js"
import { c1, digest, requireFact } from "./contract.js"
import { decide } from "./planner.js"

// Bind one completed, ordinary workflow_task_test to the independently frozen
// task and committed tree. Neither the record nor the planner can select a command.
export function taskReplay(packet, schema, { task, head, plan, record, failure, recorded }) {
  const advice = decide(packet, schema)
  requireFact(advice.action === "verify" && packet.events.length === 0 && packet.job.lane === "code"
    && packet.job.checks.length === 1 && packet.job.checks[0] === "task_test"
    && !packet.job.start_us && !packet.job.end_us && !packet.job.anchors_us.length, "wrong_job")
  const identity = checkedIdentity(task, head, plan)
  requireFact(!identity.challengePolicy && identity.command?.trim() && packet.job.checks_digest === recordDigest(identity)
    && advice.artifact === digest({ commit: head.commit, tree: head.tree }), "checker_changed")
  const passed = checkRecord(task, record, identity, packet.elapsed_ms, failure)
  const event = { ticket: advice.ticket, at_ms: packet.elapsed_ms, kind: "verify", artifact: advice.artifact,
    checks_digest: packet.job.checks_digest, run: record.id,
    results: [{ check: "task_test", result: passed ? "pass" : "fail", reason: passed ? null : failure, evidence: recordDigest(record) }] }
  return { packet: { ...packet, events: [event] }, recorded }
}

// C1 bindings are one-way commitments. Keep the underlying NurelCode record,
// command, prompt, task paths and source control identifiers on the host.
export function taskBinding(task, head, plan) {
  const identity = checkedIdentity(task, head, plan)
  requireFact(!identity.challengePolicy && identity.command?.trim() && task.snapshotDigest === recordDigest(task.snapshot), "checker_changed")
  return { commit: digest(["git-commit", head.commit]), tree: digest(["git-tree", head.tree]),
    command: digest([identity.setupHash, identity.commandHash, identity.artifacts, recordDigest(plan ?? null)]),
    write_epoch: "write-" + task.writeEpoch,
    task: digest([task.id, task.snapshotDigest, task.baseCommit, task.baseTree, recordDigest([task.title, task.prompt])]) }
}

// Cross-check an already observed source verification. Never issue a historical
// ticket, infer a classification from stderr, or fill in a missing receipt.
export function checkTaskSource(log, { task, head, plan, record, failure }) {
  const packet = log.packet
  requireFact(packet.policy.version === c1 && packet.job.lane === "code" && packet.job.start === "verify"
    && packet.job.checks.length === 1 && packet.job.checks[0] === "task_test", "wrong_job")
  requireFact(digest(log.binding) === digest(taskBinding(task, head, plan)), "wrong_binding")
  const event = log.history[0]?.event
  requireFact(event?.kind === "verify" && event.artifact === log.binding.tree && event.run === record.id
    && event.results.length === 1 && event.results[0].check === "task_test", "wrong_run")
  const passed = checkRecord(task, record, taskTestIdentity(task, head, plan), event.at_ms - packet.elapsed_ms, failure)
  const row = event.results[0]
  requireFact(row.result === (passed ? "pass" : "fail") && row.reason === (passed ? null : failure)
    && row.evidence === recordDigest(record), "evidence_mismatch")
}

function checkedIdentity(task, head, plan) {
  requireFact([head.commit, head.tree].every((hash) => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(hash))
    && head.commit.length === head.tree.length && Number.isSafeInteger(task.writeEpoch) && task.writeEpoch >= 0, "invalid_head")
  return taskTestIdentity(task, head, plan)
}

function checkRecord(task, record, identity, elapsed, failure) {
  requireFact(validTaskTest(record, identity) && record.writeEpoch === task.writeEpoch && record.deadlineAt === task.deadlineAt && record.verifiedAfter === true
    && Number.isSafeInteger(record.finishedAt) && record.finishedAt >= record.startedAt && record.finishedAt < record.deadlineAt
    && record.finishedAt - record.startedAt <= elapsed, "unverified_run")
  requireFact(identity.setup === null ? record.setupResult === null : validCommandResult(record.setupResult) && record.setupResult.passed, "setup_failed")
  const command = record.result
  requireFact(validCommandResult(command) && !command.timedOut && !command.aborted && !command.background
    && command.killedBy === null && command.code !== null && !command.truncated, "unknown_check")
  // Only a trusted, explicit public failure classification permits a repair.
  const passed = record.status === "passed" && command.passed
  requireFact(passed ? failure == null : (record.status === "failed" && !command.passed && ["protocol", "logic", "render", "temporal"].includes(failure)), "unknown_check")
  return passed
}
