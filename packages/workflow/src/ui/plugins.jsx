/** @jsxImportSource @opentui/solid */
import { Index, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { truncateCells, padCells, stripControl } from "./cells.js"
import { windowOf } from "./layout.js"
import { screenKeys } from "./key-bindings.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { backingLine, needsLine } from "../plugins/catalog.js"

// The NurelCode plugins (src/plugins/catalog.js) as the UI follows them: their states, read every
// `cadence()` ms and at once after an add, remove or check, never two reads at once. add, remove and
// check run in this process with the catalog's own code (nurelcode plugin runs the same), one at a
// time per plugin; while one runs, its progress line is the plugin's `doing`. context is what the
// catalog reads besides (the registry file, for the model-backed plugins); add(id, extra) passes the
// model a model-backed plugin is set on. done(id, action, result) hears each that ends (result.error
// when it failed). attention() is the plugins that need the user (installing, needs attention), for
// the sidebar's line.
export function createPlugins({ cadence, onDispose, done, context = {} }) {
  const [found, setFound] = createSignal({ plugins: [], read: false, error: undefined, at: 0 })
  const [doing, setDoing] = createSignal({})
  const [checks, setChecks] = createSignal({})
  const state = { busy: false, again: false, at: 0, alive: true }
  const catalog = () => import("../plugins/catalog.js")
  const refresh = () => {
    if (!state.alive) return
    if (state.busy) return void (state.again = true)
    state.busy = true
    state.again = false
    state.at = Date.now()
    void catalog().then((module) => module.pluginStates(context)).then((plugins) => {
      if (state.alive) setFound({ plugins, read: true, error: undefined, at: Date.now() })
    }, (error) => {
      if (state.alive) setFound((before) => ({ ...before, read: true, error: error.message, at: Date.now() }))
    }).finally(() => {
      state.busy = false
      if (state.again && state.alive) refresh()
    })
  }
  const timer = setInterval(() => {
    const every = Object.keys(doing()).length ? 1000 : cadence()
    if (every && Date.now() - state.at >= every) refresh()
  }, 500)
  onDispose(() => {
    state.alive = false
    clearInterval(timer)
  })
  refresh()
  // One operation per plugin; its progress shows as it reports it.
  const run = (id, action, work) => {
    if (doing()[id]) return
    setDoing((current) => ({ ...current, [id]: { action, text: action === "add" ? "Starting the install…" : action === "remove" ? "Removing…" : "Checking…" } }))
    const progress = (text) => { if (state.alive) setDoing((current) => current[id] ? { ...current, [id]: { action, text } } : current) }
    void catalog().then((module) => work(module, progress)).then((result) => ({ result }), (error) => ({ result: { error: error.message } })).then(({ result }) => {
      if (!state.alive) return
      setDoing((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)))
      refresh()
      done?.(id, action, result)
    })
  }
  const add = (id, extra = {}) => run(id, "add", (module, progress) => module.addPlugin(id, { ...context, ...extra, progress }))
  const remove = (id) => run(id, "remove", (module) => module.removePlugin(id, context).then((folder) => ({ folder })))
  const check = (id) => run(id, "check", (module) => module.pluginHealth(id, context).then((health) => {
    setChecks((current) => ({ ...current, [id]: { ...health, at: Date.now() } }))
    return health
  }))
  const attention = createMemo(() => found().plugins.filter((plugin) => ["installing", "broken"].includes(plugin.state) || doing()[plugin.id]))
  return { found, doing, checks, refresh, add, remove, check, attention }
}

// Full screen, for /plugins: each plugin with its state, and the selected one's details: why it is
// in that state, what it needs and what backs it now, the tools agents get while it is ready, what it
// records, the last check and the progress of an add, remove or check running now. a adds the
// selected plugin (installs it, or chooses its model) and x removes it (props.onAdd, props.onRemove);
// h checks it. Every key is taken while it shows, and only while no dialog is open above it.
export function PluginsScreen(props) {
  const dimensions = props.dimensions ?? useTerminalDimensions()
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const fit = (text, cells) => truncateCells(plain(glyphs(), stripControl(String(text ?? ""))), Math.max(0, cells), glyphs().ellipsis)
  const width = () => dimensions().width - 4
  const [selectedID, setSelectedID] = createSignal()
  const rows = () => props.plugins.found().plugins
  const index = createMemo(() => Math.max(0, rows().findIndex((row) => row.id === selectedID())))
  const selected = () => rows()[index()]
  const select = (next) => setSelectedID(rows()[Math.max(0, Math.min(rows().length - 1, next))]?.id)
  const doing = () => selected() && props.plugins.doing()[selected().id]
  const actions = {
    "?": () => props.onKeys("Plugins keys", hints()),
    up: () => select(index() - 1), down: () => select(index() + 1), k: () => select(index() - 1), j: () => select(index() + 1),
    home: () => select(0), end: () => select(rows().length - 1),
    a: () => selected() && props.onAdd(selected()), x: () => selected() && props.onRemove(selected()), h: () => selected() && props.plugins.check(selected().id),
    r: () => props.plugins.refresh(), escape: () => props.onBack(),
  }
  onCleanup(screenKeys(props, actions))
  const tone = (plugin) => props.plugins.doing()[plugin.id] ? "warning" : { ready: "success", installing: "warning", broken: "error", "needs-model": "warning" }[plugin.state] ?? "textMuted"
  const label = (plugin) => props.plugins.doing()[plugin.id] ? { add: "installing", remove: "removing", check: "checking" }[props.plugins.doing()[plugin.id].action] : plugin.label
  const listHeight = () => Math.max(3, Math.min(rows().length + 1, Math.floor((dimensions().height - 6) * 0.4)))
  const span = () => windowOf(rows().length, index(), listHeight() - 1)
  const columns = () => ({ id: 12, state: 16, description: Math.max(10, width() - 28) })
  const counts = () => {
    if (props.plugins.found().error) return [`Could not read the plugins: ${props.plugins.found().error}`, "error"]
    if (!props.plugins.found().read) return ["Reading the plugins…", "textMuted"]
    const ready = rows().filter((row) => row.state === "ready").length
    return [`${ready} of ${rows().length} ready · agents get a plugin's tools only while it is ready`, "textMuted"]
  }
  const tools = () => Object.entries(selected()?.tools ?? {}).filter(([, names]) => names?.length).map(([role, names]) => `${role}: ${names.join(", ")}`).join(" · ")
  const check = () => selected() && props.plugins.checks()[selected().id]
  const hints = () => [["a", "add", actions.a], ["x", "remove", actions.x], ["h", "check", actions.h], ["r", "refresh", actions.r], [plain(glyphs(), "↑↓"), "move"], ["?", "keys", actions["?"]], ["esc", "back", actions.escape]]
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={theme().borderActive ?? theme().primary} title={fit(" PLUGINS ", Math.max(10, dimensions().width - 6))}>
      <text selectable={false} wrapMode="none" height={1} fg={colorOf(theme(), counts()[1])}>{fit(counts()[0], width())}</text>
      <Show when={props.note()}><text selectable={false} wrapMode="none" height={1} fg={colorOf(theme(), props.note().variant)}>{fit(props.note().text, width())}</text></Show>
      <box flexDirection="column" height={listHeight()} flexShrink={0} onMouseScroll={(event) => {
        const step = { up: -1, down: 1 }[event.scroll?.direction]
        if (step) select(index() + step)
      }}>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}><b>{padCells("PLUGIN", columns().id)}{padCells("STATE", columns().state)}{"WHAT IT DOES"}</b></text>
        <Index each={rows().slice(span().start, span().end)}>{(row) => {
          const chosen = () => row().id === selected()?.id
          return <box height={1} backgroundColor={chosen() ? theme().backgroundElement : undefined} onMouseUp={props.rt.input.click(() => setSelectedID(row().id))}>
            <text selectable={false} wrapMode="none">
              <span style={{ fg: chosen() ? theme().primary : theme().accent }}>{padCells(`${chosen() ? plain(glyphs(), "▸") : " "}${row().id}`, columns().id)}</span>
              <span style={{ fg: colorOf(theme(), tone(row())) }}>{padCells(fit(label(row()), columns().state - 1), columns().state)}</span>
              <span style={{ fg: theme().text }}>{fit(row().description, columns().description)}</span>
            </text>
          </box>
        }}</Index>
      </box>
      <Show when={selected()}>
        <box flexDirection="column" flexGrow={1} border={["top"]} borderColor={theme().border}>
          <text selectable={false} wrapMode="none" height={1}>
            <span style={{ fg: theme().primary }}><b>{fit(selected().title, 24)}</b></span>
            <span style={{ fg: colorOf(theme(), tone(selected())) }}>{fit(`  ${label(selected())}`, width() - 24)}</span>
          </text>
          <Show when={doing()}><Detail label="now" text={doing().text} theme={theme} fit={fit} width={width} tone="warning" /></Show>
          <Index each={String(selected().detail ?? "").split("\n").filter(Boolean)}>{(line, position) => <Detail label={position === 0 ? "why" : ""} text={line()} theme={theme} fit={fit} width={width} />}</Index>
          <Detail label={selected().needs?.install ? "a adds" : "needs"} text={selected().needs ? needsLine(selected().needs) : ""} theme={theme} fit={fit} width={width} />
          <Show when={selected().backing}><Detail label="backed by" text={backingLine(selected().backing)} theme={theme} fit={fit} width={width} tone="success" /></Show>
          <Show when={tools()}><Detail label="tools" text={`${tools()} (while ready)`} theme={theme} fit={fit} width={width} /></Show>
          <Show when={selected().artifacts?.length}><Detail label="records" text={selected().artifacts.map((artifact) => artifact.label).join("; ")} theme={theme} fit={fit} width={width} /></Show>
          <Show when={check()}><Detail label="check" text={`${check().ok ? "passed" : "failed"}: ${check().detail}`} theme={theme} fit={fit} width={width} tone={check().ok ? "success" : "error"} /></Show>
        </box>
      </Show>
      <box height={1} flexShrink={0}>
        <KeyHints theme={theme()} click={props.rt.input.click} width={width()} keep={2} keys={hints()} />
      </box>
    </DesignBox>
  </box>
}

function Detail(props) {
  return <text selectable={false} wrapMode="none" height={1}>
    <span style={{ fg: props.theme().textMuted }}>{padCells(props.label, 10)}</span>
    <span style={{ fg: props.tone ? colorOf(props.theme(), props.tone) : props.theme().text }}>{props.fit(props.text, props.width() - 10)}</span>
  </text>
}
