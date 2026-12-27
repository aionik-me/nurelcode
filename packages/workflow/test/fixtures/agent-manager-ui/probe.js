import { appendFile } from "node:fs/promises"

// Observe the host's dialog state; all actions still arrive through real PTY keys.
export default {
  id: "fixture-agent-dialog-probe",
  async tui(api, options) {
    const key = (key) => {
      if (key.name !== "f7") return
      const focused = api.renderer.currentFocusedRenderable
      // The file parts of the session's latest user message, as the runtime synced them to this UI.
      const sessionID = api.route.current.params?.sessionID
      const user = sessionID ? api.state.session.messages(sessionID).findLast((message) => message.role === "user") : undefined
      const handlers = new Map()
      // These are the resolved entries used by the runtime's palette and slash list,
      // rather than registered layers that include originals shadowed by a takeover.
      const commands = api.keymap.getCommandEntries({ visibility: "reachable", namespace: "palette",
        filter: (command) => command.hidden !== true && command.name !== "command.palette.show" }).map((entry) => {
        const command = entry.command
        if (typeof command.run === "function" && !handlers.has(command.run)) handlers.set(command.run, handlers.size)
        return { name: command.name, title: command.title, slash: command.slashName, aliases: command.slashAliases,
          handler: handlers.get(command.run) }
      })
      void appendFile(options.trace, `${JSON.stringify({ open: api.ui.dialog.open, depth: api.ui.dialog.depth,
        focused: focused?.focused, editorRow: focused?.y, text: focused?.plainText, kind: focused?.constructor.name,
        theme: api.theme.selected,
        selection: api.renderer.getSelection()?.getSelectedText(),
        commands,
        sent: user ? api.state.part(user.id).filter((part) => part.type === "file").map((part) => part.mime) : [] })}\n`)
    }
    api.renderer.keyInput.on("keypress", key)
    api.lifecycle.onDispose(() => api.renderer.keyInput.off("keypress", key))
    // The frames the renderer has drawn, twice a second, to options.frames: whatever changes, shown or
    // covered by a view, costs one. Sampled, not asked for by a key, which a view holding the keys takes.
    if (options.frames) {
      const timer = setInterval(() => void appendFile(options.frames, `${JSON.stringify({ at: Date.now(), frames: api.renderer.getStats().frameCount })}\n`), 500)
      api.lifecycle.onDispose(() => clearInterval(timer))
    }
    // Each read of a session's messages through the runtime's client the plugins share, by session,
    // to options.reads: how often a view reads a session (the runtime does not log its requests
    // everywhere). The read itself is the runtime's.
    if (options.reads) {
      const dialog = api.ui.dialog
      const log = (what) => void appendFile(options.trace + ".debug", `${JSON.stringify({ at: Date.now(), what, depth: dialog.depth, stack: new Error().stack.split("\n").slice(2, 9).join(" | ") })}\n`)
      for (const name of ["clear", "replace", "setSize"]) {
        const original = dialog[name].bind(dialog)
        dialog[name] = (...args) => { log(name + (name === "setSize" ? ":" + args[0] : "")); return original(...args) }
      }
      const seen = { depth: dialog.depth }
      const timer = setInterval(() => { if (dialog.depth !== seen.depth) { seen.depth = dialog.depth; log("depth-change") } }, 50)
      api.lifecycle.onDispose(() => clearInterval(timer))
      api.renderer.on("resize", (width, height) => log(`resize ${width}x${height}`))
    }
    if (options.reads) {
      const session = api.client.session
      const messages = session.messages.bind(session)
      session.messages = (parameters, ...rest) => {
        void appendFile(options.reads, `${JSON.stringify({ sessionID: parameters?.sessionID })}\n`)
        return messages(parameters, ...rest)
      }
    }
  },
}
