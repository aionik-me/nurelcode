/** @jsxImportSource @opentui/solid */
import { ErrorBoundary, Show, createEffect, createMemo, createSignal, getOwner, onCleanup, runWithOwner, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { readFile } from "node:fs/promises"
import manifest from "../package.json"
import { startupMark } from "./startup.js"
import { TUI_SLOTS, tuiRuntime } from "./engine/ui.js"
import { DEFAULT_DESIGN } from "./design.js"
import { Loading } from "./ui/loading.jsx"
import { withTimeout } from "./timeout-signal.js"
import { loadingView, rosterCards, sessionCover, sessionPreview } from "./ui/loading-model.js"

startupMark("tui", "tui loaded")

// NurelCode's terminal UI plugin. The runtime draws nothing until every UI plugin has loaded, so this
// module stays small: it takes NurelCode's places on the screen at once, with the team coming up on
// the home screen and NurelCode's footer, and loads the full UI (src/tui-app.jsx) meanwhile, which
// starts once the runtime has answered and then draws in the same places. The launch hands over the
// design it showed its loading screen in (options.look, src/tui-config.js); motion follows it.

export default {
  id: "nurel-workflow",
  async tui(api, options) {
    startupMark("tui", "tui started")
    const roster = options?.roster ?? JSON.parse(process.env.NUREL_WORKFLOW_ROSTER ?? "null")
    if (!roster) return
    const rt = tuiRuntime(api, { ...options, moved: () => options?.move })
    const owner = getOwner()
    const [app, setApp] = createSignal()
    const [drawn, setDrawn] = createSignal(false)
    const [loaded, setLoaded] = createSignal()
    const progress = { drawn: false, loading: false, answered: false, started: false, disposed: false, timer: undefined }
    rt.lifecycle.onDispose(() => { progress.disposed = true; clearTimeout(progress.timer) })
    // A UI attached to a host (src/host.js attachHost) is handed its session here instead of starting
    // on it: the runtime's attach asks the server for that session before it draws anything, which
    // a busy host made a blank minute. Opened from here, the chat's place shows the loading view at
    // once until the session arrives; one the host no longer has leaves the home screen, saying so.
    if (options?.open && rt.route.current().view !== "session") {
      rt.route.openSession(options.open)
      void rt.sessions.info(options.open).catch((error) => {
        if (progress.disposed || error?.code !== "not_found" || rt.route.sessionID() !== options.open) return
        rt.route.openHome()
        rt.dialog.toast({ title: "NurelCode", message: `The host has no session ${options.open} any more: a message here starts a new one.`, variant: "warning", duration: 15000 })
      })
    }
    // A full UI that did not load or start says so where NurelCode's early views stand (the home
    // screen's top, the session's loading view), not only in a toast, and /retry tries again.
    const [failed, setFailed] = createSignal()
    const [attempt, setAttempt] = createSignal(0)
    const fail = (stage) => (error) => {
      if (progress.disposed) return
      const message = String(error?.message ?? error).slice(0, 200)
      setFailed(`the full UI did not ${stage}: ${message} · /retry tries again`)
      rt.dialog.toast({ title: "NurelCode", message: `The full UI did not ${stage}: ${message}. /retry tries again.`, variant: "error", duration: 15000 })
    }
    createEffect(() => {
      if (!failed()) return
      onCleanup(rt.commands([{ id: "nurel.retry-ui", title: "Retry NurelCode's UI", description: "Load and start NurelCode's full UI again, after it failed", category: "NurelCode", slash: "retry",
        run: () => { setFailed(undefined); setAttempt((value) => value + 1) } }]))
    })
    // Once something of NurelCode's is on screen, the full UI's modules load beside the runtime's
    // own start; a moment's delay lets that first frame reach the terminal first.
    createEffect(() => {
      attempt()
      if (progress.disposed || !drawn() || progress.loading) return
      progress.loading = true
      const at = Date.now()
      progress.timer = setTimeout(() => {
        progress.timer = undefined
        if (progress.disposed) return
        void import("./tui-app.jsx").then((module) => {
          if (progress.disposed) return
          startupMark("tui", "full ui loaded", { at, ms: Date.now() - at })
          setLoaded(module)
        }, (error) => {
          progress.loading = false
          fail("load")(error)
        })
      }, 30)
    })
    // The full UI starts where the plugin always started, once the runtime has answered: it reads
    // the runtime's state as it starts. Then the chat is shown.
    createEffect(() => {
      attempt()
      if (progress.disposed) return
      if (rt.answered() && !progress.answered) {
        progress.answered = true
        startupMark("tui", "runtime answered")
      }
      if (!rt.answered() || !loaded() || progress.started) return
      progress.started = true
      const full = runWithOwner(owner, () => loaded().default.start(api, options, rt))
      void Promise.resolve(full).then((started) => {
        if (progress.disposed) return
        if (started) setApp(started)
        startupMark("tui", "chat shown")
      }, (error) => {
        progress.started = false
        fail("start")(error)
      })
    })
    const guarded = (render) => (slot) => <ErrorBoundary fallback={(error) => <text fg={rt.colors.error} wrapMode="word">
      NurelCode could not draw this: {String(error?.message ?? error).slice(0, 240)}</text>}>{render(slot)}</ErrorBoundary>
    const first = (render) => (slot) => {
      if (progress.disposed) return
      if (!progress.drawn) {
        progress.drawn = true
        startupMark("tui", "tui first frame")
        setDrawn(true)
      }
      return render(slot)
    }
    const early = {
      homeLogo: () => <EarlyTeam rt={rt} options={options} roster={roster} headline={failed} />,
      homeFooter: () => <box width="100%" flexDirection="row" paddingLeft={2} paddingRight={2} paddingBottom={1}>
        <text fg={rt.colors.primary}>╱ NurelCode</text>
        <box flexGrow={1} />
        <text fg={rt.colors.textMuted}>local first · {manifest.version}</text>
      </box>,
      // A slot whose plugin draws nothing shows the runtime's own content, which in the sidebar's
      // footer is its name and version: the full UI's last line (src/tui-app.jsx) is drawn from the
      // first frame instead.
      sidebarFooter: () => <text fg={rt.colors.textMuted}><span style={{ fg: rt.colors.primary }}>● NurelCode</span> {manifest.version}</text>,
    }
    // Over whatever the overlay holds, the loading view covers a chat whose session has not arrived.
    rt.slots(Object.fromEntries(Object.keys(TUI_SLOTS).map((name) => [name, first(guarded((slot) => <>
      <Show when={name === "overlay"}><SessionLoading rt={rt} options={options} roster={roster} failed={failed} /></Show>
      <Show when={app()?.slots[name]} fallback={early[name]?.(slot)}>{(render) => render()(slot)}</Show>
    </>))])), { order: 200 })
  },
}

// The chat's place while its session has not arrived from the server: the loading view over the
// whole screen, saying how busy the host is (options.host, from src/host.js attachHost), whether
// the server has answered for the session and, after a few seconds, how long it has waited; or why
// the full UI failed (failed). A lookup that failed is asked again; once one answered either way,
// the cover ends within sessionCover's time (src/ui/loading-model.js), so nothing stays covered.
function SessionLoading(props) {
  const [uncovered, setUncovered] = createSignal()
  const [lookup, setLookup] = createSignal({})
  const current = () => props.rt.route.current().view === "session" ? props.rt.route.sessionID() : undefined
  const preview = createMemo((previous) => {
    const id = current()
    return sessionPreview(id, previous, id && props.rt.sessions.loaded(id) ? props.rt.sessions.recent(id, 4) : undefined)
  })
  const waiting = createMemo(() => {
    const sessionID = current()
    return sessionID && !props.rt.sessions.loaded(sessionID) ? { sessionID, since: Date.now() } : undefined
  }, undefined, { equals: (a, b) => a?.sessionID === b?.sessionID })
  const cover = () => sessionCover({ lookup: lookup().sessionID === waiting()?.sessionID ? lookup().result : undefined, answered: props.rt.answered(),
    agents: props.options?.host?.agents ?? 0, seconds: Math.round((Date.now() - (waiting()?.since ?? Date.now())) / 1000) })
  createEffect(() => {
    const sessionID = waiting()?.sessionID
    if (!sessionID) return
    setLookup({})
    const controller = new AbortController()
    const asking = { timer: undefined }
    const ask = () => void withTimeout(5000, (signal) => props.rt.sessions.info(sessionID, { signal }), controller.signal).then(() => "found", () => "failed").then((result) => {
      if (controller.signal.aborted) return
      setLookup({ sessionID, result })
      const retry = untrack(cover).retryAfter
      if (retry) asking.timer = setTimeout(ask, retry)
    })
    ask()
    onCleanup(() => { controller.abort(); clearTimeout(asking.timer) })
  })
  // The runtime takes the session once the server has answered for it; a busy host's long session
  // can take a while, which the view says, so the cover waits for it. The wait starts once, at the
  // first answer: a lookup that succeeds on a later try does not start it again.
  const ending = createMemo(() => cover().uncoverAfter)
  createEffect(() => {
    const sessionID = waiting()?.sessionID
    const after = ending()
    if (!sessionID || after === undefined) return
    const attempt = waiting()
    const timer = setTimeout(() => setUncovered(attempt), after)
    onCleanup(() => clearTimeout(timer))
  })
  const headline = () => props.failed() || cover().headline
  return <Show when={waiting() && uncovered() !== waiting()}>
    <Show when={!preview() || props.failed()} fallback={
      <box position="absolute" left={0} top={0} width="100%" zIndex={100} backgroundColor={props.rt.colors.background}
        flexDirection="column" paddingLeft={2} paddingRight={2}>
        <text fg={props.rt.colors.primary}>NurelCode · restoring this session…</text>
        <Show when={preview()?.text}><text fg={props.rt.colors.textMuted} wrapMode="word" maxHeight={5}>{preview()?.text}</text></Show>
      </box>
    }>
      <box position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100} backgroundColor={props.rt.colors.background}
        flexDirection="column" justifyContent="center" alignItems="center">
        <EarlyTeam rt={props.rt} options={props.options} roster={props.roster} headline={headline} />
      </box>
    </Show>
  </Show>
}

// The home screen's top while the full UI loads: the launch's team coming up in each agent's looks,
// as the launch's connection record (src/connect-status.js) follows them. headline, when given,
// says what is awaited instead, read again as the view moves.
function EarlyTeam(props) {
  const lifetime = { disposed: false }
  const design = () => props.options?.look?.design ?? DEFAULT_DESIGN
  const [tick, setTick] = createSignal(0)
  const [state, setState] = createSignal({ record: undefined, now: Date.now() })
  const every = { full: 100, calm: 250 }[process.env.NURELCODE_MOTION === "off" ? "off" : design().motion]
  const file = props.options?.connection ?? process.env.NUREL_WORKFLOW_CONNECTION
  const read = () => readFile(file, "utf8").then(JSON.parse)
    .then((record) => { if (!lifetime.disposed) setState({ record, now: Date.now() }) }).catch(() => {})
  const timers = [every && setInterval(() => setTick((value) => value + 1), every),
    file && setInterval(() => void read(), 1000),
    // The headline's seconds move without motion too.
    props.headline && setInterval(() => setState((value) => ({ ...value, now: Date.now() })), 1000)].filter(Boolean)
  if (file) void read()
  onCleanup(() => { lifetime.disposed = true; timers.forEach(clearInterval) })
  const terminal = useTerminalDimensions()
  const cards = rosterCards(props.roster, props.options?.looks ?? {}, props.options?.look?.cast)
  const view = createMemo(() => {
    const shown = loadingView({ record: state().record, cards, now: state().now, answered: props.rt.answered() })
    const headline = props.headline?.()
    return headline ? { ...shown, headline } : shown
  })
  return <Loading rt={props.rt} design={design} tick={tick} view={view} dimensions={() => ({ width: terminal().width })} />
}
