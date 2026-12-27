import { randomUUID } from "node:crypto"
import { access, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { loadGoal, assessGoal, goalSnapshot } from "./goal.js"
import { alive, anchorOf, HOST, possibleOwners, processMark, setAsideRecord, withLock } from "./lock.js"
import { reviewReminder } from "./review-reminder.js"
import { withoutStepLimitEcho } from "./step-limit.js"
import { userWaiting } from "./user-waiting.js"
import { sessionInfo, sessionStates, transcript } from "./engine/index.js"
import { OUTAGE_CONTINUE, hiddenCalls, noteHiddenCalls, outageCleared, outageFailed, outageModel, replyOutage } from "./model-outage.js"
import { extendTimer } from "./reply-lifetime.js"
import { withTimeout } from "./timeout-signal.js"

// A finished background task's result as main reads it: a short header, then the findings as the agent
// wrote them. As JSON their line breaks reached the model escaped, which small models read badly.
// Any other result (running, cancelled) stays a short JSON record.
const RESULT = /^\[Background task (\S+) by ([\w-]+): (\w+)((?:, [\w ]+)*)\]\n\n/

function resultText(result) {
  if (result.status !== "done") return JSON.stringify(result)
  const marks = [...result.resumed ? ["resumed after a restart"] : [], ...result.recovered ? ["recovered from its stored session"] : []]
  return `[Background task ${result.task_id} by ${result.agent}: done${marks.map((mark) => `, ${mark}`).join("")}]\n\n${result.findings}`
}

/**
 * A workflow_agent_result's output as the record it reports: { task_id, agent, status, findings,
 * resumed?, recovered? } for a finished task's text, the JSON record for any other; undefined for
 * neither (an error, a runtime's truncation of the header).
 */
export function agentResult(text) {
  const header = RESULT.exec(text ?? "")
  if (header) return { task_id: header[1], agent: header[2], status: header[3], findings: text.slice(header[0].length),
    ...header[4].includes("resumed after a restart") ? { resumed: true } : {}, ...header[4].includes("recovered from its stored session") ? { recovered: true } : {} }
  try { return JSON.parse(text) } catch { return undefined }
}

// The runtime's instruction after a user's @agent mention, naming the agent.
const MENTION = /\bcall the task tool with subagent: ([\w-]+)/
const FINALIZE = "Your previous reply ended before a final answer (it reached the output limit or stopped early). Do not explore further or call tools. Using only the evidence already gathered in this conversation, write your final findings now: verdict first, then the most important findings with file:line evidence, then what you could not verify. Be concise."
const RESUME = "Your review was interrupted before it finished (for example by a harness restart), and files may have changed since. Continue it from the evidence already gathered in this conversation: reuse results that are still current, re-read any file you will cite that may have changed, gather only what is still missing, then write your final findings: verdict first, then the most important findings with file:line evidence, then what you could not verify."

// Every child's anchor this process holds open (backgroundTools hold), until its job lets it go: one
// whose job never settles stays open for as long as the process runs, as the anchor promises, even
// once nothing else refers to it. Left to the garbage collector it would close early, and Node refuses
// a handle closed that way.
const anchored = new Set()

// Native child sessions retain the runtime's read tools, permissions and transcript.
// Returning before session.prompt resolves lets the parent run independently.
export function backgroundTools(input, options) {
  const jobs = new Map()
  // Native 1.4.3 replaces custom-tool metadata at completion. Keep recovered
  // collection outcomes until tool.execute.after can persist them, even when
  // native output truncation makes JSON unparseable. A reported local error is
  // also not collectable again here (ran forbids resuming it until restart).
  const collections = new Map()
  // Children this process has run; one that ended here is never resumed here.
  const ran = new Set()
  // The agent of each session's latest user message: only the coordinator runs background agents.
  const speakers = new Map()
  // The longest a collector waits in one call.
  const patience = options.waitMs ?? 120000
  const agents = options.agents
  const key = (agent) => `${agents[agent].destination.replace(/\/$/, "")}/${agents[agent].slot ?? agent}`
  // A reply confirms completion; a failed request, timeout or abort acknowledgement does not.
  // Keep an unconfirmed child's slot and runner claim until the runtime reports it idle.
  const holder = (agent) => [...jobs.values()].find((job) => job.key === key(agent) && (job.status === "running" || job.settled === false))
  const blocking = async (agent) => {
    const job = holder(agent)
    if (job && job.status !== "running" && job.settled === false) {
      const status = await sessionStates(input.client, [job.id], { directory: input.directory }).catch(() => undefined)
      if (status?.[job.id] === "idle") await settle(job)
    }
    return holder(agent)
  }
  const busy = (job) => job.status === "running"
    ? "A background agent already uses this destination/slot. Collect or cancel it before starting another."
    : "A background agent already uses this destination/slot: its previous child has not confirmed stopping, so the server may still be generating. Wait, then retry."
  const owned = (id, context) => {
    const job = jobs.get(id)
    if (!job || job.parent !== context.sessionID) throw new Error("Unknown background task for this session")
    return job
  }
  // After a restart this process has no handle for a child it started, but the runtime keeps
  // the child session: collect its stored answer instead of re-running the review.
  const orphan = async (id, context) => {
    const session = await sessionInfo(input.client, id, { directory: input.directory }).catch((error) => {
      if (["not_found", "invalid_input"].includes(error.code)) return undefined
      throw new Error(`Could not read background task ${id}'s stored session; retry workflow_agent_result later.`)
    })
    if (!session || session.parentID !== context.sessionID) throw new Error("Unknown background task for this session")
  }
  // A claim names the process running a child. Session status and abort are per process in
  // runtime 1.4.3, so another process's running child looks idle here; the claim is what
  // tells a child whose runner is gone from one still running elsewhere. A child that ended
  // deliberately (done, cancelled, timed out, no answer) keeps its claim, marked ended, so no
  // process resumes it; one stopped from outside (such as by its process exiting) loses it.
  const claims = options.workspace ? path.join(options.workspace, ".nurel", "background") : undefined
  // A missing record is no record; one that cannot be read names no one, so it never proves a runner
  // gone (unreadable: why, which unrecorded judges).
  const claimed = (id) => readFile(path.join(claims, `${id}.json`), "utf8").then(
    (text) => Promise.resolve().then(() => JSON.parse(text)).then((record) => Number.isSafeInteger(record?.pid) && record.pid > 0 ? record : { unreadable: "it names no runner" }, () => ({ unreadable: "it is not whole" })),
    (error) => error.code === "ENOENT" ? undefined : { unreadable: `it cannot be read (${error.message})` })
  // The anchor of each child this process runs (src/lock.js anchorOf), open from just before its
  // record names this process until its job settles, so another process can ask the system who runs
  // it whatever its record says. One that cannot be opened costs only that.
  const anchors = new Map()
  const hold = (id) => {
    if (claims && !anchors.has(id)) anchors.set(id, mkdir(claims, { recursive: true }).then(() => open(anchorOf(path.join(claims, `${id}.json`)), "a", 0o600))
      .then((anchor) => { anchored.add(anchor); return anchor }, () => undefined))
    return anchors.get(id)
  }
  const letGo = async (id) => {
    const anchor = await anchors.get(id)
    anchors.delete(id)
    anchored.delete(anchor)
    await anchor?.close().catch(() => {})
  }
  // A record that cannot be read may still be a live runner's. Who could run the child is looked at
  // again each second for up to five seconds while anyone could (src/lock.js possibleOwners): while
  // someone could, the collect is refused naming them; once nobody can, the record is set aside into
  // .nurel/background/damaged, its bytes kept and the team told, and the child has no record.
  const unrecorded = async (id, unreadable) => {
    const record = path.join(claims, `${id}.json`)
    const owners = await runners(record)
    if (owners.length) throw new Error(`Background task ${id} has an unreadable runner record (${record}: ${unreadable}), and ${owners.join(", ")} may still be running it: `
      + "collect it there, or collect it again here once that has exited, when the record is set aside by itself.")
    const team = path.join(options.workspace, ".nurel", "team")
    await setAsideRecord(record, path.join(claims, "damaged"), { team: await access(path.join(team, "manifest.json")).then(() => team, () => undefined), root: options.workspace,
      note: (kept) => `Set aside background task ${id}'s runner record, which could not be judged (${unreadable}) while no NurelCode process could be running it; its bytes are kept as ${kept}` })
  }
  const runners = async (record, tries = 0) => {
    const owners = await possibleOwners({ anchor: anchorOf(record), record, holds: "which holds the review" }).catch((error) => [`a process NurelCode could not look for (${error.message})`])
    if (!owners.length || tries >= 4) return owners
    await timers.setTimeout(1000)
    return runners(record, tries + 1)
  }
  const write = async (id, record) => {
    await mkdir(claims, { recursive: true })
    const temporary = path.join(claims, `${id}.${randomUUID()}.tmp`)
    await writeFile(temporary, JSON.stringify(record))
    await rename(temporary, path.join(claims, `${id}.json`))
  }
  // The claim names this process beyond its pid (processMark), so a later process that took the pid
  // (after a restart, the pids start over) is never read as its runner.
  const claim = (id, ended) => write(id, { pid: process.pid, host: HOST, ...processMark(), ...(ended ? { ended } : {}) })
  const unclaim = async (id) => {
    if (claims && (await claimed(id))?.pid === process.pid) await rm(path.join(claims, `${id}.json`), { force: true })
  }
  const settle = async (job) => {
    job.settled = true
    if (!job.ended) await unclaim(job.id).catch(() => {})
    await letGo(job.id)
  }
  // Collectors wait for job.concluded, so the end is on disk before anyone learns of it
  // (the process may exit right after a collect).
  const conclude = (job, ended) => {
    job.ended = ended
    job.concluded = claims ? claim(job.id, ended).catch(() => {}) : undefined
    return job.concluded
  }
  // Runs a prompt in a child as this process's job: it holds the slot until it settles, honours
  // the timeout and cancel, and asks once for a tool-free write-up when a reply has no findings.
  const run = (job, text, directory, finalizing) => {
    const selected = agents[job.agent]
    const split = selected.model.indexOf("/")
    const stopped = Promise.withResolvers()
    job.stop = stopped.resolve
    ran.add(job.id)
    // The job's time leaves out a healthy extend reply its gateway thinks through (src/reply-lifetime.js).
    const limit = new AbortController()
    void extendTimer(job.id, selected.timeoutMs, limit.signal).then((due) => {
      if (!due || job.status !== "running") return
      job.status = "error"
      job.error = "Background agent timed out; inspect its child session. Do not automatically repeat the task."
      void conclude(job, "timed out")
      job.stop()
      input.client.session.abort({ path: { id: job.id }, query: { directory: input.directory } }).catch(() => {})
    })
    const ask = async (text, tools) => {
      job.uncertain = true
      const response = await input.client.session.prompt({
        path: { id: job.id }, query: { directory },
        body: { agent: job.agent, model: { providerID: selected.model.slice(0, split), modelID: selected.model.slice(split + 1) }, ...(tools ? { tools } : {}), parts: [{ type: "text", text }] },
      })
      const info = response?.data?.info
      // A completed runtime record can omit finish; empty metadata leaves the outcome unknown.
      if (response?.error || response?.response?.status >= 400 || !info || typeof info !== "object" || Array.isArray(info) || !Array.isArray(response.data.parts)
        || !(typeof info.finish === "string" && info.finish.trim() || info.finish === undefined && transcript.isComplete(info)
          || typeof info.error?.name === "string" && info.error.name))
        throw new Error("Could not confirm the background agent's reply. Inspect its child session; do not automatically repeat the task.")
      const answer = info.summary ? "" : withoutStepLimitEcho(response.data.parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text).join("\n").trim())
      // A completed reply that omits finish and holds an answer stopped: it needs no write-up, and a write-up like it is the answer.
      const reply = { error: info.error, finish: info.finish ?? (transcript.isComplete(info) && answer && !info.error ? "stop" : undefined), message: response.data, text: answer }
      job.uncertain = false
      return reply
    }
    // A reply the model behind a nurel gateway failed (src/model-outage.js) is asked to go on, for as
    // long as the job runs: the request waits for the model in the team transport, and is told which
    // calls of the lost reply ran. Resolves the first reply no outage ended.
    const outlast = async (reply, tools) => {
      const lost = []
      try {
        for (let current = reply; ; current = await ask(OUTAGE_CONTINUE, tools)) {
          const outage = current.message?.info ? replyOutage(current.message.info) : undefined
          if (!outage || job.status !== "running") return current
          lost.push(...hiddenCalls([current.message]))
          outageFailed(job.id, outageModel(selected.model), outage, { agent: job.agent })
          noteHiddenCalls(job.id, lost)
        }
      } finally {
        outageCleared(job.id)
      }
    }
    const execution = ask(text, finalizing ? { "*": false } : undefined).then((first) => outlast(first, finalizing ? { "*": false } : undefined)).then(async (first) => {
      if (job.status !== "running") return
      // A reviewer can spend its whole output budget reasoning and stop without findings.
      // Its child session still holds the evidence it gathered, so ask it once to write them up,
      // with its tools withdrawn (a session permission in the runtime) so it cannot explore again.
      const unfinished = finalizing || (!first.error && (first.finish !== "stop" || !first.text))
      const reply = unfinished && !finalizing ? await ask(FINALIZE, { "*": false }).then((written) => outlast(written, { "*": false })) : first
      if (job.status !== "running") return
      // Only a stop, or a write-up cut off at the output limit, is an answer; narration before another tool call is not.
      if (reply.error || !reply.text || (reply.finish !== "stop" && !(unfinished && reply.finish === "length"))) {
        job.status = "error"
        job.error = reply.error?.data?.message ?? reply.error?.name ?? (unfinished
          ? `${job.agent} stopped twice without a final answer (output limit or early stop). Its partial work is in child session ${job.id}; retry with a narrower prompt rather than repeating the same one.`
          : "Agent did not produce a complete final answer; inspect the child session. Do not automatically repeat the task.")
        if (!reply.error) await conclude(job, "no final answer")
        return
      }
      job.status = "done"
      job.text = reply.finish === "stop" ? reply.text : `${reply.text}\n\n[Truncated: ${job.agent} reached its output limit; these findings may be incomplete.]`
      await conclude(job, "done")
    }).catch((error) => {
      if (job.status !== "running") return
      job.status = "error"
      job.error = error.message
    })
    void execution.then(() => job.uncertain ? undefined : settle(job)).catch(() => {})
    job.promise = Promise.race([execution, stopped.promise]).then(() => job.concluded).finally(() => limit.abort())
  }
  const stored = async (id) => {
    const response = await Promise.resolve().then(() => input.client.session.messages({ path: { id }, query: { directory: input.directory, limit: 1 } })).catch(() => undefined)
    if (!Array.isArray(response?.data) || response.error) throw new Error(`Could not read background task ${id}'s stored session; retry workflow_agent_result later.`)
    return response.data.at(-1)
  }
  // After a restart, a child whose runner is gone resumes in its own session from the evidence
  // it gathered. Its runner is gone when the runtime stored an abort or a completed output-limit
  // stop, or when the process its claim names has exited. Claims change only under the task's
  // lock, so while one process runs a child every other process refuses it.
  const recover = async (id, context) => {
    await orphan(id, context)
    if (!claims || !/^[\w-]+$/.test(id)) return collect(id, context, await stored(id))
    await mkdir(claims, { recursive: true })
    return withLock(path.join(claims, `${id}.lock`), async () => {
      // Another collect in this process resumed it while this one waited for the lock.
      if (jobs.has(id)) return
      const last = await stored(id)
      if (finished(last)) return collect(id, context, last)
      const read = await claimed(id)
      const owner = read?.unreadable ? await unrecorded(id, read.unreadable) : read
      if (owner?.ended === "done" && answer(last)) {
        context.metadata({ title: `${last.info.agent}: collect findings`, metadata: { sessionId: id, background: true, agent: last.info.agent } })
        return { task_id: id, agent: last.info.agent, status: "done", findings: `${answer(last)}\n\n[Truncated: ${last.info.agent} reached its output limit; these findings may be incomplete.]`, recovered: true }
      }
      if (owner?.ended) throw new Error(`Background task ${id} already ended (${owner.ended}); its transcript is in that child session. Do not repeat it automatically.`)
      if (ran.has(id)) return collect(id, context, last)
      if (owner && owner.pid !== process.pid && alive(owner.pid, owner.host, owner)) throw new Error(`Background task ${id} is being run by another nurelcode process (pid ${owner.pid}); collect it there.`)
      const agent = last?.info.agent
      const finalizing = last?.info.role === "assistant" && Boolean(last.info.time?.completed) && (last.info.finish === "length" || (last.info.finish === "stop" && echoedLimit(last)))
      const stopped = finalizing || transcript.failure(last?.info)?.kind === "aborted"
      if (!last || !Object.hasOwn(agents, agent) || !(stopped || (owner && !last.info.error))) return collect(id, context, last)
      // Refuse before claiming: a dead runner's record is the only proof a killed review may resume.
      await blocking(agent)
      const refusal = () => context.abort.aborted
        ? "Collection was interrupted before the review resumed; collect it again to resume it."
        : holder(agent) ? busy(holder(agent)) : undefined
      if (refusal()) throw new Error(refusal())
      await hold(id)
      await claim(id).catch(async (error) => { await letGo(id); throw error })
      // A start may have reserved the slot while the claim was written; give the record back.
      const late = refusal()
      if (late) {
        await (owner ? write(id, owner) : unclaim(id)).finally(() => letGo(id))
        throw new Error(late)
      }
      const job = { key: key(agent), parent: context.sessionID, status: "running", agent, id, settled: false, resumed: true }
      jobs.set(id, job)
      run(job, finalizing ? FINALIZE : RESUME, context.directory ?? input.directory, finalizing)
    }, { timeoutMs: 10000 })
  }
  const collect = (id, context, last) => {
    const error = last?.info.role === "assistant" ? last.info.error : undefined
    if (error) throw new Error(`Background task ${id} failed: ${error.data?.message ?? error.name}. Its transcript is in that child session; do not automatically repeat the task.`)
    if (!finished(last))
      throw new Error(`Background task ${id} has not finished as far as its stored session shows. If another nurelcode process is still running it, collect it there; otherwise it was interrupted (for example by a restart), and its partial transcript is in that child session. Do not start a duplicate review while it may still be running elsewhere.`)
    context.metadata({ title: `${last.info.agent}: collect findings`, metadata: { sessionId: id, background: true, agent: last.info.agent } })
    return { task_id: id, agent: last.info.agent, status: "done", findings: answer(last), recovered: true }
  }
  const tools = {
    workflow_agent_start: {
      description: "Start a read-only native agent in the background. Continue independent work, then collect its findings before finishing. Never start a duplicate review.",
      async execute(args, context) {
        if (context.agent !== "nurel") throw new Error("Only the nurel coordinator can start background agents")
        if (context.abort.aborted) throw new Error("Parent tool call was cancelled")
        const selected = agents[args.agent]
        // Says which agents can run here and how to fix the setting, so main neither guesses again
        // nor silently falls back to a foreground run without telling the user why.
        if (!selected) throw new Error(`${args.agent} is not set up for background work. Background agents: ${Object.keys(agents).join(", ") || "none"}. Run one of those, use the task tool to run ${args.agent} in the foreground, or tell the user to turn on background for ${args.agent} in /agents (registry: background: true).`)
        if (typeof args.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 100000) throw new Error("A nonempty prompt of at most 100000 characters is required")
        // Verify an unsettled holder first; the check and reservation below then run without an await between them.
        await blocking(args.agent)
        const existing = holder(args.agent)
        if (existing) throw new Error(busy(existing))
        for (const [id, job] of jobs) if (job.collected && job.settled !== false) jobs.delete(id)
        if (jobs.size >= 64) throw new Error("Collect completed background tasks before starting more")
        // Reserve before the first await so simultaneous starts cannot race.
        const reservation = { key: key(args.agent), parent: context.sessionID, status: "running" }
        jobs.set(reservation, reservation)
        // Read the current parent list rather than relying on the model to copy
        // old checkboxes into its delegation. Bound it for large projects.
        const tasks = selected.includeTasks ? await withTimeout(8000, (signal) => input.client.session.todo({
          path: { id: context.sessionID }, query: { directory: context.directory ?? input.directory }, signal,
        }), context.abort).then((response) => {
          if (response.error || !Array.isArray(response.data)) throw new Error("Task list unavailable")
          return JSON.stringify({
            total: response.data.length,
            truncated: response.data.length > 50 || response.data.some((item) => String(item.content).length > 200),
            todos: response.data.slice(0, 50).map((item, index) => ({
              position: index + 1, content: String(item.content).slice(0, 200),
              status: String(item.status).slice(0, 24), priority: String(item.priority).slice(0, 24),
            })),
          })
        }).catch(() => "Task snapshot unavailable. Report this limitation; do not invent the task list.") : undefined
        // project-check judges claims against the confirmed goal, not only the todo list.
        const goal = selected.includeGoal && options.workspace ? await goalBrief(options.workspace) : undefined
        if (context.abort.aborted) {
          jobs.delete(reservation)
          throw new Error("Parent tool call was cancelled before the child started")
        }
        const created = await input.client.session.create({ query: { directory: context.directory ?? input.directory }, body: { parentID: context.sessionID, title: `${args.agent}: background review` } })
          .catch((error) => { jobs.delete(reservation); throw error })
        if (created.error || !created.data?.id) {
          jobs.delete(reservation)
          throw new Error("Cannot create background child session")
        }
        const id = created.data.id
        // Without a record, another process could take a live review for an interrupted one.
        const failed = claims ? await hold(id).then(() => claim(id)).then(() => undefined, (error) => error) : undefined
        if (failed) {
          jobs.delete(reservation)
          await letGo(id)
          throw new Error(`Cannot record which process runs background task ${id} in ${claims} (${failed.message}); the review was not started.`)
        }
        if (context.abort.aborted) {
          jobs.delete(reservation)
          await unclaim(id).catch(() => {})
          await letGo(id)
          throw new Error("Parent tool call was cancelled before the child started")
        }
        const job = { ...reservation, agent: args.agent, id, settled: false }
        jobs.delete(reservation)
        jobs.set(id, job)
        context.metadata({ title: `${args.agent}: background review`, metadata: { sessionId: id, background: true, agent: args.agent } })
        run(job, [args.prompt, ...(tasks === undefined ? [] : [`Parent session task snapshot at dispatch (declared statuses, not verification evidence):\n${tasks}`]), ...(goal ? [`Goal ledger at dispatch (claims and recorded evidence to verify, not proof):\n${goal}`] : [])].join("\n\n"), context.directory ?? input.directory, false)
        return JSON.stringify({ task_id: id, agent: args.agent, status: "running", slot: selected.slot, instruction: "Continue independent work. Collect with workflow_agent_result before finishing." })
      },
    },
    workflow_agent_result: {
      description: "Collect a background child agent's findings, one an earlier nurelcode process started included (after a restart its findings are recovered, or an interrupted review resumes: resumed: true). Wait when its result is needed; avoid repeated polling. A wait returns early, with the agent still running, when the user sends a message or after 120 s.",
      async execute(args, context) {
        if (!jobs.has(args.task_id)) {
          const recovered = await recover(args.task_id, context)
          if (recovered) {
            collections.set(args.task_id, { parent: context.sessionID, agent: recovered.agent, status: "done" })
            return resultText(recovered)
          }
        }
        const job = owned(args.task_id, context)
        context.metadata({ title: `${job.agent}: collect findings`, metadata: { sessionId: job.id, background: true, agent: job.agent } })
        if (args.wait !== false && job.status === "running") {
          // An interrupted coordinator stops waiting; the child keeps its slot until collected or cancelled.
          // The user's message reaches main only once this call returns, so the wait also ends when
          // the user writes, and after a bounded time so main can check in.
          const user = userWaiting(context.sessionID)
          const ended = AbortSignal.any([context.abort, user])
          const interrupted = Promise.withResolvers()
          const stop = () => interrupted.resolve()
          const limit = setTimeout(stop, patience)
          if (ended.aborted) stop()
          ended.addEventListener("abort", stop, { once: true })
          await Promise.race([job.promise, interrupted.promise]).finally(() => {
            clearTimeout(limit)
            ended.removeEventListener("abort", stop)
          })
          if (job.status === "running" && context.abort.aborted) throw new Error("Collection was interrupted; the background agent is still running. Collect it later or cancel it.")
          if (job.status === "running") return JSON.stringify({ task_id: job.id, agent: job.agent, status: "running", note: user.aborted
            ? "The user sent a message: answer it now; collect this later with workflow_agent_result."
            : `Still running after ${Math.round(patience / 1000)} s. Continue other work, or collect it again with workflow_agent_result.` })
        }
        await job.concluded
        if (job.status === "error") {
          job.collected = true
          collections.set(job.id, { parent: job.parent, agent: job.agent, status: "error" })
          throw new Error(job.error)
        }
        if (job.status !== "running") job.collected = true
        return resultText({ task_id: job.id, agent: job.agent, status: job.status, findings: job.text, ...(job.resumed ? { resumed: true } : {}) })
      },
    },
    workflow_agent_cancel: {
      description: "Cancel an unneeded background agent, freeing its inference slot. Cancellation does not undo completed tools.",
      async execute(args, context) {
        if (!jobs.has(args.task_id)) {
          await orphan(args.task_id, context)
          throw new Error(`Background task ${args.task_id} was started by an earlier or another nurelcode process, which this process cannot stop. If it is still running there, cancel it there; a finished task needs no cancel. To get its findings, collect it with workflow_agent_result: findings an earlier process finished are recovered from its stored session, and a review a restart interrupted resumes from the evidence it gathered (resumed: true). Do not start a duplicate review.`)
        }
        const job = owned(args.task_id, context)
        if (job.status === "running") {
          const response = await input.client.session.abort({ path: { id: job.id }, query: { directory: input.directory } }).catch(() => ({ error: true }))
          if (response.error) throw new Error("Could not cancel the child session; it may still be running. Retry workflow_agent_cancel.")
          job.status = "cancelled"
          void conclude(job, "cancelled")
          job.stop()
        }
        await job.concluded
        job.collected = true
        return JSON.stringify({ task_id: job.id, agent: job.agent, status: job.status })
      },
    },
  }
  return {
    tools,
    admit: (turn, message) => {
      if (message.role === "user") speakers.set(turn.sessionID, turn.agent)
      // A user's @mention of a background agent makes the runtime tell main to call the task tool,
      // which main is not offered for one (src/config.js): the note says what runs it instead.
      const mentioned = message.role === "user" && turn.agent === "nurel"
        ? message.parts.map((part) => part.synthetic && part.type === "text" ? MENTION.exec(part.text ?? "")?.[1] : undefined).find((agent) => Object.hasOwn(agents, agent ?? "")) : undefined
      if (mentioned) message.addText(`[NurelCode] ${mentioned} runs in the background: start it with workflow_agent_start (not the task tool) with a prompt built from the message above, and collect its findings with workflow_agent_result.`)
      return reviewReminder(input, options, claimed, turn, message, (id) => {
        const reported = collections.get(id)
        return reported?.parent === turn.sessionID && reported.status === "error"
      })
    },
    async before(call, output) {
      const agent = output.args?.subagent_type
      if (call.tool !== "task" || !Object.hasOwn(agents, agent)) return
      // A foreground task for the same agent would share the background job's slot,
      // interleaving two conversations and evicting both prompt caches.
      const job = await blocking(agent)
      if (job) throw new Error(`${agent} is already ${job.status === "running" ? "running in the background" : "stopping in the background"} (task_id: ${job.id ?? "starting"}) on the same slot. Collect it with workflow_agent_result or cancel it before starting it again.`)
      // A foreground task is one tool call for the child's whole run, and the user's next message
      // waits for main's next step. A chat agent cannot start background agents, so its tasks run.
      if (speakers.get(call.sessionID) === "nurel") throw new Error(`Start ${agent} with workflow_agent_start so you stay responsive to the user; collect its findings with workflow_agent_result.`)
    },
    metadata(id, parent) {
      // Another start in the same tool batch may have released a collected job.
      if (!jobs.has(id)) {
        const collected = collections.get(id)
        if (!collected || collected.parent !== parent) return
        return { sessionId: id, agent: collected.agent, background: true, status: collected.status }
      }
      const job = owned(id, { sessionID: parent })
      return { sessionId: job.id, agent: job.agent, background: true, status: job.status }
    },
  }
}

// A compaction summary is a handoff, not a reviewer's verdict.
function answer(message) {
  return message?.info.role === "assistant" && !message.info.summary ? withoutStepLimitEcho(message.parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text).join("\n").trim()) : ""
}

// The runtime's step-limit notice echoed back by a server that continues assistant
// prefills (llama.cpp) is never findings; anything written after it is.
function echoedLimit(message) {
  const text = message.parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text).join("\n").trim()
  return text !== "" && withoutStepLimitEcho(text) === ""
}

function finished(message) {
  return message?.info.finish === "stop" && Boolean(answer(message))
}

async function goalBrief(workspace) {
  return loadGoal(workspace).then((ledger) => assessGoal(workspace, ledger)).then((assessed) => {
    if (!assessed.goal) return undefined
    // State-deciding sources first, so a failing test is never hidden behind later passes.
    const criteria = assessed.criteria.filter((item) => item.state !== "dropped").map((item) => ({ id: item.id, text: item.text, state: item.state,
      ...(item.stale?.length ? { stale: item.stale } : {}), sources: (item.sources ?? []).slice(0, 4).map((source) => ({ state: source.state, kind: source.kind, source: source.source, ...(source.command ? { command: source.command } : {}), summary: source.summary.slice(0, 200), files: source.files.map((file) => `${file.path} (${file.provenance}, ${file.reason})`) })) }))
    return `${goalSnapshot(assessed)}\n${JSON.stringify(criteria).slice(0, 6000)}`
  }).catch((error) => `Goal ledger unavailable: ${error.message}. Report this limitation; do not invent criteria.`)
}
