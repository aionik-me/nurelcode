import { isDeepStrictEqual } from "node:util"
import { INTENTS, logTeam, QUESTION_INTENT } from "./team-log.js"
import { taskManagers } from "./team-attach.js"
import { taskPaths } from "./team-config.js"
import { ENDED } from "./task-states.js"
import { agentWords, fromUser } from "./user-words.js"

const MAIL_TOOLS = "Team mail: message another agent with workflow_message (to: an agent name, a task id, a review id, or \"coordinator\"); read your messages with workflow_inbox. Give each message an intent: request (you need something done), question, reply (pass the id you are answering as re), update (progress or a decision), finding (a problem you found) or handoff (work you are passing on). Say concretely what you need. A [N new messages …] note in a tool result means unread mail. Your identity is added for you. Urgent wakes an idle recipient: use it only when it must act before it can go on. Send one message per decision and do not answer an acknowledgement."
// A coder's guide. [Team now] notes (teamNote, rosterNotice) say who works on what.
export const MAIL_GUIDE = `${MAIL_TOOLS} Message the agent your work meets rather than going through the coordinator: [Team now] notes list each coder at work, its task and paths. Tell a coder directly when your change alters an interface, file or path it uses or owns (what changed and what it must do), when you need something from its work, or when you hand work to it. Ask the coordinator only about scope, priorities and blockers. Add cc: true when the coordinator should know how a peer exchange settled (an interface decision, a handoff): it gets a copy without being woken.`
// A reviewer's guide: its coder is paused until the verdict and reads mail only when it next works.
export const REVIEWER_MAIL_GUIDE = `${MAIL_TOOLS} The coder whose candidate you review is paused until your verdict and reads its mail only with its next fix, so everything it must change or answer belongs in your findings; a message to it (its name is in [Team now]) only adds detail it should see with that fix. When the candidate breaks or overlaps the work of another coder listed in [Team now], tell that coder directly with intent finding and cc: true. Ask the coordinator about requirements and scope.`
// The coordinator's guide: peers talk directly and copy it on outcomes.
export const COORDINATOR_MAIL_GUIDE = `${MAIL_TOOLS} Coders and reviewers message each other directly about shared interfaces, overlapping paths and handoffs, and cc you on how it settled; you need not relay between them. Answer what only you decide: scope, priorities and blockers.`
const LIMIT = 16384
const ID = /^\d{12}$/
const SAMPLE = 20
const TAIL = 1000
const LAST = 999999999999
const DELIVERY = /^[a-f0-9]{64}$/

// Messages are immutable files in the recipient's mailbox; the sender always comes
// from the broker's identity record, never from tool arguments. hooks.by "user" marks the user's
// own words (src/team-user-mail.js), which the coordinator only carries: a tool's arguments never
// reach hooks, so no agent can set it. Mail for "the coordinator" of a task
// is delivered to the main session that manages the task as it is sent (src/team-attach.js
// taskManagers), so after a takeover each manager's own mailbox holds exactly its tasks' mail.
export async function sendMail(store, actor, { to, body, urgent = false, intent = "note", re, cc = false }, hooks = {}) {
  if (typeof body !== "string" || !body.trim()) throw new Error("A message needs a non-empty body")
  if (Buffer.byteLength(body) > LIMIT) throw new Error(`A message body is at most ${LIMIT} bytes`)
  if (!INTENTS.includes(intent)) throw new Error(`A message intent is one of ${INTENTS.join(", ")}`)
  // A reply names a message in the sender's own inbox; it is qualified with that mailbox.
  const thread = re === undefined || re === null || re === "" ? undefined : ID.test(re) ? `${mailbox(actor)}/${re}` : re
  if (thread !== undefined && (typeof thread !== "string" || !/^[\w-]{1,220}\/\d{12}$/.test(thread)))
    throw new Error("Message not sent. re is the id of the message you are answering. For a new message, retry without re. For a reply, copy the exact message id from workflow_inbox.")
  mailbox(actor)
  if (hooks.deliveryKey !== undefined && !DELIVERY.test(hooks.deliveryKey)) throw new Error("Invalid internal mail delivery key")
  if (hooks.by !== undefined && (hooks.by !== "user" || actor.role !== "coordinator")) throw new Error("Only the coordinator carries the user's words")
  const message = await store.withStoreLock(async () => {
    // Preparation failures have no coder session; merged worktrees may be gone.
    // Internal notices address only the task's verified owning coordinator.
    const notice = hooks.noticeTask === undefined ? null : await store.task(hooks.noticeTask)
    if (notice && (to !== "coordinator" || actor.role !== "coordinator" || !["finding", "update"].includes(intent) || urgent !== true
      || notice.coordinator.sessionID !== actor.sessionID || notice.coordinator.directory !== actor.directory
      || (await store.actor(actor)).role !== "coordinator")) throw new Error("Task notice must belong to its registered coordinator")
    const recipient = notice ? { mailbox: `coordinator-${(await taskManagers(store))(notice)}`, reviewTaskID: notice.id }
      : await resolve(store, await scoped(store, actor), to, thread)
    if (actor.role === "coordinator" && !hooks.by && !hooks.deliveryKey && recipient.taskID
      && ["request", QUESTION_INTENT, "handoff"].includes(intent) && ["ready", "integrating"].includes(recipient.state))
      throw new Error(`Message not sent. ${recipient.taskID} is ${recipient.state}. Its candidate is frozen and mail cannot restart the coder. Do not wait for a reply. Check workflow_task_status for the merge outcome. Resolve any blocker before retrying workflow_task_integrate on a ready task.`)
    const box = store.records(`mail/${recipient.mailbox}`)
    // Complete an interrupted keyed publication before another sender can take
    // its reserved sequence number. Ordinary mail retains its original path.
    await recoverDelivery(store, recipient.mailbox)
    const from = sender(await scoped(store, actor))
    if (hooks.deliveryKey) {
      // A notice delivered before its task was taken over sits in its holder's mailbox.
      const holder = notice && `coordinator-${actor.sessionID}`
      if (holder && holder !== recipient.mailbox) await recoverDelivery(store, holder)
      const prior = await deliveryReceipt(store, recipient.mailbox, hooks.deliveryKey)
        ?? (holder && holder !== recipient.mailbox ? await deliveryReceipt(store, holder, hooks.deliveryKey) : undefined)
      if (prior) {
        if (!isDeepStrictEqual(prior.from, from) || prior.body !== body || prior.urgent !== (urgent === true)
          || prior.intent !== intent || prior.re !== thread || prior.by !== hooks.by) throw new Error("Internal mail delivery payload changed")
        return { ...prior, taskID: recipient.taskID }
      }
    }
    if (hooks.beforeSend && !await hooks.beforeSend()) return null
    // A coder or reviewer resending the recipient's newest, still unread message is not delivered
    // (or woken for) again: an agent repeating itself in a loop cannot flood a peer. The harness's
    // own reminders, sent as the coordinator, repeat on purpose.
    if (actor.role !== "coordinator") {
      const high = await highWater(box, recipient.mailbox)
      const newest = high > number((await mailCursor(box, high)).read) ? (await messagesAfter(box, recipient.mailbox, high - 1, 1, high))[0] : undefined
      if (newest && isDeepStrictEqual(newest.from, from) && newest.body === body && newest.intent === intent && newest.re === thread)
        return { ...newest, taskID: recipient.taskID, duplicate: true }
    }
    // Ids are a per-mailbox sequence assigned under the store lock: clocks and bursts
    // can never reorder mail. A message published before a crash advanced the counter
    // is skipped over, never overwritten.
    const next = (await highWater(box, recipient.mailbox)) + 1
    if (next > LAST) throw new Error(`The ${to} mailbox is full; archive it before sending more mail`)
    const record = { version: 1, id: messageID(next), from, ...(hooks.by ? { by: hooks.by } : {}), to: recipient.mailbox, body, urgent: urgent === true, intent, ...(thread ? { re: thread } : {}), at: new Date().toISOString(), ...(hooks.deliveryKey ? { deliveryKey: hooks.deliveryKey } : {}) }
    const targetTask = recipient.taskID ?? recipient.reviewTaskID
    const entry = { type: "message", id: `${recipient.mailbox}/${record.id}`, task: targetTask ?? from.taskID,
      tasks: [...new Set([from.taskID, targetTask].filter(Boolean))], from: from.role === "coordinator" ? "coordinator" : from.agent,
      to, intent, ...(thread ? { re: thread } : {}), urgent: record.urgent, ...(hooks.by ? { by: hooks.by } : {}), body: shownBody(record) }
    if (hooks.deliveryKey) {
      await box.write("pending-delivery.json", { version: 1, key: hooks.deliveryKey, record, log: entry })
      await recoverDelivery(store, recipient.mailbox)
    } else {
      await box.publish(`${record.id}.json`, record)
      await box.write("state.json", { version: 1, next: next + 1 })
      await logTeam(store.directory, entry)
    }
    return { ...record, taskID: recipient.taskID }
  })
  if (!message) return { delivered: false, reason: "Notice is no longer current" }
  // Delivery already happened; a failed wake is reported, never a failed send. A busy
  // coder is never interrupted: its next tool result carries the notice.
  const wake = message.urgent && message.taskID && hooks.wake && !message.duplicate
    ? await Promise.resolve().then(() => hooks.wake(message.taskID, { text: `[Urgent message from ${message.by === "user" ? "the user" : label(message.from)} — read with workflow_inbox]`, source: "mail" }))
      .catch((error) => ({ delivered: false, reason: error instanceof Error ? error.message : String(error) }))
    : undefined
  // A copy keeps the coordinator informed of a peer exchange; it never wakes the coordinator.
  const copy = cc === true && !message.duplicate && actor.role !== "coordinator" && !message.to.startsWith("coordinator-")
    ? await sendMail(store, actor, { to: "coordinator", intent: "update", body: copyBody(to, intent, body) }).catch((error) => ({ delivered: false, reason: error instanceof Error ? error.message : String(error) }))
    : undefined
  return { id: message.id, to: message.to, urgent: message.urgent, ...(message.duplicate ? { duplicate: true, note: "This message is already in the recipient's unread mail" } : {}),
    ...(wake ? { wake } : {}), ...(copy ? { cc: copy.id ? { id: copy.id, to: copy.to } : copy } : {}) }
}

function copyBody(to, intent, body) {
  const prefix = `cc of your team's ${intent} to ${to}: `
  // Whole characters only, so the copy stays within the message limit.
  return prefix + body.slice(0, new TextEncoder().encodeInto(body, new Uint8Array(LIMIT - Buffer.byteLength(prefix))).read)
}

// Internal completion notifications use a journal, not a second mailbox. A
// durable receipt suppresses repeated delivery after broker recovery. The
// timeline keeps its best-effort contract: a crash after the receipt can lose
// its log entry, but cannot duplicate mail or create sequence gaps.
async function deliveryReceipt(store, owner, key) {
  const receipt = await store.records(`mail/${owner}/deliveries`).read(`${key}.json`)
  if (receipt === undefined) return
  if (receipt?.version !== 1 || receipt.key !== key || !ID.test(receipt.record?.id ?? "") || number(receipt.record.id) < 1
    || receipt.record.deliveryKey !== key) throw new Error("Damaged internal mail delivery receipt")
  const record = checkedMessage(receipt.record, receipt.record.id, owner)
  const box = store.records(`mail/${owner}`)
  if (!isDeepStrictEqual(await box.read(`${record.id}.json`), record) || await highWater(box, owner) < number(record.id))
    throw new Error("Damaged internal mail delivery evidence")
  return record
}

async function recoverDelivery(store, owner) {
  const box = store.records(`mail/${owner}`)
  const pending = await box.read("pending-delivery.json")
  if (pending === undefined || pending.version === 1 && pending.pending === null && Object.keys(pending).length === 2) return
  if (pending.version !== 1 || !DELIVERY.test(pending.key ?? "") || !ID.test(pending.record?.id ?? "") || number(pending.record.id) < 1
    || pending.record.deliveryKey !== pending.key || pending.log?.type !== "message"
    || pending.log.id !== `${owner}/${pending.record.id}` || pending.log.body !== pending.record.body)
    throw new Error("Damaged pending internal mail delivery")
  const record = checkedMessage(pending.record, pending.record.id, owner)
  const prior = await deliveryReceipt(store, owner, pending.key)
  if (prior && !isDeepStrictEqual(prior, record)) throw new Error("Internal mail delivery receipt changed")
  const saved = await box.read(`${record.id}.json`)
  if (saved && !isDeepStrictEqual(saved, record)) throw new Error("Internal mail delivery sequence is already occupied")
  const high = await highWater(box, owner)
  if (!saved) {
    if (high !== number(record.id) - 1) throw new Error("Internal mail delivery would create a sequence gap")
    await box.publish(`${record.id}.json`, record)
  } else if (high < number(record.id)) throw new Error("Internal mail delivery lies outside its contiguous mailbox")
  await box.write("state.json", { version: 1, next: Math.max(high, number(record.id)) + 1 })
  if (!prior) {
    await store.records(`mail/${owner}/deliveries`).publish(`${pending.key}.json`, { version: 1, key: pending.key, record })
    await logTeam(store.directory, pending.log)
  }
  await box.write("pending-delivery.json", { version: 1, pending: null })
}

// Internal notice recovery reads its canonical keyed body without consuming mail.
export async function deliveredMail(store, actor, key) {
  if (typeof key !== "string" || !DELIVERY.test(key)) throw new Error("Invalid internal mail delivery key")
  return store.withStoreLock(async () => {
    const owner = mailbox(await scoped(store, await store.actor(actor)))
    await recoverDelivery(store, owner)
    return deliveryReceipt(store, owner, key)
  })
}

// Header indexing has its own cursor and never consumes the member's inbox.
// The caller holds the team-store lock, including recovery of pending mail.
export async function mailThreadPageInTransaction(store, actor, { after = 0, limit = 256 } = {}) {
  if (!Number.isSafeInteger(after) || after < 0 || after > LAST || !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new Error("Invalid team mail header page")
  const owner = mailbox(await scoped(store, await store.actor(actor)))
  await recoverDelivery(store, owner)
  const box = store.records(`mail/${owner}`)
  const high = await highWater(box, owner)
  if (after > high) throw new Error("Team mail header cursor exceeds its mailbox")
  const page = await messagesAfter(box, owner, after, limit, high)
  return { through: page.length ? number(page.at(-1).id) : after, high,
    messages: page.map((record) => ({ id: record.id, from: record.from, intent: record.intent ?? "note", re: record.re ?? null })) }
}

// The oldest unread page, read at once; with consume false it stays unread until markInboxRead.
export async function readInbox(store, actor, { limit = 20, consume = true } = {}) {
  const count = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : 20, 1), 50)
  return store.withStoreLock(async () => {
    await scoped(store, actor)
    const box = store.records(`mail/${mailbox(actor)}`)
    const high = await highWater(box, mailbox(actor))
    const cursor = await mailCursor(box, high)
    const page = await messagesAfter(box, mailbox(actor), number(cursor.read), count, high)
    // Historical findings remain readable after a verdict. Only consult the
    // tasks referenced by this page, once each, before advancing the cursor.
    const ids = new Set(page.flatMap((item) => item.from.taskID ? [item.from.taskID] : []))
    const tasks = new Map(await Promise.all([...ids].map(async (id) => [id, await store.task(id).catch(() => undefined)])))
    if (page.length && consume) await box.write("cursor.json", { read: page.at(-1).id, notified: newest(cursor.notified, page.at(-1).id) })
    return { messages: page.map((item) => ({ id: item.id, from: shownFrom(item),
      ...replyRoute(item.from, tasks.get(item.from.taskID)),
      ...(item.by ? { by: item.by } : {}), at: item.at, intent: item.intent ?? "note", ...(item.re ? { re: item.re } : {}), body: shownBody(item), urgent: item.urgent })), remaining: high - number(cursor.read) - page.length }
  }, consume ? {} : { operation: "mail.inbox", readOnly: true })
}

// Marks the inbox read through message id `through` (a page readInbox returned unconsumed), never back.
export async function markInboxRead(store, actor, through) {
  return store.withStoreLock(async () => {
    await scoped(store, actor)
    const box = store.records(`mail/${mailbox(actor)}`)
    const cursor = await mailCursor(box, await highWater(box, mailbox(actor)))
    if (newest(cursor.read, through) !== cursor.read) await box.write("cursor.json", { read: through, notified: newest(cursor.notified, through) })
  })
}

// Wake delivery inspects mail without consuming it or advancing notices.
export async function mailStatus(store, actor) {
  return store.withStoreLock(() => mailStatusInTransaction(store, actor), { operation: "mail.status", readOnly: true })
}

// Unread urgent messages (id and sender, as shownFrom shows it) among the first scanLimit unread,
// without consuming them or advancing notices. truncated says unread mail went unscanned.
export async function unreadUrgent(store, actor, options) {
  return store.withStoreLock(() => unreadUrgentInTransaction(store, actor, options), { operation: "mail.urgent", readOnly: true })
}

// A caller already holding the store lock must not acquire it again.
export async function unreadUrgentInTransaction(store, actor, { scanLimit = 1000, requests = false } = {}) {
  await scoped(store, actor)
  const owner = mailbox(actor)
  const box = store.records(`mail/${owner}`)
  const high = await highWater(box, owner)
  const cursor = await mailCursor(box, high)
  const read = number(cursor.read)
  const page = await messagesAfter(box, owner, read, scanLimit, high)
  const urgent = page.filter((item) => item.urgent).map((item) => ({ id: item.id, from: shownFrom(item) }))
  // Timed team waits can surface a request without making it urgent. The tool-result
  // notice advances notified, so another wait can sleep even before Main reads mail.
  const request = requests && actor.role === "coordinator" && page.some((item) => !item.urgent && number(item.id) > number(cursor.notified)
    && (item.intent === "request" || item.intent === QUESTION_INTENT))
  return { urgent, ...(requests && { request }), unread: high - read, truncated: high - read > scanLimit, through: messageID(high) }
}

// Caller must already hold this store's short metadata lock.
export async function mailStatusInTransaction(store, actor) {
  await scoped(store, actor)
  const owner = mailbox(actor)
  const box = store.records(`mail/${owner}`)
  const high = await highWater(box, owner)
  const cursor = await mailCursor(box, high)
  return { through: messageID(high), readThrough: messageID(number(cursor.read)), unread: high - number(cursor.read) }
}

// Each message triggers at most one notice, frozen per tool call, so a retried call keeps it. Every
// tool call of every member asks: one that finds no new mail looks without the store lock and leaves
// nothing behind, so retried, it can still gain a notice, as a roster announcement can.
// Notices are best effort: a crash before the runtime stores the tool result can lose one.
// Mail is never lost, since every admission counts unread messages from the read cursor.
export async function mailNotice(store, actor, callID) {
  const looked = await store.withStoreLock(() => unnoticed(store, actor, callID), { operation: "mail.notice", readOnly: true })
  if (!looked.unread) return looked.text
  return store.withStoreLock(async () => {
    const current = await unnoticed(store, actor, callID)
    if (!current.unread) return current.text
    const box = store.records(`mail/${mailbox(actor)}`)
    const text = `[${summary(current.unread, await messagesAfter(box, mailbox(actor), current.after, SAMPLE, current.high), "new")} — read with workflow_inbox]`
    await box.write("cursor.json", { ...current.cursor, notified: messageID(current.high) })
    if (callID) await store.records(`mail/${mailbox(actor)}/notices`).publish(`${callID}.json`, { text })
    return text
  })
}

// A tool call's frozen notice ({ text }), or the mail its member was not told of yet ({ unread }).
async function unnoticed(store, actor, callID) {
  await scoped(store, actor)
  const frozen = callID ? await frozenText(store.records(`mail/${mailbox(actor)}/notices`), callID) : undefined
  // Earlier releases froze empty notices too: such a call stays without one.
  if (frozen !== undefined) return { text: frozen ?? undefined }
  const box = store.records(`mail/${mailbox(actor)}`)
  const high = await highWater(box, mailbox(actor))
  const cursor = await mailCursor(box, high)
  const after = number(newest(cursor.read, cursor.notified))
  return { unread: high - after, high, after, cursor }
}

// A new admission states unread mail. With a key (the coordinator's message id, or a
// coder admission id from the broker), the text is frozen, so a retry is byte-identical.
export async function mailAdmission(store, actor, key) {
  return store.withStoreLock(async () => {
    await scoped(store, actor)
    const box = store.records(`mail/${mailbox(actor)}`)
    const admissions = store.records(`mail/${mailbox(actor)}/admissions`)
    const frozen = key ? await frozenText(admissions, key) : undefined
    if (frozen !== undefined) return frozen ?? undefined
    const high = await highWater(box, mailbox(actor))
    const cursor = await mailCursor(box, high)
    const after = number(cursor.read)
    const text = high > after ? `[Mailbox: ${summary(high - after, await messagesAfter(box, mailbox(actor), after, SAMPLE, high), "unread")} — read with workflow_inbox]` : null
    if (high > after) await box.write("cursor.json", { ...cursor, notified: newest(cursor.notified, messageID(high)) })
    if (key) await admissions.publish(`${key}.json`, { text })
    return text ?? undefined
  })
}

function replyRoute(from, task) {
  if (from.role === "coordinator") return {}
  const review = from.role === "reviewer"
  if (task && !ENDED.has(task.state) && (!review || (task.state === "reviewing" && task.reviewID === from.reviewID)))
    return { replyTo: mailbox(from) }
  return { replyTo: null, replyNote: `${review ? "The original review" : "The original task"} is no longer addressable. Do not retry by agent name or wait for a reply. Check workflow_task_status for the current outcome.` }
}

async function resolve(store, actor, to, thread) {
  if (typeof to !== "string" || !to.trim()) throw new Error("Address a message to an agent name, a task id, a review id or coordinator")
  const managerOf = await taskManagers(store)
  if (to === "coordinator") {
    if (actor.role === "coordinator") throw new Error("The coordinator cannot message itself")
    return { mailbox: `coordinator-${managerOf(await store.task(actor.taskID))}` }
  }
  // A main session addresses the tasks it manages and those it holds, whose identity every action on
  // them goes with (the harness's own reminders included); a coder or reviewer, those of its task's holder.
  const tasks = (await store.tasks({ activeOnly: true })).filter((task) => !ENDED.has(task.state)
    && (actor.role === "coordinator" ? [managerOf(task), task.coordinator.sessionID].includes(actor.sessionID) : task.coordinator.sessionID === actor.coordinatorSessionID))
  // An agent name can be reused between reading mail and replying. Resolve the
  // original sender under the same lock as delivery, using only our own mailbox.
  if (thread?.startsWith(mailbox(actor) + "/")) {
    const id = thread.split("/")[1]
    const original = await store.records(`mail/${mailbox(actor)}`).read(`${id}.json`)
    const from = original && checkedMessage(original, id, mailbox(actor)).from
    if (from && from.role !== "coordinator") {
      const review = from.role === "reviewer"
      const explicit = review ? /^review-[a-f0-9]{32}$/.test(to) : /^task-[a-f0-9]{32}$/.test(to)
      if (to === from.agent || explicit) {
        if (explicit && to !== mailbox(from))
          throw new Error(`A reply must address ${review ? "the original review" : "the original task"}. Send a new message for another assignment.`)
        const route = replyRoute(from, tasks.find((item) => item.id === from.taskID))
        if (!route.replyTo) throw new Error(`Message not sent. ${route.replyNote}`)
        to = route.replyTo
      }
    }
  }
  const task = /^task-[a-f0-9]{32}$/.test(to) ? tasks.find((item) => item.id === to) : tasks.find((item) => item.agent === to)
  if (task) {
    if (actor.role === "coder" && task.id === actor.taskID) throw new Error(`${to} cannot message itself`)
    return { mailbox: task.id, taskID: task.id, state: task.state }
  }
  // A reviewer is addressed by its review id or its agent name while its review is active.
  const reviews = []
  for (const item of tasks.filter((candidate) => candidate.state === "reviewing" && candidate.reviewID)) {
    const review = await store.records("reviews").read(`${item.reviewID}.json`)
    if (review?.taskID === item.id) reviews.push(review)
  }
  const named = reviews.filter((review) => review.id === to || review.reviewer?.agent === to)
  // A coder naming a reviewer that runs several reviews means the one reviewing its own task.
  const own = actor.role === "coder" && named.length > 1 ? named.filter((review) => review.taskID === actor.taskID) : []
  const matches = own.length === 1 ? own : named
  if (matches.length !== 1) throw new Error(matches.length ? `${to} names several active reviews; use a review id` : `No active task or review for ${to} under this coordinator. Check workflow_task_status before sending again. Do not wait for a reply.`)
  if (actor.role === "reviewer" && matches[0].id === actor.reviewID) throw new Error(`${to} cannot message itself`)
  // Review task identity is for the timeline, not a coder wake destination.
  return { mailbox: matches[0].id, reviewTaskID: matches[0].taskID }
}

// A detached reviewer has mail only while its review is its task's active review; it then
// speaks for that task's coordinator and coder. Everyone else passes through unchanged.
async function scoped(store, actor) {
  mailbox(actor)
  if (actor.role !== "reviewer") return actor
  const review = await store.records("reviews").read(`${actor.reviewID}.json`)
  const task = review ? await store.task(review.taskID).catch(() => undefined) : undefined
  if (!task || task.reviewID !== actor.reviewID || task.state !== "reviewing" || review.sessionID !== actor.sessionID)
    throw new Error(`Review ${actor.reviewID} is not an active review; its reviewer has no team mail`)
  return { ...actor, taskID: task.id, coordinatorSessionID: task.coordinator.sessionID }
}

// The newest message number. Messages are published before the counter advances, so
// ids are contiguous: the counter, plus any tail a crash published before advancing it.
// The message the counter names must exist, so a damaged counter is caught by one read
// instead of a scan, and no operation ever extends it.
async function highWater(box, owner) {
  let high = (await mailState(box)).next - 1
  if (high > 0) {
    const record = await box.read(`${messageID(high)}.json`)
    if (!record) throw new Error(`Damaged team mail: message ${messageID(high)} is missing`)
    checkedMessage(record, messageID(high), owner)
  }
  for (let probe = 0; high < LAST; probe++) {
    const record = await box.read(`${messageID(high + 1)}.json`)
    if (!record) break
    if (probe >= TAIL) throw new Error("Damaged team mail: the message tail beyond the counter is too long")
    checkedMessage(record, messageID(high + 1), owner)
    high++
  }
  return high
}

// At most count messages after the given number; a missing id below the high-water
// mark is damage, never a gap to skip, so a runaway counter fails at once.
async function messagesAfter(box, owner, after, count, high) {
  const found = []
  for (let current = after + 1; current <= Math.min(after + count, high); current++) {
    const record = await box.read(`${messageID(current)}.json`)
    if (!record) throw new Error(`Damaged team mail: message ${messageID(current)} is missing`)
    found.push(checkedMessage(record, messageID(current), owner))
  }
  return found
}

function summary(total, sample, kind) {
  const noun = total === 1 ? "message" : "messages"
  return total > sample.length ? `${total} ${kind} ${noun} (first ${sample.length} from ${senders(sample)})` : `${total} ${kind} ${noun} from ${senders(sample)}`
}

function number(id) {
  return id === null ? 0 : Number(id)
}

// Damaged mail state stops the operation; it never reads as "no mail" or gets replaced.
async function mailCursor(box, high) {
  const cursor = await box.read("cursor.json") ?? { read: null, notified: null }
  const valid = Object.keys(cursor).length === 2 && ["read", "notified"].every((key) => cursor[key] === null || (typeof cursor[key] === "string" && ID.test(cursor[key]) && Number(cursor[key]) <= high))
  if (!valid) throw new Error("Damaged team mail cursor; repair or remove it before reading mail")
  return cursor
}

async function mailState(box) {
  const state = await box.read("state.json") ?? { version: 1, next: 1 }
  if (state.version !== 1 || !Number.isSafeInteger(state.next) || state.next < 1 || state.next > LAST + 1) throw new Error("Damaged team mail counter; repair or remove it before sending mail")
  return state
}

async function frozenText(records, key) {
  const frozen = await records.read(`${key}.json`)
  if (frozen === undefined) return undefined
  if (frozen.text !== null && typeof frozen.text !== "string") throw new Error(`Damaged frozen team mail note ${key}`)
  return frozen.text
}

function checkedMessage(record, id, owner) {
  const from = record.from ?? {}
  const sender = from.role === "coordinator" ? typeof from.sessionID === "string"
    : ["coder", "reviewer"].includes(from.role) && typeof from.agent === "string" && typeof from.taskID === "string" && typeof from.sessionID === "string"
      && (from.role === "coder" || typeof from.reviewID === "string")
  if (record.version !== 1 || record.id !== id || record.to !== owner || !sender || typeof record.body !== "string"
    || Buffer.byteLength(record.body) > LIMIT || typeof record.urgent !== "boolean" || typeof record.at !== "string"
    || record.intent !== undefined && !INTENTS.includes(record.intent) || record.re !== undefined && typeof record.re !== "string"
    || record.by !== undefined && (record.by !== "user" || from.role !== "coordinator"))
    throw new Error(`Damaged team mail message ${id}`)
  return record
}

function messageID(number) {
  return String(number).padStart(12, "0")
}

// The coordinator, its coders and detached reviewers have mailboxes; legacy root
// reviewers (no review id) never gain mail authority.
function mailbox(actor) {
  if (actor?.role === "coordinator") return `coordinator-${actor.sessionID}`
  if (actor?.role === "coder") return actor.taskID
  if (actor?.role === "reviewer" && actor.reviewID) return actor.reviewID
  throw new Error("Team mail is for the coordinator, its coders and active reviewers")
}

function sender(actor) {
  if (actor.role === "coordinator") return { role: "coordinator", sessionID: actor.sessionID }
  if (actor.role === "reviewer") return { role: "reviewer", agent: actor.agent, reviewID: actor.reviewID, taskID: actor.taskID, sessionID: actor.sessionID }
  return { role: "coder", agent: actor.agent, taskID: actor.taskID, sessionID: actor.sessionID }
}

function label(from) {
  return from.role === "coordinator" ? "the coordinator" : from.agent
}

function senders(items) {
  return [...new Set(items.map((item) => item.by === "user" ? "the user" : shownFrom(item).role === "nurelcode" ? "NurelCode" : shownFrom(item).role === "coordinator" ? "coordinator" : shownFrom(item).agent))].join(", ")
}

// A message's body as its reader sees it: the user's words marked as theirs from the by field, and
// in an agent's words any such mark neutralised (src/user-words.js).
function shownBody(record) {
  return record.by === "user" ? fromUser(record.body) : agentWords(record.body)
}

// The sender a message is read as. NurelCode's own notices reach a main session's mailbox as its
// coordinator mailing itself, which no agent can do (resolve refuses it): they are read as from
// NurelCode, never from main. Mail main sends a coder or reviewer stays the coordinator's.
function shownFrom(record) {
  return record.from.role === "coordinator" && record.to.startsWith("coordinator-") ? { role: "nurelcode" } : record.from
}

function newest(a, b) {
  if (a === null || a === undefined) return b ?? null
  if (b === null || b === undefined) return a
  return a > b ? a : b
}

// What an assignment says about the rest of the team: who works on what now, so a coder messages
// the coder that owns an interface or a path it needs instead of going through main, and a reviewer
// knows the coder it reviews by name. Frozen with the admission, like the task's paths; peers who
// start later are announced by rosterNotice.
export async function teamNote(store, actor) {
  const member = await scoped(store, actor)
  const reviewed = member.role === "reviewer" ? await store.task(member.taskID) : undefined
  const peers = await teamPeers(store, member)
  await store.withStoreLock(() => markSeen(store, member, peers))
  if (!reviewed && !peers.length) return undefined
  const lines = peers.slice(0, 12).map(peerLine)
  return `[Team now] ${reviewed ? `You review ${reviewed.agent}'s work; message it as ${reviewed.agent}. ${peers.length ? "Also at work: " : ""}` : ""}${lines.join(" · ")}${peers.length > 12 ? ` · and ${peers.length - 12} more` : ""}${peers.length ? `. Message one of them with workflow_message (to: its name) when ${reviewed ? "this candidate meets its work" : "your work meets theirs"}.` : ""}`
}

// Coders who started after this coder's assignment, announced once each with its next tool result.
// Frozen per tool call like mail notices, so a retried call keeps its announcement. Most calls find
// nobody new and skip the store lock; such a call, retried, can still gain an announcement.
export async function rosterNotice(store, actor, callID) {
  const notices = store.records(`mail/${mailbox(actor)}/roster-notices`)
  const frozen = callID ? await frozenText(notices, callID) : undefined
  if (frozen !== undefined) return frozen ?? undefined
  if (!(await unseenPeers(store, actor)).length) return undefined
  return store.withStoreLock(async () => {
    const again = callID ? await frozenText(notices, callID) : undefined
    if (again !== undefined) return again ?? undefined
    const fresh = await unseenPeers(store, actor)
    await markSeen(store, actor, fresh)
    if (!fresh.length) return undefined
    const text = `[Team now: ${fresh.slice(0, 12).map(peerLine).join(" · ")}${fresh.length > 12 ? ` · and ${fresh.length - 12} more` : ""} started. Message one of them with workflow_message (to: its name) when your work meets theirs.]`
    if (callID) await notices.publish(`${callID}.json`, { text })
    return text
  })
}

async function unseenPeers(store, actor) {
  const seen = await seenPeers(store, actor)
  return (await teamPeers(store, actor)).filter((task) => !seen.includes(task.id))
}

// The other active tasks of the member's own coordinator: the only ones its mail can reach.
async function teamPeers(store, member) {
  return (await store.tasks({ activeOnly: true })).filter((task) => task.id !== member.taskID && !ENDED.has(task.state)
    && task.coordinator.sessionID === member.coordinatorSessionID)
}

function peerLine(task) {
  const paths = taskPaths(task)
  return `${task.agent}: "${task.title.slice(0, 80)}" (${task.state}${paths?.length ? `; paths ${paths.slice(0, 4).join(", ")}` : ""})`
}

async function seenPeers(store, actor) {
  const roster = await store.records(`mail/${mailbox(actor)}`).read("roster.json")
  return Array.isArray(roster?.seen) ? roster.seen : []
}

// Caller holds the store lock.
async function markSeen(store, actor, tasks) {
  const seen = await seenPeers(store, actor)
  const added = tasks.map((task) => task.id).filter((id) => !seen.includes(id))
  if (added.length) await store.records(`mail/${mailbox(actor)}`).write("roster.json", { version: 1, seen: [...seen, ...added] })
}
