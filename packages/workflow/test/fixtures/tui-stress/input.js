import { appendFile, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

export default {
  id: "fixture-input-probe",
  async tui(api, options) {
    const record = (event) => { void appendFile(options.trace, `${JSON.stringify(event)}\n`).catch(() => {}) }
    record({ event: "tui-mounted" })
    const key = (key) => {
      record({ event: "key", name: key.name, loadedMessages: api.state.session.messages(api.route.current.params?.sessionID).length })
      if (key.name === "f6" && options.teamState) void (async () => {
        const { teamStore } = await import("../../../src/team-store.js")
        const state = JSON.parse(await readFile(options.teamState, "utf8"))
        const store = await teamStore(state.directory, { initialize: false })
        const task = await store.task(state.taskID)
        const child = await api.client.session.create({ directory: task.worktree, parentID: state.sessionID, title: "Child event fixture" })
        if (child.error || !child.data?.id) throw new Error("Native child session creation failed")
        const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: child.data.id })
        const startedAt = Date.now()
        await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
        record({ event: "team-mutated", at: startedAt, sessionID: child.data.id, parentID: child.data.parentID, directory: child.data.directory })
        const response = await api.client.session.update({ sessionID: child.data.id, directory: task.worktree, title: "TEAM-EVENT-MARKER" })
        if (response.error) throw new Error(JSON.stringify(response.error))
        record({ event: "child-updated", sessionID: response.data.id, parentID: response.data.parentID, directory: response.data.directory, title: response.data.title })
      })().catch((error) => record({ event: "team-error", detail: error.message }))
      if (key.name === "f8" && options.teamState) void (async () => {
        const { teamStore } = await import("../../../src/team-store.js")
        const state = JSON.parse(await readFile(options.teamState, "utf8"))
        const store = await teamStore(state.directory, { initialize: false })
        await store.withStoreLock(async () => {
          record({ event: "team-lock-held", at: Date.now() })
          await new Promise((resolve) => setTimeout(resolve, 3000))
          await writeFile(path.join(store.directory, "tasks/ui-damaged.json"), "{broken")
        })
        record({ event: "team-lock-released", at: Date.now() })
      })().catch((error) => record({ event: "team-error", detail: error.message }))
    }
    const paste = () => record({ event: "paste" })
    api.renderer.keyInput.on("keypress", key)
    api.renderer.keyInput.on("paste", paste)
    const unsubscribe = options.teamState ? api.event.on("session.updated", (event) => record({ event: "host-session-updated", sessionID: event.properties.info.id,
      parentID: event.properties.info.parentID, directory: event.properties.info.directory, title: event.properties.info.title, at: Date.now() })) : undefined
    api.lifecycle.onDispose(() => {
      api.renderer.keyInput.off("keypress", key)
      api.renderer.keyInput.off("paste", paste)
      unsubscribe?.()
    })
  },
}
