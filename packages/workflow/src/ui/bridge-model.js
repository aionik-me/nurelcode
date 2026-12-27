// What the bridge panel draws (src/ui/bridge.jsx): the conversation with the peer, newest last,
// each message's kind as a tag, the requests main has not answered and the tasks being reported.

export const BRIDGE_KIND_COLOR = { request: "accent", accept: "success", "accept-with-changes": "warning", "needs-info": "warning",
  decline: "error", status: "textMuted", result: "info", note: "textMuted" }

// The view's columns on a screen `width` wide: the conversation (list) and, a cell after it, the
// selected message and the tasks (side). With less than BRIDGE_SIDE_MIN left for the side, the
// conversation takes the whole width and the side shows nothing (0).
export const BRIDGE_SIDE_MIN = 24
export function bridgeColumns(width) {
  const list = Math.max(40, Math.floor(width * 0.55))
  const side = width - list - 1
  return side < BRIDGE_SIDE_MIN ? { list: Math.max(1, width), side: 0 } : { list, side }
}

// A message's kind: main's posts carry it in their subject ([accept] …); a peer's are requests.
export function bridgeKind(message, settings) {
  if (message.from !== settings.as) return { kind: "request", subject: message.subject }
  const tagged = /^\[([a-z-]+)\] (.*)$/.exec(message.subject ?? "")
  return tagged && BRIDGE_KIND_COLOR[tagged[1]] ? { kind: tagged[1], subject: tagged[2] } : { kind: "note", subject: message.subject ?? "" }
}

export function bridgeConversation(messages, settings, state) {
  const open = new Set(state?.open ?? [])
  return messages.map((message) => {
    const tag = bridgeKind(message, settings)
    return { number: message.number, inbound: message.from !== settings.as, who: message.from, to: message.to, kind: tag.kind, subject: tag.subject,
      time: message.time, refs: message.refs, body: message.body, unanswered: open.has(message.number) }
  })
}

// The sidebar's one line about the bridge, or undefined when none is set up.
export function bridgeStatus(settings, state) {
  if (!settings) return undefined
  if (settings.enabled === false) return { text: `Bridge off · ${settings.peers.join(", ")}`, color: "textMuted" }
  const open = state?.open?.length ?? 0
  const tasks = Object.keys(state?.links ?? {}).length
  return { text: `Bridge · ${settings.peers.join(", ")}${open ? ` · ${open} unanswered` : ""}${tasks ? ` · ${tasks} task${tasks === 1 ? "" : "s"}` : ""}`, color: open ? "warning" : "success" }
}
