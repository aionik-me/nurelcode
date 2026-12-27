import { goalGuidance } from "./build-brief.js"
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { teamStore } from "./team-store.js"
import { frozenInstance } from "./team-config.js"
import { goalRefused, goalSetMessage, loadGoal, setUserGoal, takeCriteriaAsk } from "./goal.js"
import { FILE_REQUESTS, resolveInside, serveFileRequest } from "./files.js"
import { EVENT_TYPES, hooks, sessionInfo } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// `/btw <question>` and `/goal <statement>` typed in main's chat act at once instead of messaging
// main. A slash command registered by a TUI plugin takes no arguments, so with text after it the
// runtime sends the whole line to main as a prompt. This plugin is loaded first, so its
// chat.message hook sees that prompt before any other plugin: it acts on the command and refuses
// the message. The runtime saves a user message only after every chat.message hook has run, so
// the refusal leaves main untouched: no message, no turn, and no other plugin admits it (the goal
// plugin's own /goal handling serves only a launch without this plugin). The refusal throws
// undefined on purpose: the runtime rethrows a hook's rejection unchanged, and its HTTP layer
// prints any other value to the terminal, over the TUI; undefined is the one it ignores.
// A Files panel attached from another machine saves the same way (FILE_REQUESTS in files.js).
export default startupTimed("inline-commands-plugin", inlineCommandsPlugin)

async function inlineCommandsPlugin(input, options) {
  if (await frozenInstance(options.workspace, input.directory)) return {}
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const state = { store: undefined }
  const signal = (command) => Promise.resolve().then(() => input.client.tui.publish({ body: { type: EVENT_TYPES.command, properties: { command } } })).catch(() => undefined)
  const toast = (title, message, variant) => Promise.resolve().then(() => input.client.tui.showToast({ body: { title, message, variant } })).catch(() => undefined)

  // A /btw request, which the council plugin answers from a fork of main, told to the TUI with a
  // command event: nurel.btw:<id>, or nurel.btw (the question dialog) when nothing follows.
  const askBtw = async (hook, question) => {
    // The same limit the council plugin holds a request to.
    if (question.length > 4000) return toast("/btw", "Keep the side question under 4000 characters; nothing was sent", "warning")
    if (!question) return signal("nurel.btw")
    state.store ??= await teamStore(options.workspace)
    const id = `creq-${randomBytes(4).toString("hex")}`
    // Urgent: the user is waiting for this answer, so it queues ahead of new team requests.
    await state.store.records("council-requests").publish(`${id}.json`, { version: 1, id, kind: "btw", question, urgency: "urgent", owner: hook.sessionID, createdAt: Date.now(), status: "pending" })
    await signal(`nurel.btw:${id}`)
  }

  // The user's goal, set at once and confirmed with a toast; nurel.goal opens the goal dialog when
  // nothing follows. The TUI's goal dialog sends its statement here the same way. Main is asked
  // once for acceptance criteria: woken now when idle, otherwise with its next message in this
  // session, which the goal plugin's admission gives the pending ask. The TUI sends /goal:<id>
  // STATEMENT with its submission id, which is set once or refused: a retry never sets it again.
  // Before the line is refused its sender is told, since the refusal carries nothing back
  // (sendUserGoal in goal.js): nurel.goal:<id> once the ledger records the id, nurel.goal:<id>:refused
  // when nothing was set.
  const setGoal = async (hook, statement, submission) => {
    if (!statement) return signal("nurel.goal")
    const set = await setUserGoal(options.workspace, statement, hook.sessionID, submission).then((goal) => ({ goal }), (error) => ({ error }))
    // Only a refusal before the write proves nothing was set; after any other error the goal and its
    // receipt may stand, so the sender hears nothing and keeps the id, which a retry dedupes.
    if (set.error && goalRefused(set.error) && submission !== undefined) await signal(`nurel.goal:${submission}:refused`)
    if (set.error && goalRefused(set.error)) return toast("Goal unchanged", set.error.message, "error")
    if (set.error) return toast("Goal not confirmed", `${set.error.message}. It may have been set: see /goal.`, "warning")
    if (submission !== undefined) await signal(`nurel.goal:${submission}`)
    if (!set.goal) {
      // A resend of a goal set already: its sender may have missed the first toast (a remote TUI
      // reconnecting), so it is told again while that goal stands; no new goal, no wake.
      const ledger = await loadGoal(options.workspace).catch(() => undefined)
      if (ledger?.goal && ledger.goal.id === ledger.receipts?.[submission]?.goal) await toast("Goal", goalSetMessage(ledger.goal), "success")
      return
    }
    await toast("Goal", goalSetMessage(set.goal), "success")
    // This command is consumed before the team plugin sees it. A first-message
    // /goal must still bind the keeper to the session that actually set it.
    if (options.team && hook.messageID) await bindGoalOwner(hook, set.goal)
      .catch(() => toast("Goal saved", "Automatic continuation is unavailable. Check goal status in main.", "warning"))
    // Not awaited: the wake is a prompt of its own, and this one must be refused first.
    void wake(hook).catch(() => undefined)
  }

  const bindGoalOwner = async (hook, goal) => {
    const { keeperUser } = await import("./goal-keeper-state.js")
    state.store ??= await teamStore(options.workspace)
    await state.store.registerCoordinator({ sessionID: hook.sessionID, directory: input.directory })
    await keeperUser(state.store, { sessionID: hook.sessionID, messageID: hook.messageID, at: Date.parse(goal.createdAt) })
  }

  // The ask is taken before the wake goes, so main never gets it twice. A wake the runtime refuses
  // still leaves main the goal snapshot's "acceptance criteria needed" line on its next message.
  const wake = async (hook) => {
    const status = await input.client.session.status({ query: { directory: input.directory } })
    // The runtime lists busy sessions only.
    if (status.error || status.data?.[hook.sessionID] && status.data[hook.sessionID].type !== "idle") return
    const goal = await takeCriteriaAsk(options.workspace, hook.sessionID)
    if (!goal) return
    await input.client.session.promptAsync({ path: { id: hook.sessionID }, query: { directory: input.directory }, body: { agent: hook.agent,
      ...hook.model ? { model: { providerID: hook.model.providerID, modelID: hook.model.modelID, ...hook.model.variant !== undefined ? { variant: hook.model.variant } : {} } } : {},
      parts: [{ type: "text", text: `The user set goal ${goal.id}: ${goal.statement}\nAdd 1-5 measurable acceptance criteria with workflow_goal_plan (action add); they apply at once, and the user may undo them in /goal. Then carry out the goal now. Verify existing work first, continue through the remaining criteria and record evidence.${goalGuidance(goal)}`, synthetic: true }] } })
  }

  // A Files panel's request counts only in the panel's own hidden session, whatever agent it names:
  // no chat, coder or reviewer message can write files this way. Its result is recorded for the
  // panel and announced with nurel.file:<id>:<status>.
  const filesSessions = new Set()
  const filesSession = async (sessionID) => {
    if (filesSessions.has(sessionID)) return true
    const session = await sessionInfo(input.client, sessionID, { directory: input.directory }).catch(() => undefined)
    if (session?.title !== FILE_REQUESTS.session) return false
    filesSessions.add(sessionID)
    return true
  }
  const answerFile = async (line) => {
    const result = await serveFileRequest(input.directory, line)
    if (!result) return
    await recordResult(input.directory, result)
    await signal(`nurel.file:${result.id}:${result.status}`)
  }

  return hooks({
    admit: async (turn, message) => {
      if (message.role !== "user") return
      const text = message.parts.find((part) => part.type === "text" && !part.synthetic && !part.ignored && part.origin !== "peer")?.text ?? ""
      if (text.startsWith(`${FILE_REQUESTS.command} `) && await filesSession(turn.sessionID)) {
        // A failure leaves no result, which the panel reports; any error thrown here would print over the TUI.
        await answerFile(text).catch(() => undefined)
        return message.refuse()
      }
      if (!leads.includes(turn.agent)) return
      const typed = text.match(/^\/(?:(btw)|goal(?::(\S*))?)(?:\s+([\s\S]*))?$/)
      if (!typed) return
      await (typed[1] ? askBtw(turn, typed[3]?.trim() ?? "") : setGoal(turn, typed[3]?.trim() ?? "", typed[2]))
      return message.refuse()
    },
  })
}

// A file request's result where the panel reads it through the runtime, written whole (a temporary
// file, then a rename) and for this user only, since it can hold a file's text. Like NurelCode's
// other records it stays inside the project and out of git. The panel reads it as soon as the
// runtime answers its message, so it lives RESULT_LIFE; one left older (by a restart) goes with
// the next request.
const RESULT_LIFE = 30000
async function recordResult(root, result) {
  const folder = path.join(root, FILE_REQUESTS.results)
  await mkdir(folder, { recursive: true })
  await resolveInside(root, FILE_REQUESTS.results)
  await writeFile(path.join(path.dirname(folder), ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch(() => {})
  const now = Date.now()
  await Promise.all((await readdir(folder)).map((name) => stat(path.join(folder, name))
    .then((info) => now - info.mtimeMs > RESULT_LIFE && rm(path.join(folder, name), { force: true }), () => undefined)))
  const file = path.join(folder, `${result.id}.json`)
  const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(temp, JSON.stringify(result), { mode: 0o600 })
  await rename(temp, file)
  setTimeout(() => void rm(file, { force: true }).catch(() => undefined), RESULT_LIFE).unref()
}
