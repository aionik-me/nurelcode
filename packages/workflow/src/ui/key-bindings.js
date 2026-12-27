// A leader key's alternatives: many hold Ctrl for the second key too (Ctrl+X, then Ctrl+B), so a
// leader and a letter is also taken with Ctrl on the letter. Not h, i, j or m: a terminal sends
// those with Ctrl as Backspace, Tab, a newline and Enter. Any other key is itself alone.
export const ctrlLeader = (key) => /^<leader>[a-gkln-z]$/.test(key) ? [key, key.replace("<leader>", "<leader>ctrl+")] : [key]

// Dock hints use the same short Control notation as their local editing keys. More complex
// modifier combinations keep the runtime's spelling.
export const keyHint = (key = "") => key.replace(/\bctrl\+([a-z])(?=$|[ ,])/gi, "^$1")

// The key a full-screen view acts on, or undefined when it is none of the view's: a key with Ctrl,
// Alt or Cmd held (Ctrl+D is not d), the runtime's leader (Ctrl+X, named x) and the key after it,
// which ends the leader's chord. held is the view's own { armed } record of the leader; leader(event)
// matches it (rt.input.leader).
export function viewKey(event, held, leader) {
  const armed = held.armed
  held.armed = !armed && leader(event)
  if (armed || held.armed || event.ctrl || event.meta || event.super || event.option) return undefined
  return event.sequence === "?" ? "?" : event.name
}

// A full-screen view's action for a key runs after that key is handled (schedule), so a dialog it
// opens never receives the same key, and only if ready() still holds then: of keys read together,
// one after a key that opened a dialog or left the view does nothing (no second dialog stacked on
// the first). Esc acts at once instead: it opens nothing, and the keys after it are not the view's.
export function afterKey(ready, schedule = (fn) => setTimeout(fn, 0)) {
  return (action) => schedule(() => { if (ready()) action() })
}

// Screens, Services and Plugins own the keyboard while focused. They forward the leader chord
// to the docks because the runtime never sees it. A dialog or Esc can make a queued action stale.
export function screenKeys(props, actions, viewer) {
  const state = { armed: false, closed: false }
  const active = () => !state.closed && props.rt.dialog.depth() === 0 && props.active?.() !== false
  const later = afterKey(active)
  const stop = props.rt.input.prepend({ key(event) {
    if (!active()) return
    event.preventDefault()
    event.stopPropagation()
    const chord = state.armed
    const key = viewKey(event, state, props.rt.input.leader)
    if (chord) return props.onChord?.(event.name)
    if (!key || viewer?.run(event, later)) return
    if (key === "escape") return actions.escape()
    if (Object.hasOwn(actions, key)) later(actions[key])
  } })
  return () => { state.closed = true; stop() }
}

// Each path is a sequence of pure stroke predicates. A view owns its progress, independently of
// the runtime's leader state; reset it when the view loses focus or a dialog takes the keyboard.
export function sequenceMatcher(paths) {
  const positions = paths.map(() => 0)
  const reset = () => positions.fill(0)
  const pending = () => positions.some((position) => position > 0)
  const match = (event) => {
    const waiting = pending()
    const results = paths.map((keys, index) => {
      const next = keys[positions[index]]?.(event) ? positions[index] + 1 : positions[index] > 0 && keys[0]?.(event) ? 1 : 0
      positions[index] = next === keys.length ? 0 : next
      return next > 0 && next === keys.length ? "match" : next > 0 ? "prefix" : undefined
    })
    if (results.includes("match")) { reset(); return "match" }
    if (results.includes("prefix")) return "prefix"
    return waiting ? "cancel" : undefined
  }
  return Object.assign(match, { reset, pending, starts: (event) => paths.some((keys) => keys[0]?.(event)),
    matches: (events) => paths.some((keys) => keys.length === events.length && keys.every((key, index) => key(events[index]))),
    reserves: (events) => paths.some((keys) => events.length <= keys.length && events.every((event, index) => keys[index](event))) })
}

// A dock action has no key hint if its strokes complete or start the configured toggle.
// Hint rendering must leave any sequence the user has started untouched.
export function chordHint(binding, toggle, suffix) {
  if (!binding || toggle.matches([binding.event])) return ""
  const keys = suffix === "←→↓" ? [["left", "←"], ["right", "→"], ["down", "↓"]] : [[suffix, suffix === "<leader>" ? binding.label : suffix]]
  const shown = keys.filter(([name]) => {
    const event = name === "<leader>" ? binding.event : { name, sequence: name, ctrl: false, meta: false, shift: false, super: false }
    // Repeating the leader sends it even when it starts a longer toggle.
    if (name === "<leader>") return !toggle.matches([binding.event, event])
    return !toggle.starts(event) && !toggle.reserves([binding.event, event])
  }).map(([, label]) => label).join("")
  return shown ? `${binding.label} ${shown}` : ""
}
