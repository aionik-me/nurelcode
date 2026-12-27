import { matchStep, parsePause, parseTeamCommand, pauseStore, sameStep, unwrapHeadlessCommand } from "./pause.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Reading the plan and asking the user stay possible while paused.
const FREE = new Set(["todoread", "question"])
// Tools that do a step's work; with every earlier step settled, they start the next one.
const WORK = new Set(["edit", "write", "patch", "multiedit", "apply_patch", "bash", "task", "workflow_task_start", "workflow_agent_start"])

// The user's "pause here" on a todo step. A literal /pause in the user's own message
// arms it (like /goal). When the coordinator starts, changes or begins working on that
// step, it is refused and every further tool waits until the user's next message.
export default startupTimed("pause-plugin", pausePlugin)

async function pausePlugin(input, options) {
  const store = await pauseStore(options.workspace)
  const coordinator = options.coordinator ?? "nurel"
  // Only coordinator sessions can hold pauses; other sessions never touch the state.
  const coordinators = new Set()
  // Toasts are best effort; a closed terminal never blocks a message or a tool.
  const toast = (title, message, variant = "info") => Promise.resolve().then(() => input.client.tui.showToast({ body: { title, message, variant, duration: 8000 } })).catch(() => {})
  // An unreadable list is never an empty one: that would let a tool run past an armed pause.
  // The refused tool or message is checked again on its next attempt.
  const todos = async (sessionID) => {
    const response = await input.client.session.todo({ path: { id: sessionID }, query: { directory: input.directory } })
    if (response.error || !Array.isArray(response.data)) throw new Error("The todo list could not be read, so armed /pause steps cannot be checked; retry shortly.")
    return response.data
  }
  const stop = (content) => `Paused before "${content}" at the user's request (/pause). Do not start it yet: tell the user what is ready to test; their next reply continues.`
  const hold = async (sessionID, content) => {
    await store.hold(sessionID, content)
    toast("Paused before", content, "warning")
    throw new Error(stop(content))
  }
  let headlessCommandPending = Boolean(options.headless && typeof options.headlessCommandDigest === "string" && options.headlessCommandDigest)
  return hooks({
    admit: async (turn, message) => {
      // Chat agents talk in the coordinator's session and share its pauses.
      if (![coordinator, ...(options.chatAgents ?? [])].includes(turn.agent) || message.role !== "user") return
      coordinators.add(turn.sessionID)
      // NurelCode's own messages (team wakes, notices) are synthetic and a Bridge peer's carry origin
      // "peer", so only the user's words count: a peer never arms, clears or releases a pause.
      const text = message.parts.find((part) => part.type === "text" && !part.synthetic && part.origin !== "peer")?.text
      const commandText = text && headlessCommandPending ? (headlessCommandPending = false, unwrapHeadlessCommand(text, options.headlessCommandDigest)) : text
      // /team pause, /team resume, and /team more manage the coding team; they are never a go-ahead
      // for a held /pause step. /team build <request> is ordinary owner input and follows its rule.
      const team = parseTeamCommand(commandText)
      if (team && team.action !== "build") return
      const command = parsePause(text)
      if (command?.action === "clear") {
        await store.clear(turn.sessionID).catch(() => store.reset())
        return message.addText("The user cleared all todo pauses.")
      }
      // A damaged state never blocks the user's own message; it explains the reset instead.
      return respond(turn, message, text, command).catch((error) => message.addText(error.message))
    },
    beforeTool: async (call, output) => {
      if (FREE.has(call.tool) || !coordinators.has(call.sessionID)) return
      const held = await store.held(call.sessionID)
      if (held) throw new Error(stop(held.content))
      const armed = await store.armed(call.sessionID)
      if (!armed.length || (call.tool !== "todowrite" && !WORK.has(call.tool))) return
      const current = await todos(call.sessionID)
      const pending = armed.filter((content) => current.some((todo) => sameStep(todo.content, content) && todo.status === "pending"))
      if (call.tool === "todowrite") {
        // Starting, finishing, cancelling, rewording or dropping the armed step all touch it.
        const touched = pending.find((content) => !(output.args?.todos ?? []).some((todo) => sameStep(todo.content, content) && todo.status === "pending"))
        if (touched) await hold(call.sessionID, touched)
        return
      }
      // Hold the armed wording, not the stored one, so the user's reply consumes that pause.
      const step = nextArmed(armed, current)
      if (step) await hold(call.sessionID, step)
    },
  })

  async function respond(turn, message, text, command) {
    // Only the user's own words are the go-ahead for a held step. A coordinator that honoured
    // the pause stopped before the step on its own, so nothing was held; the user's reply
    // there is the same go-ahead. A /pause command itself is never a go-ahead, held or not.
    const standing = async () => {
      // A held step is already known, so its go-ahead needs no todo read.
      if (await store.held(turn.sessionID)) return
      const armed = await store.armed(turn.sessionID)
      return armed.length ? nextArmed(armed, await todos(turn.sessionID)) : undefined
    }
    // Only a session with a step armed or held has anything to release: the others' messages take
    // no lock and write nothing.
    const current = text && !command ? await store.state(turn.sessionID) : undefined
    const released = current && (current.held || current.armed.length) ? await store.release(turn.sessionID, await standing()) : undefined
    if (released) message.addText(`The user replied after the pause before "${released}". That step may start now.`)
    if (command?.action === "list") {
      const armed = await store.armed(turn.sessionID)
      return message.addText(armed.length ? `Armed todo pauses: ${armed.map((content) => `"${content}"`).join(", ")}. Stop before starting any of them.` : "No todo pauses are armed.")
    }
    if (command?.action !== "arm") return
    const list = await todos(turn.sessionID)
    const content = await Promise.resolve().then(() => pendingStep(list, command.step)).catch((error) => {
      message.addText(`The user's /pause command was not applied: ${error.message}. Ask the user which step to pause before.`)
      toast("Pause not set", error.message, "error")
    })
    if (!content) return
    await store.arm(turn.sessionID, content)
    message.addText(`The user set a pause before todo step "${content}". When you reach it, mark the steps before it completed but do not start it: stop, say what is ready to test, and tell the user their next reply continues.`)
    toast("Pause set", content)
  }
}

// The armed step the coordinator stands before: the next pending step, with nothing in
// progress.
function nextArmed(armed, todos) {
  const next = todos.find((todo) => todo.status === "pending")
  if (!next || todos.some((todo) => todo.status === "in_progress")) return
  return armed.find((content) => sameStep(content, next.content))
}

// Only a step that has not started can be paused before.
function pendingStep(todos, step) {
  const todo = matchStep(todos, step)
  if (todo.status !== "pending") throw new Error(`"${todo.content}" is already ${todo.status.replace("_", " ")}`)
  return todo.content
}
