import timers from "node:timers/promises"
import { cachedConnect, documentKey, modelServes, readConnect } from "./nurel-connect.js"
import { onConnectChanged } from "./nurel-leases.js"
import { cannotConnect, connectionCode, gatewayOutage } from "./gateway-outage.js"
import { transcript } from "./engine/index.js"

// When the model behind a nurel gateway fails an agent's turn (its answer broke off, the engine that
// had the request failed, the gateway could not take it, or cannot say whether a model got it), the
// turn is not lost and nobody is asked to send anything again: NurelCode waits for the model and
// continues the turn, as the team resumes a stalled one. A coder's admitted input is prompted again
// (src/team-broker.js), so the coder goes on from its last step; main's turn and a chat agent's get a
// synthetic continue (src/cut-off-plugin.js), whose request waits for the model where Esc still
// reaches it (the team transport's hold, src/team-plugin.js); reviewers, council members and
// background agents go on the same way in their own runners.
//
// Why redoing the request is safe: the model acts only through tool calls, and the runtime runs those
// only once a call reached it whole; a failure answered before any of the reply streamed ran nothing,
// and a reply that broke off ran only the calls it had finished streaming (src/nurel-leases.js has the
// evidence). The runtime leaves the failed reply out of every later request, so its reasoning
// is never sent again, however long it grew; the calls it did run are named to the model in the
// continued turn's next request (hiddenCalls, noteHiddenCalls), lest it run them twice.
//
// A reply that stalled (it sent no output mid-reply for its bound, src/reply-lifetime.js) is tried once
// more as it was: a stall can be the server's passing trouble. One that stalls again at the same point
// (the same tool call begun, its answer, or its thinking) would only stall there once more, holding the
// server meanwhile, so its next try is no blind one: it carries advice for that point (stallAdvice), to
// write a large call's content in smaller parts or another way. The turn still goes on.
//
// The wait grows from OUTAGE.firstMs to OUTAGE.maxMs between tries, for as long as the model stays
// down: no number of tries and no clock ends it. It ends sooner once the gateway's connect document
// shows the model serving again. A try never goes to a gateway that cannot be reached at all (its
// connect document's read finds no connection): it waits, and the document is read again every
// OUTAGE.firstMs, so the turn goes on within seconds of the gateway's return and adds no failed reply
// meanwhile. A wait is this process's, per session; a library, not a plugin.

/**
 * The outage settings, in one place: the wait before a failed turn's first continue, the longest wait
 * between tries (each try that fails in a row doubles the wait up to it), and how long a model may fail
 * the coders waiting on it before main hears of it, once (src/team-watch.js noteLongOutage).
 */
export const OUTAGE = Object.freeze({ firstMs: 5000, maxMs: 60000, noticeMs: 5 * 60000, quietMs: 10 * 60000, refusals: 3 })
// How often a wait looks at the connect document this process holds, and at its stop().
const LOOK_MS = 1000
// The codes of a kept connection the other side closed, met at its next use.
const RESET = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"])
// Sessions remembered at most; the oldest wait goes first.
const SESSIONS = 512

// The sessions whose turn an outage ended, by session: the model they wait for, when it began failing
// them, how many tries failed in a row, when the next may go, and what the connect document said.
const waits = new Map()
// The line each continued session's next request carries, naming calls of its lost replies that ran,
// and the advice it carries after a stall repeated at the same point.
const notes = new Map()
const advice = new Map()
// When each model failing a waiting session began failing, by registry reference: one outage lasts
// while any session waits on the model.
const starts = new Map()
// The connect reads gateway events (connect.changed) started, by event, then by gateway and key
// (documentKey): one read per event and key, however many sessions wait; a later event reads afresh.
const eventReads = new WeakMap()

/**
 * The synthetic continue main or a chat agent gets once an outage ended its reply. Its model reads it
 * only when the continue's request goes, after the wait.
 */
export const OUTAGE_CONTINUE = "[NurelCode] Your last reply was lost while the model was answering. NurelCode waited before trying again; go on from the conversation as it stands."

// A persisted synthetic continue from before direct providers shared this recovery still gets reused.
export const isOutageContinue = (text) => text === OUTAGE_CONTINUE || text === "[NurelCode] Your last reply was lost: the model behind the nurel gateway failed while answering. NurelCode waited until it served again; go on from the conversation as it stands."

/**
 * The gateway failure an agent's reply ended on: { kind, code } (src/gateway-outage.js gatewayOutage),
 * or undefined for a reply that did not end on one (a watchdog or repetition stop, an abort, a cut-off).
 * @param {object | undefined} info a stored assistant message's info
 */
export function replyOutage(info) {
  if (transcript.failure(info)?.kind === "aborted") return
  return gatewayOutage(transcript.errorMessage(info))
}

/**
 * What a wait for a model needs, from its registry reference and its provider as the registry has it:
 * { reference, provider (baseURL and key variable, for a nurel gateway), upstream (the id the gateway
 * knows: an alias, or @role), name (the model the views name: the alias serving a role, else the id) }.
 */
export function outageModel(reference, provider) {
  const alias = reference.slice(reference.indexOf("/") + 1)
  const model = provider?.models?.[alias]
  return { reference, provider: provider?.kind === "nurel" ? { baseURL: provider.baseURL, apiKeyEnv: provider.apiKeyEnv } : undefined,
    upstream: model?.id ?? alias, name: model?.gateway?.serves ?? model?.id ?? alias }
}

/**
 * Notes that an outage ended a session's turn: model as outageModel gives it, outage as replyOutage
 * gives it, who: { agent, taskID, title, coordinator } for the views and main's note, and continued
 * when NurelCode's own continue is the turn's next try (the user's typing may replace it). The next try
 * waits OUTAGE.firstMs, doubling with each try that fails in a row, up to OUTAGE.maxMs. A stall at the
 * point the try before stalled at too is repeated: the next try carries stallAdvice (takeOutageNote).
 * Returns the wait.
 */
export function outageFailed(sessionID, model, outage, who = {}, env = process.env, now = Date.now()) {
  const previous = waits.get(sessionID)
  const same = previous?.model.reference === model.reference
  const repeated = same && outage.code === "output_stall" && previous.outage.code === "output_stall" && previous.outage.point === outage.point
  if (repeated) advice.set(sessionID, stallAdvice(model.name, outage.point))
  if (advice.size > SESSIONS) advice.delete(advice.keys().next().value)
  const tries = same ? previous.tries + 1 : 1
  const doc = model.provider ? cachedConnect(model.provider, env)?.doc : undefined
  if (!starts.has(model.reference)) starts.set(model.reference, now)
  // Refused that many times in a row with no engine seeing it, the same request would only be refused
  // again (a megabyte body each minute, say, that only an offline engine can take): it waits for the
  // gateway's models to change (stateSignature) instead, with a try now and then as a safety.
  const refused = outage.kind === "refused" && tries >= OUTAGE.refusals
  const wait = { ...who, sessionID, model, outage, tries, repeated, since: same ? previous.since : now, failedAt: now,
    next: now + (refused ? OUTAGE.quietMs : Math.min(OUTAGE.maxMs, OUTAGE.firstMs * 2 ** (tries - 1))),
    ...refused && doc ? { signature: stateSignature(doc) } : {},
    // An early end needs the document to change after the failure: one that still shows the model
    // serving (the gateway has not noticed yet) is no sign it is back.
    down: same ? previous.down : doc ? !modelServes(doc, model.upstream) : false, rev: same ? previous.rev : doc?.rev }
  waits.delete(sessionID)
  waits.set(sessionID, wait)
  if (waits.size > SESSIONS) outageCleared(waits.keys().next().value)
  // A session that now waits on another model leaves the old one's outage once nothing else waits on it.
  if (previous && !same && !waitingOn(previous.model.reference).length) starts.delete(previous.model.reference)
  return wait
}

/** A session's turn got past the outage (a reply that did not end on one), or stopped waiting. */
export function outageCleared(sessionID) {
  const wait = waits.get(sessionID)
  waits.delete(sessionID)
  notes.delete(sessionID)
  advice.delete(sessionID)
  if (wait && !waitingOn(wait.model.reference).length) starts.delete(wait.model.reference)
}

/** When a model (its registry reference) began failing the sessions waiting on it, or undefined. */
export function outageSince(reference) {
  return starts.get(reference)
}

/** A session's wait, or undefined. */
export function outageWait(sessionID) {
  return waits.get(sessionID)
}

/**
 * The user's own message takes a session's next try over from NurelCode's continue: it waits for the
 * model the same way, and their typing no longer ends the wait.
 */
export function handOver(sessionID) {
  const wait = waits.get(sessionID)
  if (wait) wait.continued = false
}

/** The waits on a model (its registry reference), oldest first. */
export function waitingOn(reference) {
  return [...waits.values()].filter((wait) => wait.model.reference === reference).toSorted((a, b) => a.since - b.since)
}

/**
 * Waits until a session's next try may go: until the time its wait gives, or sooner once the connect
 * document shows its model serving again after it showed it down or after the document changed (the
 * gateway's events bring a fresh one). Once that time comes, a nurel gateway's document is read again,
 * and while no connection to the gateway opens the try waits on, reading it every OUTAGE.firstMs.
 * A try already due when the hold begins is held the same way while no connection opens. Resolves at
 * once only for a session with no wait, or for a request to another model (model: its registry
 * reference) than the one the wait is for. signal ends it with its reason; stop(), asked every second,
 * ends it early when it resolves true (a team pause, a draft).
 * Resolves how it ended: "due", "serving", "stopped", or undefined when nothing was pending.
 * @param {string | undefined} sessionID
 * @param {{ signal?: AbortSignal, stop?: () => boolean | Promise<boolean>, onWait?: () => Promise<void>, model?: string, env?: Record<string, string | undefined> }} options
 */
export async function waitForModel(sessionID, { signal, stop, onWait, model, env = process.env } = {}) {
  const wait = sessionID ? waits.get(sessionID) : undefined
  if (!wait || model && wait.model.reference !== model) return
  const provider = wait.model.provider
  // A read that finds no connection leaves the document this process holds standing, which then says
  // nothing about the model until a read gets through again; any other outcome ends that. A connection
  // kept from before the gateway went away is reset at its first use, which says nothing yet: the read
  // goes once more, on a fresh connection.
  const load = (signal, again = true) => readConnect(provider, env, undefined, { signal }).catch((error) => {
    if (again && !signal?.aborted && RESET.has(connectionCode(error))) return load(signal, false)
    throw error
  })
  const read = (reading, current = signal) => provider ? (reading ?? load(current)).then(() => { wait.unreachable = false }, (error) => {
    if (!current?.aborted) wait.unreachable = cannotConnect(error)
  }) : undefined
  const refresh = () => provider ? readUntilStopped((current) => read(load(current), current), stop, signal) : undefined
  // The sessions an event reaches share its read for their key, which no one wait's signal ends.
  const unsubscribe = provider ? onConnectChanged(provider, (event) => {
    const reads = eventReads.get(event) ?? eventReads.set(event, new Map()).get(event)
    const key = documentKey(provider, env)
    if (!reads.has(key)) reads.set(key, load())
    void read(reads.get(key))
  }, env) : () => {}
  try {
    // A hold that begins once the try is already due (a hold before it took that long) reads the
    // gateway here and goes by this read alone, as a wait reaching its time does by the read then.
    if (await refresh()) return "stopped"
    let nextCheck = 0
    for (;;) {
      const waited = Date.now() < wait.next
      while (Date.now() < wait.next) {
        signal?.throwIfAborted()
        if (serving(wait, provider, env)) {
          // The next try may go now, for every hold this request still passes.
          wait.next = Date.now()
          return "serving"
        }
        if (await stop?.()) return "stopped"
        // Unlike stop (which may race a metadata read), a review handoff must
        // finish under the caller's claim before another prompt can go out.
        if (onWait && Date.now() >= nextCheck) {
          await onWait()
          nextCheck = Date.now() + OUTAGE.firstMs
        }
        await timers.setTimeout(Math.max(1, Math.min(LOOK_MS, wait.next - Date.now())), undefined, { signal }).catch((error) => {
          signal?.throwIfAborted()
          throw error
        })
      }
      if (waited && await refresh()) return "stopped"
      signal?.throwIfAborted()
      if (!wait.unreachable) {
        if (onWait && !serving(wait, provider, env)) await onWait()
        return "due"
      }
      wait.next = Date.now() + OUTAGE.firstMs
    }
  } finally {
    unsubscribe()
  }
}

// A slow metadata read must not hide a draft or team pause until HTTP times out. Only this wait's
// read is cancelled here; event-triggered refreshes remain shared with the other waiting sessions.
async function readUntilStopped(read, stop, signal) {
  if (!stop) {
    await read(signal)
    return false
  }
  const controller = new AbortController()
  const current = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const pending = read(current).then(() => false)
  const checking = (async () => {
    for (;;) {
      current.throwIfAborted()
      if (await stop()) return true
      current.throwIfAborted()
      await timers.setTimeout(LOOK_MS, undefined, { signal: current })
    }
  })()
  try {
    const stopped = await Promise.race([pending, checking]).catch((error) => {
      signal?.throwIfAborted()
      throw error
    })
    signal?.throwIfAborted()
    return stopped
  } finally {
    controller.abort()
    // The caller's stop check may still be reading storage and has no cancellation contract. Its
    // late result is handled by the race; join only this wait's abortable HTTP request.
    await pending.catch(() => {})
  }
}

// Whether the connect document this process holds shows a waiting model back: serving after it showed
// it down, or serving in a document newer than the one at the failure, read since the gateway was
// last found unreachable.
function serving(wait, provider, env) {
  const doc = provider ? cachedConnect(provider, env)?.doc : undefined
  if (!doc || wait.unreachable) return false
  // A wait the gateway refused alike ends when one of its models comes or goes, whatever this one shows.
  if (wait.signature !== undefined && stateSignature(doc) !== wait.signature) return true
  if (!modelServes(doc, wait.model.upstream)) {
    wait.down = true
    return false
  }
  return wait.down || wait.rev !== undefined && doc.rev !== wait.rev
}

// What a gateway can take, by its connect document: each model's alias and whether it is up (ready
// or busy alike, which come and go many times a minute), loading, on standby or offline, and the roles.
function stateSignature(doc) {
  return JSON.stringify([doc.models.map((model) => `${model.alias}:${["ready", "busy"].includes(model.state) ? "up" : model.state}`), doc.roles])
}

/**
 * The tool calls the runtime ran in replies an outage ended, which it leaves out of what the model
 * reads next: those of the failed replies after the last reply the model does read, from a session's
 * messages ({ info, parts }, oldest first), each in a few words ("edit src/app.js").
 */
export function hiddenCalls(messages) {
  const lost = []
  for (const message of messages.toReversed()) {
    if (message.info.role === "user") {
      if (message.parts?.every((part) => part.synthetic === true)) continue
      break
    }
    if (transcript.replayed(message)) break
    if (replyOutage(message.info)) lost.unshift(...(message.parts ?? []).filter(transcript.ranCall).map((part) => callWords(part)))
  }
  return lost
}

/**
 * Has a continued session's next request tell its model which calls of the lost replies ran (calls as
 * hiddenCalls gives them); nothing for none. src/generation-runtime.js adds the line (takeOutageNote).
 */
export function noteHiddenCalls(sessionID, calls) {
  if (!calls.length) return notes.delete(sessionID)
  notes.delete(sessionID)
  notes.set(sessionID, `[NurelCode] The model failed while answering, so your last reply was lost, but before it broke off these tool calls had already run: ${calls.slice(0, 20).join("; ")}${calls.length > 20 ? `; and ${calls.length - 20} more` : ""}. Check what they did before running any of them again.`)
  if (notes.size > SESSIONS) notes.delete(notes.keys().next().value)
}

/**
 * The words a session's next request carries after its replies stalled twice in a row at one point
 * (point as src/gateway-outage.js gatewayOutage gives it; name, the model): what happened and what to
 * do instead, so the turn goes on another way.
 */
export function stallAdvice(name, point = "thinking") {
  const call = point === "writing a tool call" ? "tool" : /^writing a call to (.+)$/.exec(point)?.[1]
  const instead = call ? `That call is too large to come through: do not send it again as it was. Write its content in smaller parts (several smaller ${call} or edit calls of at most a few hundred lines each), or another way.`
    : point === "writing its answer" ? "Give the answer in shorter parts, or write long content to files in small parts." : "Think briefly, then act in small steps."
  return `[NurelCode] ${name} stopped sending output mid-reply twice in a row while ${point}, and NurelCode stopped both replies. ${instead}`
}

/** The lines a session's next request carries (noteHiddenCalls, a repeated stall's advice), taken once. */
export function takeOutageNote(sessionID) {
  const note = [notes.get(sessionID), advice.get(sessionID)].filter(Boolean).join("\n\n")
  notes.delete(sessionID)
  advice.delete(sessionID)
  return note || undefined
}

function callWords(part) {
  const subject = transcript.callSubject(part.tool, part.state?.input)
  return subject ? `${part.tool} ${subject.replace(/\s+/g, " ").slice(0, 120)}` : part.tool
}
