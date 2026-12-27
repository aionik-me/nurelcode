import { createServer, connect } from "node:net"
import { once } from "node:events"

/**
 * A gateway's address that can go away and come back: a TCP relay in front of a test gateway (its url).
 * down() closes the relay's port and every connection through it, so a new connection is refused, as
 * one to a gateway whose host went down is; up() listens on the same port again, and close() ends it
 * for good. url: the relay's.
 * @param {string} target the gateway's url (http://127.0.0.1:port)
 */
export async function switchableGateway(target) {
  const port = Number(new URL(target).port)
  const sockets = new Set()
  const server = createServer((socket) => {
    const upstream = connect(port, "127.0.0.1")
    const end = () => {
      for (const side of [socket, upstream]) {
        side.destroy()
        sockets.delete(side)
      }
    }
    for (const side of [socket, upstream]) {
      sockets.add(side)
      side.on("error", end).on("close", end)
    }
    socket.pipe(upstream).pipe(socket)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address().port
  const state = { up: true }
  return {
    url: `http://127.0.0.1:${address}`,
    async down() {
      if (!state.up) return
      state.up = false
      const closed = once(server, "close")
      server.close()
      for (const socket of sockets) socket.destroy()
      await closed
    },
    async up() {
      if (state.up || state.closed) return
      server.listen(address, "127.0.0.1")
      await once(server, "listening")
      state.up = true
    },
    // Gone for good, at a test's end.
    async close() {
      state.closed = true
      await this.down()
    },
  }
}
