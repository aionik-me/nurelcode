// What the Copy panel (src/tui.jsx) says happened to text NurelCode copied: copyText's result
// (src/engine/ui.js), or none when the panel only shows text to select; what the note after a
// mouse selection says; and where the chat says how to paste a picture. Nothing here reads the
// system; env is the process environment's shape (TMUX: the text was shown inside tmux;
// TERM_PROGRAM: the terminal NurelCode runs in).

const TERMINALS = "your terminal accepts clipboard writes: Kitty, WezTerm, Ghostty and iTerm2 with clipboard access on do, Terminal.app does not"

/**
 * One line, exact about where the text went and that it may not be on the user's own clipboard,
 * ending with how to select it in the panel: the panel hands the mouse to the terminal, though
 * a tmux with its mouse on still takes a drag unless the terminal's modifier bypasses it.
 */
export function copyStatus(result, env) {
  const select = `Select the text below with the mouse to copy it yourself${env.TMUX ? "; if tmux's mouse is on, hold Fn in Terminal.app, Option in iTerm2 or Shift elsewhere while dragging" : ""}.`
  if (!result) return select
  return `${unconfirmed(result)} ${select}`
}

/**
 * What a key does in the Copy panel, a list of count items with the highlight on index: { index }
 * moves the highlight, { copy } copies that item, { scroll } pages its text, { close } closes the
 * panel, and undefined leaves the key to others. ↑/↓ (k/j) move, PgUp/PgDn scroll, Enter or c copies
 * the highlighted item, 1–9 copies that one.
 */
export function copyPick(name, index, count) {
  if (name === "escape") return { close: true }
  if (!count) return undefined
  if (name === "pageup") return { scroll: -1 }
  if (name === "pagedown") return { scroll: 1 }
  if (name === "up" || name === "k") return { index: Math.max(0, index - 1) }
  if (name === "down" || name === "j") return { index: Math.min(count - 1, index + 1) }
  if (name === "home") return { index: 0 }
  if (name === "end") return { index: count - 1 }
  if (name === "return" || name === "c") return { copy: index }
  if (/^[1-9]$/.test(name ?? "") && Number(name) <= count) return { copy: Number(name) - 1 }
  return undefined
}

/**
 * The Copy panel's key hint for count items.
 */
export function copyPickHint(count) {
  if (count > 1) return `↑↓ choose · PgUp/Dn scroll · ⏎ or c copies it · 1–${Math.min(9, count)} copies · esc closes`
  return "PgUp/Dn scroll · ⏎ or c copies it · esc closes"
}

/**
 * The note for text selected with the mouse that NurelCode copied (copyText's result), as
 * { text, variant }: where it went and, where that may not be the user's own clipboard, how to let
 * the terminal select it instead and, over SSH without a Mac companion (target: sshTarget's, else
 * undefined), the one-time fix.
 */
export function selectionNote(result, target) {
  if (result.error) return { text: `The selection was not copied: ${result.error}`, variant: "error" }
  if (result.via === "mac") return { text: "Copied to your Mac's clipboard.", variant: "success" }
  if (result.confirmed) return { text: `Copied with ${result.via}${result.tmux === true ? " (tmux's paste buffer has it too)" : ""}.`, variant: "success" }
  return { text: `${unconfirmed(result)} To select with your terminal instead, hold Fn in Terminal.app, Option in iTerm2 or Shift elsewhere while dragging.${target ? ` ${macHint(target)}` : ""}`, variant: "warning" }
}

// Where text went that may not be on the user's own clipboard: tmux's paste buffer, or a clipboard
// write the terminal may ignore.
function unconfirmed(result) {
  if (result.via === "tmux") return `In tmux's paste buffer: prefix ] pastes it in tmux. Your own computer's clipboard only gets it if ${TERMINALS}${result.passthrough ? "; tmux's passthrough sent it there too" : ""}.`
  return `${result.tmux === "failed" ? "tmux did not take it into its paste buffer, so it was sent" : "Sent"} to your terminal as a clipboard write (OSC 52). Your own computer's clipboard only gets it if ${TERMINALS}.`
}

/**
 * The toast for a copy that surely reached a clipboard (copyText's confirmed result): the user's Mac
 * through its companion, or the tool that took it and, inside tmux, that tmux's paste buffer holds
 * it too.
 */
export function copiedNote(result, what, text) {
  if (result.via === "mac") return `Copied the ${what} to your Mac's clipboard: ${text}`
  return `Copied the ${what} with ${result.via}${result.tmux === true ? " (tmux's paste buffer has it too)" : ""}: ${text}`
}

/**
 * The Copy panel's first line over SSH while no Mac companion is connected: the one-time fix, naming
 * the machine as reached (target: sshTarget's), as typed after ssh.
 */
export function macHint(target) {
  return `On your Mac run nurelcode companion install ${target?.host ?? "HOST"} once; then plain ssh copies, pastes images and opens the gallery here.`
}

/**
 * Where the chat says how to paste a picture. key is the runtime's paste key as the user reads it
 * ("" when unbound): it reads the clipboard itself. macOS Terminal's Cmd+V sends nothing while the
 * clipboard holds only a picture, so there the chat prompt always names the key; elsewhere only the
 * home screen's shortcuts do. Over SSH (ssh) the key reads the Mac's clipboard only through the Mac
 * companion (mac: it does): without one nothing names the key, and the sidebar, where the
 * companion's status shows, says how to connect it. { prompt, shortcut, sidebar }: the prompt's
 * hint, the home screen shortcut's key and the sidebar's line, each undefined where none shows.
 */
export function pasteHint({ key, env, ssh, mac }) {
  const named = Boolean(key) && (!ssh || mac)
  return {
    prompt: named && (ssh || env.TERM_PROGRAM === "Apple_Terminal") ? `${key} pastes images` : undefined,
    shortcut: named ? key : undefined,
    sidebar: ssh && !mac ? "nurelcode companion install on Mac" : undefined,
  }
}

/**
 * What the chat says about a picture pasted with the runtime's paste key (key, "" when unbound) over
 * SSH (src/tui-app.jsx pasteFromMac): "empty", the Mac's clipboard holds no picture; "unread", the
 * companion could not read it (error), so this machine's clipboard was pasted instead; "unsaved", it
 * was read but could not be kept here to attach (error), and nothing was pasted; "busy", one is still
 * on its way; "unseen", without a companion the key read this machine's clipboard and nothing came
 * (host: the machine as the user types it after ssh). Returns { message, variant }.
 */
export function macPasteNote(outcome, { key, error, host } = {}) {
  const named = key || "the paste key"
  if (outcome === "empty") return { variant: "warning", message: `Your Mac's clipboard holds no picture: ${named} pastes pictures from it, your terminal's Cmd+V pastes text` }
  if (outcome === "unread") return { variant: "warning", message: `Your Mac's clipboard could not be read (${error}); pasted from this machine's instead` }
  if (outcome === "unsaved") return { variant: "error", message: `The picture from your Mac could not be kept here to attach (${error}); nothing was pasted` }
  if (outcome === "busy") return { variant: "info", message: "Still pasting the picture from your Mac" }
  return { variant: "info", message: `Nothing was pasted: over SSH, ${named} reads this machine's clipboard, not your Mac's. On your Mac run nurelcode companion install ${host ?? "HOST"} once to paste its pictures here; your terminal's Cmd+V pastes text` }
}
