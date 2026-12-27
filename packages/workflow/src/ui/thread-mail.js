// The log holds the latest 500 rows. Only its selected conversation needs
// expanded bodies. Keep one read batch in flight even during rapid navigation.
export function threadMail(getStore, publish) {
  const bodies = new Map()
  let selected = new Set()
  let reading = false

  return async (messages = []) => {
    selected = new Set(messages.filter((item) => item.truncated && /^[\w-]{1,220}\/\d{12}$/.test(item.id)).map((item) => item.id))
    const previous = bodies.size
    for (const id of bodies.keys()) if (!selected.has(id)) bodies.delete(id)
    if (bodies.size !== previous) publish(Object.fromEntries(bodies))
    if (reading || bodies.size === selected.size) return
    reading = true
    try {
      const store = await getStore().catch(() => undefined)
      while (bodies.size < selected.size) {
        const wanted = [...selected].filter((id) => !bodies.has(id)).slice(0, 20)
        const read = await Promise.all(wanted.map(async (id) => {
          const [mailbox, number] = id.split("/")
          const record = await store?.records(`mail/${mailbox}`).read(`${number}.json`).catch(() => undefined)
          return [id, typeof record?.body === "string" ? record.body : null]
        }))
        // A result can arrive after switching threads or closing the pane.
        const size = bodies.size
        for (const [id, body] of read) if (selected.has(id)) bodies.set(id, body)
        if (size !== bodies.size) publish(Object.fromEntries(bodies))
      }
    } finally {
      reading = false
    }
  }
}
