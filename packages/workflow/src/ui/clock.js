// One clock for every moving leaf (avatars, spinners, the travelling message). It ticks
// only while something visible subscribes, an agent is working and motion allows it.
// Listeners must not throw (they are internal signal setters).
const FPS = { full: 8, calm: 4, off: 0 }
// Resting (nobody at the keyboard or mouse for a while), the leaves step once a second: every
// frame costs the runtime a full redraw and a garbage collection, which kept a team left working
// for hours busy at eight frames a second.
const REST_FPS = 1

export function createClock({ schedule = setInterval, cancel = clearInterval } = {}) {
  const listeners = new Set()
  const state = { tick: 0, timer: undefined, active: false, motion: "full", resting: false }
  const rate = () => state.resting ? Math.min(REST_FPS, FPS[state.motion]) : FPS[state.motion]
  const stop = () => { if (state.timer !== undefined) cancel(state.timer); state.timer = undefined }
  const sync = () => {
    const wanted = listeners.size > 0 && state.active && rate() > 0
    if (!wanted) return stop()
    if (state.timer === undefined) state.timer = schedule(() => {
      state.tick++
      for (const entry of [...listeners]) entry.listener(state.tick)
    }, 1000 / rate())
  }
  return {
    // Each subscription is its own entry, so two leaves passing the same callback do not
    // share one: unsubscribing one leaves the other ticking.
    subscribe(listener) {
      const entry = { listener }
      listeners.add(entry)
      sync()
      return () => { listeners.delete(entry); sync() }
    },
    setActive(value) { state.active = Boolean(value); sync() },
    setMotion(value) {
      // An unknown value falls back to calm so a typo never selects the costliest mode.
      const motion = FPS[value] === undefined ? "calm" : value
      if (motion === state.motion) return
      state.motion = motion
      // The interval length changes, so the running timer must be replaced, not kept.
      stop()
      sync()
    },
    setResting(value) {
      if (Boolean(value) === state.resting) return
      state.resting = Boolean(value)
      stop()
      sync()
    },
    get tick() { return state.tick },
    get running() { return state.timer !== undefined },
    get resting() { return state.resting },
    get listeners() { return listeners.size },
  }
}
