// What the UI's /connect (src/ui/connect-dialog.jsx) shows and keeps: the key as it is typed or
// pasted into its key dialog, which shows only dots and a count, and each question connect's steps
// (src/connect-command.js setUpGateway) ask, as the choices of a list.

/**
 * The key with one key press added: a printable character appended, Backspace dropping the last,
 * Ctrl+U clearing it. undefined for a key that changes nothing (Enter, Esc, arrows, other Ctrl
 * keys), which the dialog leaves to the runtime.
 */
export function typedSecret(value, event) {
  if (event.meta || event.super || event.option) return undefined
  if (event.ctrl) return event.name === "u" ? "" : undefined
  if (event.name === "backspace") return value.slice(0, -1)
  const text = event.name === "space" ? " " : event.sequence
  if (typeof text !== "string" || !text.length || [...text].some((glyph) => glyph.codePointAt(0) < 0x20 || glyph === "\x7f")) return undefined
  return `${value}${text}`
}

// The key with a paste added: its text without bracketed-paste markers, line ends or other control
// characters, so a key copied with its newline pastes as the key alone.
export function pastedSecret(value, bytes) {
  return `${value}${new TextDecoder().decode(bytes).replace(/\x1b\[20[01]~/g, "").replace(/[\x00-\x1f\x7f]/g, "")}`
}

// The key as the dialog draws it: dots, never its characters, and how many there are.
export function secretMask(value) {
  return `${"•".repeat(Math.min(value.length, 32))} (${value.length} character${value.length === 1 ? "" : "s"})`
}

/**
 * A question of connect's (its text as a terminal shows it, choice as setUpGateway's io.ask gets it)
 * as a list: { title, current (the suggested answer), options }, each option's value the answer a
 * terminal would type. note: what connect wrote before asking (the agents a role has, the council's
 * members), shown over the choices.
 */
export function askChoice(question, choice, note = "") {
  const title = question.replace(/\s*\[[^\]]*\]\s*$/, "").trim()
  // The council's member lines, indented, are each count's description instead.
  const category = note.split("\n").filter((line) => line.trim() && !/^\s/.test(line)).join(" ").trim() || undefined
  // A gateway's id at another address: staying is the answer offered, since anyone may claim an id.
  if (choice.move) return { title: "Nurel Connect · a gateway at another address", current: "n", options: [
    { title: "No, connect nothing", value: "n", description: "Your saved key is not sent there and nothing changes", category },
    { title: "Yes, it moved here", value: "y", description: title, category },
  ] }
  if (choice.confirm) return { title: "Nurel Connect · main model", current: "y", options: [
    { title: "Yes", value: "y", description: title, category },
    { title: "Keep the current main model", value: "n", description: "@main is still added for agents to use", category },
  ] }
  const counts = Array.from({ length: choice.max + 1 }, (_, count) => ({ title: count ? String(count) : "None", value: String(count), category,
    description: [count === choice.suggested ? "suggested" : "", choice.labels?.slice(0, count).join(", ") ?? ""].filter(Boolean).join(" · ") }))
  return { title, current: String(choice.suggested), options: [...counts,
    ...choice.skip ? [{ title: "Leave it to the first launch", value: "s", category, description: "The first launch sets the council up on the models your servers serve" }] : []] }
}
