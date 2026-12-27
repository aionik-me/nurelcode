import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { pluginTool } from "./plugin-api.js"
import { deliverPeer, hooks, sessionStates, transcript } from "./engine/index.js"
import { cursorAfter, scanExchange } from "./collab.js"
import { REPLY_KINDS, bridgeSettings, cursorOf, deliveryText, inbound, initializeBridgeState, post, readBridge, readState, reportable, updateState } from "./bridge.js"
import { HOST, alive, processMark, withLock } from "./lock.js"
import { teamStore } from "./team-store.js"
import { attachedSessions } from "./team-attach.js"
import { startupTimed } from "./startup.js"
import { readTeamPause } from "./team-pause.js"
import { ENDED } from "./task-states.js"

// Bridge mode (src/bridge.js): peer messages reach main when it is idle and shown, and main's
// replies and its accepted tasks' progress go back to the exchange. Only main's own Instance runs
// it; without .nurel/bridge.json it adds nothing.
export default startupTimed("bridge-plugin", bridgePlugin)

// The longest a delivery's claim keeps another process from delivering, should its process outlive it.
const CLAIM_MS = 10 * 60000
// The most peer messages, and their characters, one delivery hands main: a peer that posted hundreds
// while main worked does not fill its context in one turn.
const PASS = { messages: 20, bytes: 96 * 1024 }

async function bridgePlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  // Set up when main started (on or off): main has its bridge tools, and each pass reads the
  // settings again, so turning the bridge on or off or moving the exchange needs no restart.
  const settings = path.resolve(input.directory ?? workspace) === workspace && await bridgeSettings(workspace).catch(() => undefined)
  if (!settings) return {}
  const tool = await pluginTool(input)
  const z = tool.schema
  const state = await initializeBridgeState(workspace, settings)
  const told = new Set()
  const running = { delivering: undefined, reporting: undefined, timer: undefined, closed: false, controller: new AbortController() }
  // Another NurelCode process on this workspace runs a bridge of its own on the same saved state:
  // every change is made to the state as saved (updateState), and this one follows it.
  const change = async (edit) => Object.assign(state, await updateState(workspace, settings, edit))

  // Peer messages wait while main works or nobody shows it, as the team's own wakes do, and while
  // the team pauses or is paused (src/team-pause.js).
  const deliver = async () => {
    const current = await readBridge(workspace).catch(() => undefined)
    if (!current) return
    Object.assign(settings, current)
    // What another process delivered since is not delivered again.
    Object.assign(state, await readState(workspace, settings))
    if (!(await inbound(settings, state)).length) return
    const store = await teamStore(workspace, { initialize: false }).catch(() => undefined)
    if (store && await readTeamPause(store)) return
    const shown = store ? [...await attachedSessions(store)] : []
    const status = await sessionStates(input.client, shown, { directory: workspace }).catch(() => undefined)
    const target = shown.find((sessionID) => status?.[sessionID] === "idle")
    if (!target) return
    // One process delivers them: the first to claim them, while it runs and for CLAIM_MS at most.
    const claim = { token: randomUUID(), pid: process.pid, host: HOST, ...processMark(), at: Date.now() }
    await change((saved) => {
      const held = saved.claim && alive(saved.claim.pid, saved.claim.host, saved.claim) && Date.now() - saved.claim.at < CLAIM_MS
      if (!held) saved.claim = claim
    })
    if (state.claim?.token !== claim.token) return
    const release = () => change((saved) => { if (saved.claim?.token === claim.token) delete saved.claim })
    // Under the claim no other process delivers: what is unread now is this pass's, up to the
    // pass's bounds; the rest wait for main's next idle moment.
    const waiting = await inbound(settings, state).catch(async (error) => { await release(); throw error })
    const sizes = waiting.slice(0, PASS.messages).map((message) => Buffer.byteLength(deliveryText(settings, [message], { first: false })))
    const messages = waiting.slice(0, PASS.messages).filter((_, index) => index === 0 || sizes.slice(0, index + 1).reduce((total, item) => total + item) <= PASS.bytes)
    if (!messages.length) return release()
    const more = waiting.length - messages.length
    // A conflict copy can share a real message's number, and numbering starts again after the
    // exchange is emptied: those are told apart by their file.
    const key = (message) => createHash("sha256").update(JSON.stringify([settings.exchange, settings.as, message.number, ...message.unreadable || message.shared ? [message.file] : []])).digest("hex")
    const part = (index, first) => transcript.peerPart([deliveryText(settings, [messages[index]], { first }),
      ...index === messages.length - 1 && more ? [`\n[Bridge] ${more} more peer message${more === 1 ? " waits" : "s wait"} in the exchange: NurelCode delivers ${more === 1 ? "it" : "them"} when you are idle again.`] : []].join("\n"), key(messages[index]))
    const parts = messages.map((_, index) => part(index, false))
    const delivered = await deliverPeer(input.client, { directory: workspace, sessionID: target, previous: state.deliverySessions ?? [],
      agent: options.coordinator ?? "nurel", signal: running.controller.signal,
      parts,
      beforeSend: async (indexes) => {
        // Deduplication can remove the original first part, including in a different shown session.
        parts[indexes[0]] = part(indexes[0], !told.has(target))
        await change((saved) => {
          // Keep destinations until the cursor commits, including across a change of shown session.
          saved.deliverySessions = [...new Set([...(saved.deliverySessions ?? []), target])]
          // The model may answer immediately after persistence, before the cursor is confirmed.
          saved.open = [...new Set([...saved.open, ...indexes.filter((index) => !messages[index].unreadable).map((index) => messages[index].number)])].slice(-100)
        })
      } }).catch(async (error) => {
      await release()
      throw error
    })
    if (delivered) told.add(target)
    // The cursor moves and the claim goes in one change: no other process claims them in between.
    const scan = await scanExchange(settings)
    await change((saved) => {
      const cursor = cursorAfter(scan, cursorOf(saved), messages)
      Object.assign(saved, { delivered: cursor.last, recent: cursor.recent, at: cursor.at, deliverySessions: [] })
      if (saved.claim?.token === claim.token) delete saved.claim
    })
  }

  // Each linked task's progress, once per state, without spending a model turn. One pass at a time in
  // every process of this workspace (its own lock): each reads the links as the last pass saved them.
  const report = () => withLock(path.join(workspace, ".nurel", "bridge-report.lock"), async () => {
    const linked = Object.entries((await readState(workspace, settings)).links)
    if (!linked.length || !await readBridge(workspace).catch(() => undefined)) return
    const store = await teamStore(workspace, { initialize: false }).catch(() => undefined)
    if (!store) return
    const changes = await Promise.all(linked.map(async ([taskID, link]) => {
      const task = await store.task(taskID).catch(() => undefined)
      const now = task && reportable(task)
      return now && now !== link.reported ? { taskID, link, task, now } : undefined
    }))
    for (const reported of changes.filter(Boolean)) {
      // A failed test gate is not final: the task goes back to its repair, and its merge is reported later.
      const final = ENDED.has(reported.now)
      await post(settings, { to: reported.link.peer, refs: `#${reported.link.request}`, kind: final ? "result" : "status",
        subject: `${reported.task.title}: ${reported.now}`,
        body: `Task ${reported.taskID} (${reported.task.agent}) for request #${reported.link.request} is ${reported.now}.${reported.task.lastError && (final || reported.now === "tests-failed") ? `\n\n${String(reported.task.lastError).slice(0, 2000)}` : ""}` })
      await change((saved) => {
        if (final) delete saved.links[reported.taskID]
        else if (saved.links[reported.taskID]) saved.links[reported.taskID] = { ...saved.links[reported.taskID], reported: reported.now }
      })
    }
  }, { timeoutMs: 15000, operation: "bridge report" })

  // One pass at a time; a slow exchange or store never stacks passes.
  const tick = () => {
    if (running.closed) return
    running.delivering ??= deliver().catch(() => undefined).finally(() => { running.delivering = undefined })
    running.reporting ??= report().catch(() => undefined).finally(() => { running.reporting = undefined })
  }
  running.timer = setInterval(tick, options.intervalMs ?? 3000)
  running.timer.unref?.()

  return hooks({
    tools: {
      workflow_bridge_reply: tool({
        description: `Post to your bridge peer (${settings.peers.join(", ")}) on the shared exchange. Answer each request before starting work: accept, accept-with-changes, needs-info or decline, with reasons; then status and result as work goes. re is the id of the message you answer. tasks names the tasks you started for it: NurelCode reports their progress to the peer.`,
        args: { kind: z.enum(REPLY_KINDS), subject: z.string().min(1).max(300), body: z.string().min(1).max(60000),
          re: z.number().int().positive().optional(), to: z.string().optional(), tasks: z.array(z.string()).max(20).optional() },
        async execute(args) {
          const peer = args.to ?? settings.peers[0]
          const number = await post(settings, { to: peer, subject: args.subject, kind: args.kind, refs: args.re ? `#${args.re}` : undefined, body: args.body })
          await change((saved) => {
            if (args.re && args.kind !== "status") saved.open = saved.open.filter((id) => id !== args.re)
            for (const taskID of args.tasks ?? []) saved.links[taskID] = { request: args.re ?? number, peer, reported: null }
          })
          return `Posted #${number} to ${peer}.${state.open.length ? ` Still unanswered: ${state.open.map((id) => `#${id}`).join(", ")}.` : ""}`
        },
      }),
      workflow_bridge_inbox: tool({
        description: "List your bridge peer's messages you have not answered, and the tasks whose progress is being reported to it.",
        args: {},
        async execute() {
          Object.assign(state, await readState(workspace, settings))
          const messages = await Promise.all(state.open.map(async (id) => (await inbound(settings, { delivered: id - 1 })).find((message) => message.number === id && !message.unreadable)))
          const open = messages.filter(Boolean).map((message) => `#${message.number} from ${message.from}: ${message.subject}`)
          const linked = Object.entries(state.links).map(([taskID, link]) => `${taskID} for #${link.request}: ${link.reported ?? "not reported yet"}`)
          return [open.length ? `Unanswered:\n${open.join("\n")}` : "No unanswered peer messages.", ...linked.length ? [`Reported tasks:\n${linked.join("\n")}`] : []].join("\n\n")
        },
      }),
    },
    directory: workspace,
    // Starting work with peer requests unanswered: the start's result reminds main to answer them.
    afterTool: async (call, output) => {
      if (call.tool !== "workflow_task_start" || !state.open.length || typeof output.output !== "string") return
      output.output += `\n[Bridge] Unanswered peer requests: ${state.open.map((id) => `#${id}`).join(", ")}. Answer each with workflow_bridge_reply (accept, accept-with-changes, needs-info or decline), and pass this task's id in tasks if it is for one of them.`
    },
    onEvent: async ({ event }) => { if (event?.type === "session.idle") tick() },
    onDispose: async () => {
      running.closed = true
      running.controller.abort()
      clearInterval(running.timer)
      await Promise.all([running.delivering, running.reporting])
    },
  })
}
