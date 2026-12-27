import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { VERSION_VARIABLE } from "../../src/engine/index.js"

// The real adapter and WebSockets, with only the runtime's public API boundary supplied here.
// No shell or model is started: each private server connection sends its own sequence number.
export default async function terminalTransportProvider(input, options) {
  const { tuiRuntime } = await import(options.source ?? new URL("../../src/engine/ui.js", import.meta.url).href)
  const records = new Map()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      const id = url.pathname.split("/")[2]
      if (url.pathname.endsWith("/connect") && server.upgrade(request, { data: { id } })) return
      records.get(id)?.http.push(request.method)
      return Response.json({ id })
    },
    websocket: {
      open(socket) {
        const record = records.get(socket.data.id)
        record.connections++
        record.socket = socket
        socket.send(`connection-${record.connections}`)
      },
      close(socket) { records.get(socket.data.id).closes++ },
      message(socket, value) { records.get(socket.data.id).input.push(String(value)) },
    },
  })
  const events = new EventEmitter()
  const disposers = []
  const api = {
    app: { version: process.env[VERSION_VARIABLE] },
    event: { on: (type, handler) => { events.on(type, handler); return () => events.off(type, handler) } },
    lifecycle: { onDispose: (dispose) => disposers.push(dispose) },
    client: {
      client: { getConfig: () => ({ baseUrl: server.url.href }) },
      pty: {
        update: (value) => fetch(new URL(`/pty/${value.ptyID}`, server.url), { method: "PUT" }),
        remove: (value) => fetch(new URL(`/pty/${value.ptyID}`, server.url), { method: "DELETE" }),
      },
    },
    // A keymap runtime's terminal API (src/engine/v1/tui.js tuiProfile); these checks press no keys.
    keymap: {},
  }
  const terminals = tuiRuntime(api).terminals
  const opened = []
  const waitFor = async (test, reason) => {
    const until = Date.now() + 3500
    while (!test() && Date.now() < until) await setTimeout(10)
    assert.ok(test(), reason)
  }
  const cases = []
  try {
    // Disposal comes last because it ends this transport's lifetime.
    for (const action of ["detach", "close", "exit", "reconnect", "dispose"]) {
      const record = { connections: 0, closes: 0, input: [], output: [], resets: 0, exits: [], http: [] }
      records.set(action, record)
      const handle = await terminals.open({ id: action, pid: process.pid, cols: 80, rows: 24 }, {
        data: (text) => record.output.push(text), reset: () => record.resets++, exit: (code) => record.exits.push(code),
      })
      opened.push(handle)
      await waitFor(() => record.output.length === 1, `${action}: initial socket`)
      record.socket.close()
      await waitFor(() => record.closes === 1, `${action}: disconnect`)
      // Let the peer's close reach the client and queue its actual one-second retry.
      await setTimeout(100)
      if (action === "exit") events.emit("pty.exited", { properties: { id: action, exitCode: 7 } })
      if (action === "close" || action === "detach") handle[action]()
      if (action === "reconnect") handle.write("queued-input")
      if (action === "dispose") disposers.forEach((dispose) => dispose())
      await setTimeout(1250)
      if (action === "reconnect") await waitFor(() => record.input.includes("queued-input"), "reconnect drains input")
      // Ended attachments must not receive a later duplicate server exit either.
      if (action !== "reconnect") events.emit("pty.exited", { properties: { id: action, exitCode: 8 } })
      cases.push({ action, connections: record.connections, output: record.output, resets: record.resets, exits: record.exits, input: record.input, http: record.http,
        passed: action === "reconnect" ? record.connections === 2 && record.resets === 1 && record.input.includes("queued-input")
          : record.connections === 1 && record.output.length === 1 && record.resets === 0 && JSON.stringify(record.exits) === (action === "exit" ? "[7]" : "[]") })
      handle.detach()
    }
    records.set("after-dispose", { connections: 0, closes: 0, http: [], input: [] })
    const openedAfterDispose = await terminals.open({ id: "after-dispose" }, { data: () => {}, exit: () => {} })
      .then((handle) => { opened.push(handle); return true }, () => false)
    await writeFile(options.trace, JSON.stringify({ engine: `Bun ${Bun.version}`, cases, eventListenersAfterDispose: events.listenerCount("pty.exited"), openedAfterDispose }))
    return {}
  } finally {
    opened.forEach((handle) => handle.detach())
    server.stop(true)
  }
}
