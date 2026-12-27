// The focused terminal owns keys before the runtime sees them. Separate its local leader
// actions from bytes sent to the shell; the caller performs the selected action. The toggle, or
// the leader then Esc, gives the keys back; Esc alone goes to the shell (vim, readline).
export function terminalKeys({ leader, toggle }) {
  const prefix = { event: undefined }
  const reset = () => { prefix.event = undefined; toggle.reset() }
  return Object.assign((event) => {
    const result = toggle(event)
    if (result === "match") { reset(); return { type: "leave" } }
    if (prefix.event) {
      const held = prefix.event
      prefix.event = undefined
      if (leader(event)) { reset(); return { type: "send-leader", event: held } }
      if (result === "prefix") return { type: "prefix" }
      if (event.name === "escape" && !event.ctrl && !event.meta) { reset(); return { type: "leave" } }
      return { type: "leader", event, held }
    }
    if (leader(event)) {
      prefix.event = event
      return { type: "prefix" }
    }
    return { type: result ? "prefix" : "key" }
  }, { reset })
}
