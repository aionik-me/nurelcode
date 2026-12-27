import { createHash } from "node:crypto"
import { mailThreadPageInTransaction, sendMail } from "./team-mail.js"
import { taskManagers } from "./team-attach.js"

// Bounded pages also discover questions sent before this feature existed. An
// incomplete scan pauses reminders; mailbox sequence numbers provide ordering.
// Callers hold the store lock through reminder planning or publication. questionID names the question
// with its mailbox (coordinator-<session>/<id>): it goes to the main session that manages the task
// when sent (src/team-mail.js), so after a takeover it sits in that session's mailbox. The holder's own
// mailbox is the one the pages scan. A coordinator's reply that names the question, or a forwarded copy
// of it (forwardQuestions), answers it: only the task's holder or the session managing it can address
// its coder (src/team-mail.js resolve).
export async function waitingForCoordinatorInTransaction(store, task, { limit = 256, questionID, replyID } = {}) {
  const records = store.records("coordinator-questions")
  const saved = await records.read(`${task.id}.json`)
  const prior = saved ? checkedState(saved, task) : { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest,
    coderSessionID: task.sessionID, coordinatorSessionID: task.coordinator.sessionID, coordinatorThrough: 0, coderThrough: 0,
    coordinatorHigh: 0, coderHigh: 0, questions: [], answered: [], needsMore: true }
  const incoming = await mailThreadPageInTransaction(store, task.coordinator, { after: prior.coordinatorThrough, limit })
  const outgoing = await mailThreadPageInTransaction(store, { sessionID: task.sessionID, directory: task.worktree }, { after: prior.coderThrough, limit })
  const prefix = `coordinator-${task.coordinator.sessionID}/`
  const answered = new Set(prior.answered)
  const questions = new Set([...prior.questions, ...incoming.messages.filter((message) => ownQuestion(message, task) && !reference(message.re)).map((message) => prefix + message.id)]
    .filter((reference) => !answered.has(reference)))
  if (questionID !== undefined) {
    const at = reference(questionID)
    if (!at || at.sequence < 1 || at.sessionID === task.coordinator.sessionID && at.sequence > incoming.high) throw new Error("Invalid coordinator question reference")
    const original = (await mailThreadPageInTransaction(store, { sessionID: at.sessionID, directory: task.coordinator.directory }, { after: at.sequence - 1, limit: 1 })).messages[0]
    if (ownQuestion(original, task) && !answered.has(questionID)) questions.add(questionID)
  }
  const replies = [...outgoing.messages]
  if (replyID !== undefined) {
    if (typeof replyID !== "string" || !/^\d{12}$/.test(replyID) || Number(replyID) < 1 || Number(replyID) > outgoing.high) throw new Error("Invalid coordinator reply reference")
    replies.push((await mailThreadPageInTransaction(store, { sessionID: task.sessionID, directory: task.worktree }, { after: Number(replyID) - 1, limit: 1 })).messages[0])
  }
  for (const reply of new Map(replies.map((message) => [message.id, message])).values()) {
    const at = reply.from.role === "coordinator" && reply.intent === "reply" ? reference(reply.re) : undefined
    if (!at || at.sequence < 1) continue
    const original = at.sessionID === task.coordinator.sessionID && incoming.messages.find((message) => Number(message.id) === at.sequence)
      || (await mailThreadPageInTransaction(store, { sessionID: at.sessionID, directory: task.coordinator.directory }, { after: at.sequence - 1, limit: 1 }).catch(() => undefined))?.messages[0]
    if (!original || !ownQuestion(original, task)) continue
    // A forwarded copy carries its question as re. An answered question in the holder's mailbox stays
    // answered until its bounded header page has passed, so the pages never find it open again.
    for (const settled of [reply.re, original.re].filter((item) => reference(item))) {
      questions.delete(settled)
      if (settled.startsWith(prefix) && reference(settled).sequence > incoming.through) answered.add(settled)
    }
  }
  const next = { ...prior, coordinatorThrough: incoming.through, coderThrough: outgoing.through,
    coordinatorHigh: incoming.high, coderHigh: outgoing.high, questions: [...questions].sort(),
    answered: [...answered].filter((reference) => Number(reference.slice(prefix.length)) > incoming.through).sort(),
    needsMore: incoming.through < incoming.high || outgoing.through < outgoing.high }
  checkedState(next, task)
  if (!saved || JSON.stringify(saved) !== JSON.stringify(next)) await records.write(`${task.id}.json`, next)
  return next.needsMore || next.questions.length > 0
}

// A question still open for a task whose manager changed after it was asked (src/team-attach.js
// taskManagers: a takeover, or its holder shown again) is forwarded to the session managing the task
// now, as it reads its mail, is woken or starts a turn: a copy from the coder, urgent as the question
// was, threaded to it (re), delivered once per question and manager. Its reply to either answers it.
export async function forwardQuestions(store, sessionID) {
  const managerOf = await taskManagers(store)
  for (const task of (await store.tasks({ activeOnly: true })).filter((item) => managerOf(item) === sessionID && item.sessionID)) {
    const record = await store.records("coordinator-questions").read(`${task.id}.json`)
    for (const question of (record?.questions ?? []).filter((item) => reference(item) && !item.startsWith(`coordinator-${sessionID}/`))) {
      const original = await store.records(`mail/${question.split("/")[0]}`).read(`${question.split("/")[1]}.json`)
      if (!original || !ownQuestion(original, task)) continue
      await sendMail(store, await store.actor({ sessionID: task.sessionID, directory: task.worktree }), { to: "coordinator", intent: original.intent, urgent: original.urgent, body: original.body, re: question },
        { deliveryKey: createHash("sha256").update(`question-forward:${question}:${sessionID}`).digest("hex") })
    }
  }
}

// Status/views read the prepared index without indexing history or touching mail.
export async function coordinatorQuestionState(store, task) {
  const record = await store.records("coordinator-questions").read(`${task.id}.json`)
  if (!record) return { pending: false, checking: false, questions: [], remaining: 0 }
  const state = checkedState(record, task)
  return { pending: state.questions.length > 0, checking: state.needsMore, questions: state.questions.slice(0, 3), remaining: Math.max(0, state.questions.length - 3) }
}

function ownQuestion(message, task) {
  return message.intent === "question" && message.from.role === "coder" && message.from.taskID === task.id
    && message.from.sessionID === task.sessionID && message.from.agent === task.agent
}

function checkedState(record, task) {
  const prefix = `coordinator-${task.coordinator.sessionID}/`
  const sequence = (reference) => typeof reference === "string" && reference.startsWith(prefix)
    && /^\d{12}$/.test(reference.slice(prefix.length)) ? Number(reference.slice(prefix.length)) : undefined
  if (record?.version !== 1 || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest
    || record.coderSessionID !== task.sessionID || record.coordinatorSessionID !== task.coordinator.sessionID
    || ![record.coordinatorThrough, record.coderThrough, record.coordinatorHigh, record.coderHigh].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 999999999999)
    || record.coordinatorThrough > record.coordinatorHigh || record.coderThrough > record.coderHigh
    || typeof record.needsMore !== "boolean" || record.needsMore !== (record.coordinatorThrough < record.coordinatorHigh || record.coderThrough < record.coderHigh)
    || !Array.isArray(record.questions) || !Array.isArray(record.answered)
    || new Set(record.questions).size !== record.questions.length || new Set(record.answered).size !== record.answered.length
    || !record.questions.every((item) => reference(item) && (!item.startsWith(prefix) || sequence(item) > 0 && sequence(item) <= record.coordinatorHigh))
    || !record.answered.every((reference) => sequence(reference) > record.coordinatorThrough && sequence(reference) <= record.coordinatorHigh))
    throw new Error("Damaged coordinator question state")
  return record
}

// A question named with its mailbox: coordinator-<session>/<id>.
function reference(value) {
  const match = typeof value === "string" ? /^coordinator-([\w-]{1,200})\/(\d{12})$/.exec(value) : null
  return match ? { sessionID: match[1], sequence: Number(match[2]) } : undefined
}
