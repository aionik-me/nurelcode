/**
 * The page side of the motion collector (design/motion-evidence.md §6.2; src/motion-run.js runs it).
 * Its source text runs in the page, so it uses nothing outside itself: motionMonitors is the kernel's
 * factory evaluated there, plan the run's plan and subject a function that gives the page's motion
 * subject (window.__motion). It keeps the page's own timers before the app can replace them. Per tick
 * (owned) or native frame (real) it applies the due steps, reads state(), types it, pushes the sample
 * through the monitors and keeps it for Node. A key or click step goes to Node, which dispatches it
 * and calls applied(); the owned clock waits for it.
 *
 * setup: { capture, funds, limit }. With capture, the monitors' capture requests go to Node too: the
 * best-effort ones within funds (Node sets funds() from its capture budget after each capture), and
 * the owned clock stops at a tick with a request as it stops for a key step, so Node renders and
 * captures that very tick; in real time a request wakes Node's slice at once. limit is the attempt's
 * share of the run's samples (default the plan's). Numbers only, nothing is funded and the clock never
 * stops for a picture; the eligible witnesses are still named, so Node can compare them with its own.
 */
export function motionCollector(motionMonitors, plan, subject, setup = {}) {
  const native = { setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window), frame: window.requestAnimationFrame.bind(window), now: performance.now.bind(performance) }
  const OWNED = ["pause", "step", "render", "resume"]
  // Times within a microsecond are the same time, as in the kernel.
  const EPS = 1e-6
  const capture = setup.capture === true
  const limit = Number.isInteger(setup.limit) && setup.limit > 0 ? Math.min(setup.limit, plan.limits.samples) : plan.limits.samples
  const monitors = motionMonitors(plan)
  monitors.funds(capture ? setup.funds : 0)
  const steps = plan.scenario.steps
  const stepMs = plan.scenario.stepMs
  const state = { mode: "none", paused: false, tick: 0, stepped: false, simTime: undefined, t0: undefined, count: 0, samples: [], events: [], requests: [], released: [], last: undefined,
    pending: [], handled: new Set(), waiting: [], done: false, stopped: undefined, wake: undefined, problems: [] }
  const message = (error) => { try { return String(error && typeof error === "object" && "message" in error ? error.message : error).slice(0, 200) } catch { return "unreadable error" } }
  const note = (text) => { if (state.problems.length < 16 && !state.problems.includes(text)) state.problems.push(text) }
  const target = () => { try { return subject() } catch { return undefined } }

  function capabilities() {
    const found = target()
    if (found === null || (typeof found !== "object" && typeof found !== "function")) return { subject: false, contract: [] }
    const kinds = Object.fromEntries(["state", "set", ...OWNED].map((name) => {
      try { return [name, typeof found[name]] } catch { return [name, "a getter that throws"] }
    }))
    const present = (name) => kinds[name] !== "undefined"
    const callable = (name) => kinds[name] === "function"
    return { subject: true, state: callable("state"), set: callable("set"), owned: OWNED.every(callable) ? "complete" : OWNED.some(present) ? "incomplete" : "absent",
      missing: OWNED.filter((name) => !callable(name)),
      contract: Object.keys(kinds).filter((name) => present(name) && !callable(name)).map((name) => `${name} is present but is not a function (${kinds[name]})`) }
  }

  function read() {
    const begun = native.now()
    const reading = { raw: undefined, threw: false }
    try { reading.raw = target().state() } catch { reading.threw = true }
    return { cells: monitors.type(reading.raw, reading.threw), ms: native.now() - begun }
  }

  // The signals whose typed cells differ between two reads: a number by more than half its
  // resolution (the shortest way round for a wrapped one), anything else when not the same.
  function moved(before, after) {
    return plan.signals.flatMap((signal, index) => {
      const a = before[index]
      const b = after[index]
      if (!(typeof a === "number" && typeof b === "number")) return a === b ? [] : [signal.name]
      const turn = signal.wrap ? ((a - b) % signal.wrap + signal.wrap) % signal.wrap : a - b
      return Math.abs(signal.wrap && turn > signal.wrap / 2 ? turn - signal.wrap : turn) > signal.resolution / 2 ? [signal.name] : []
    })
  }

  // Values that change within 300 ms of real time while the app is paused (§6.3).
  async function pauseCheck() {
    const before = read().cells
    await new Promise((done) => native.setTimeout(done, 300))
    return { tick: Math.max(0, state.tick - 1), moved: moved(before, read().cells) }
  }

  // Pauses the app for the owned clock; a pause check that sees a value move gives the app its loop back.
  async function own() {
    try {
      target().pause()
      state.paused = true
    } catch (error) {
      return { owned: false, reason: `pause() threw: ${message(error)}` }
    }
    const check = await pauseCheck()
    if (!check.moved.length) return { owned: true }
    resume()
    return { owned: false, reason: `${check.moved.join(", ")} moved within 300 ms after pause(), so the app's own loop still runs`, moved: check.moved }
  }

  function resume() {
    if (!state.paused) return
    state.paused = false
    try { target().resume() } catch (error) { note(`resume() threw: ${message(error)}`) }
  }

  // Real time starts at the first frame sampled, so the scenario's time 0 is an observed sample.
  function start(mode) {
    state.mode = mode
    if (mode === "real") native.frame(frame)
    return true
  }

  function setControls(values) {
    try {
      const found = target()
      if (typeof found?.set !== "function") {
        note("a step sets controls, but the subject has no set(name, value); such steps count as not applied")
        return false
      }
      Object.entries(values).forEach(([name, value]) => found.set(name, value))
      return true
    } catch (error) {
      note(`set() threw: ${message(error)}; that step counts as not applied`)
      return false
    }
  }

  // The steps due at t: named controls are set here, keys and clicks wait for Node. In owned mode
  // the clock stops until Node has dispatched them; in real mode time goes on.
  function apply(t) {
    for (const index of monitors.due(t)) {
      if (state.handled.has(index)) continue
      if (steps[index].action.kind !== "set") {
        if (!state.waiting.includes(index)) state.waiting.push(index)
        if (state.mode === "owned") return false
        continue
      }
      state.handled.add(index)
      state.pending.push({ index, applied: setControls(steps[index].action.values) })
    }
    return true
  }

  function applied(index, ok) {
    if (!state.waiting.includes(index)) return false
    state.waiting = state.waiting.filter((item) => item !== index)
    state.handled.add(index)
    state.pending.push({ index, applied: ok === true })
    return true
  }

  function stop(reason, truncated) {
    state.done = true
    state.stopped = { reason, ...(truncated ? { truncated } : {}) }
  }

  function record(t) {
    const reading = read()
    const sample = { tick: state.tick, t, cells: reading.cells, ...(state.pending.length ? { steps: state.pending } : {}) }
    state.pending = []
    const out = monitors.push(sample)
    out.requests.filter((request) => request.eligible).forEach((request) => state.events.push({ key: request.key, tick: request.tick }))
    if (capture) state.requests.push(...out.requests)
    state.released.push(...out.released)
    state.samples.push(sample)
    state.last = sample
    state.tick += 1
    state.stepped = false
    state.count += 1
    if (reading.ms > 50) return stop(`state() took ${Math.round(reading.ms)} ms, over the 50 ms it may take, so the run stopped there`)
    if (t >= monitors.until() - EPS) {
      state.done = true
      return
    }
    if (state.count >= limit) stop(`the run reached its ${limit}-sample cap`, "budget")
  }

  // step(ms) must return the new simulation time; NurelCode checks it against its own count (§5.3).
  function advance() {
    const stepped = (() => { try { return { value: target().step(stepMs) } } catch (error) { return { error } } })()
    if (stepped.error) {
      stop(`step(${stepMs}) threw: ${message(stepped.error)}`)
      return false
    }
    if (typeof stepped.value !== "number" || !Number.isFinite(stepped.value)) {
      note("step(ms) returned no simulation time, so the owned clock's time was not checked")
      return true
    }
    const expected = state.simTime === undefined ? stepped.value : state.simTime + stepMs
    state.simTime = stepped.value
    if (Math.abs(stepped.value - expected) <= EPS + 1e-9 * Math.abs(expected)) return true
    stop(`step(${stepMs}) returned the simulation time ${stepped.value}, not ${expected}: the app's clock does not follow step(ms)`)
    return false
  }

  // Owned: ticks until a key or click step, a capture request (with capture), a stop, the end or sliceMs.
  function ownedSlice(sliceMs) {
    const end = native.now() + sliceMs
    while (!state.done && native.now() < end) {
      const t = state.tick * stepMs
      if (state.tick > 0 && !state.stepped) {
        state.stepped = true
        if (!advance()) break
      }
      if (!apply(t)) break
      record(t)
      if (state.requests.length) break
    }
    return drain()
  }

  function frame() {
    if (state.done) return
    const now = native.now()
    if (state.t0 === undefined) state.t0 = now
    const t = now - state.t0
    apply(t)
    record(t)
    if ((state.waiting.length || state.requests.length || state.done) && state.wake) state.wake()
    if (!state.done) native.frame(frame)
  }

  function realSlice(sliceMs) {
    return new Promise((resolve) => {
      const finish = () => {
        native.clearTimeout(timer)
        state.wake = undefined
        resolve(drain())
      }
      const timer = native.setTimeout(finish, sliceMs)
      state.wake = finish
      if (state.done || state.waiting.length || state.requests.length) finish()
    })
  }

  function drain() {
    return { samples: state.samples.splice(0), events: state.events.splice(0), requests: state.requests.splice(0), released: state.released.splice(0), waiting: [...state.waiting],
      done: state.done, ...(state.stopped ? { stopped: state.stopped } : {}), problems: [...state.problems] }
  }

  // The end of the run, in finally: a last pause check when asked, then the app's own loop back.
  async function end(check) {
    state.done = true
    const pause = check && state.paused ? await pauseCheck() : undefined
    resume()
    return { ...(pause ? { pause } : {}), problems: [...state.problems] }
  }

  return { capabilities, own, start, run: (sliceMs) => state.mode === "owned" ? ownedSlice(sliceMs) : realSlice(sliceMs), applied, end,
    // For captures: the best-effort funds Node's budget has left, render() of the stepped state, the
    // signals that moved since the last sample (an owned capture's check, §6.3) and the scenario time
    // and latest tick (a real-time capture's bracket).
    funds(n) { monitors.funds(n); return true },
    render: () => target().render(),
    recheck: () => state.last ? moved(state.last.cells, read().cells) : [],
    now: () => ({ t: state.t0 === undefined ? 0 : native.now() - state.t0, tick: state.tick - 1 }) }
}
