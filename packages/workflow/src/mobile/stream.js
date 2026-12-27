import { subscribeGallery } from "../gallery-watch.js"

// Only subscribers to a checked root session receive its public text. Buffer
// briefly across radio handoffs. Stored chat remains authoritative on completion.
export function phoneStream(host, workspace) {
  const rooms = new Map()
  const viewers = new Set()
  let controller
  let ready = false

  function close(room) {
    clearTimeout(room.expiry)
    clearTimeout(room.flush)
    clearTimeout(room.refresh)
    rooms.delete(room.id)
    for (const client of room.clients) client.res.end()
    if (!rooms.size) {
      controller?.abort()
      controller = undefined
      ready = false
    }
  }

  function stopChat() {
    for (const room of rooms.values()) close(room)
  }

  function stop() {
    stopChat()
    for (const viewer of viewers) viewer.res.end()
  }

  function send(client, data) {
    const { res } = client
    if (res.destroyed || res.writableEnded) return
    if (!client.active()) return res.end()
    // Reconnect from a snapshot instead of queuing unbounded writes on a slow link.
    if (res.writableLength > 128 * 1024) return res.destroy()
    res.write("data: " + JSON.stringify(data) + "\n\n")
  }

  function flush(room) {
    clearTimeout(room.flush)
    room.flush = undefined
    for (const client of room.clients) {
      if (client.mission || client.offset >= room.text.length) continue
      send(client, { message: room.assistant, part: room.part, offset: client.offset, delta: room.text.slice(client.offset) })
      client.offset = room.text.length
    }
  }

  async function pump(signal) {
    for await (const update of host.events(signal)) {
      if (signal.aborted) return
      if (update.ready) {
        ready = true
        for (const room of rooms.values()) for (const client of room.clients) send(client, { ready: true })
        continue
      }
      const room = rooms.get(update.id)
      if (!room) continue
      if (update.removed) {
        close(room)
        continue
      }
      if (update.assistant && room.assistant !== update.assistant) {
        room.assistant = update.assistant
        room.part = undefined
        room.text = ""
      }
      const piece = update.piece
      if (piece) {
        // Reasoning deltas have the same shape. Require an explicit visible
        // text-part announcement and the same assistant message and part.
        if (!room.assistant || piece.messageID !== room.assistant || !piece.partID) continue
        if (piece.text !== undefined) {
          if (piece.ended) {
            flush(room)
            room.part = undefined
            room.text = ""
          } else {
            room.part = piece.partID
            room.text = piece.text.slice(0, 24000)
            for (const client of room.clients) client.offset = 0
          }
        } else if (room.part === piece.partID) {
          room.text += piece.delta.slice(0, 24000 - room.text.length)
        } else continue
        if (!piece.ended) {
          room.flush ??= setTimeout(() => flush(room), 45)
          continue
        }
      }
      room.refresh ??= setTimeout(() => {
        room.refresh = undefined
        for (const client of room.clients) send(client, { refresh: true })
      }, 200)
    }
  }

  function open(client, valid, remove) {
    const res = client.res
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store, no-transform" })
    res.write(": connected\n\n")
    const heartbeat = setInterval(async () => {
      if (!await Promise.resolve().then(valid).catch(() => false)) return res.end()
      send(client, { ping: true })
    }, 15000)
    res.once("close", () => {
      clearInterval(heartbeat)
      remove()
    })
  }

  // Gallery is project-wide, including a project without chats. No runtime
  // subscription or media paths go over this channel.
  function gallery(res, active, valid) {
    const client = { res, active }
    const unsubscribe = subscribeGallery(workspace, () => send(client, { refresh: true }), { capturesOnly: true })
    viewers.add(client)
    open(client, valid, () => {
      viewers.delete(client)
      unsubscribe()
    })
    send(client, { ready: true })
  }

  function listen(id, res, active, valid, mission) {
    const room = rooms.get(id) ?? { id, clients: new Set(), text: "" }
    rooms.set(id, room)
    clearTimeout(room.expiry)
    const client = { res, active, mission, offset: 0 }
    room.clients.add(client)
    open(client, valid, () => {
      room.clients.delete(client)
      if (!room.clients.size && rooms.get(id) === room) room.expiry = setTimeout(() => close(room), 15000).unref()
    })
    if (ready) {
      send(client, { ready: true })
      flush(room)
    }
    if (!controller) {
      controller = new AbortController()
      const signal = controller.signal
      void pump(signal).catch(() => undefined).finally(() => { if (!signal.aborted) stopChat() })
    }
  }

  return { listen, gallery, stop }
}
