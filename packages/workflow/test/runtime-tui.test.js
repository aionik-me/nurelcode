import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { Writable } from "node:stream"
import { createServer } from "node:http"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { MOUSE_SEQUENCES, copyText, osc52, tuiRuntime, TUI_SLOTS, TUI_COMMANDS, TUI_EXPECTATIONS } from "../src/engine/ui.js"
import { keyBytes } from "../src/ui/terminal-model.js"
import { UPDATE_COMMAND } from "../src/ui/update-model.js"

test("a retired keybind API is refused rather than selected as a terminal backend", async () => {
  const { tuiProfile } = await import("../src/engine/ui.js")
  assert.throws(() => tuiProfile({ app: { version: "1.4.3" }, keybind: {} }), /unsupported|keymap/)
})

// The current terminal API at its SDK boundary; all shared UI behavior uses keymap layers.
const runtime1194 = () => {
  const seen = { layers: [], dispatched: [], toasts: [], kv: new Map(), native: [], slots: [], dialog: [], disposers: [] }
  const errors = new EventEmitter()
  const nativeTheme = { namespace: "palette", name: "theme.switch", title: "Switch theme", slashName: "themes", category: "System", run: () => seen.native.push("theme") }
  const api = {
    app: { version: "1.19.4" },
    keymap: {
      registerLayer(layer) {
        if (layer.bindings?.some((binding) => binding.key === "refused")) errors.emit("error", { code: "register-layer-failed", message: "Invalid key: refused" })
        seen.layers.push(layer)
        return () => seen.layers.splice(seen.layers.indexOf(layer), 1)
      },
      getCommands: (query) => [nativeTheme].filter(query.filter),
      dispatchCommand: (name, options) => { seen.dispatched.push(options ? [name, options] : name); return { ok: true } },
      on: (name, fn) => { errors.on(name, fn); return () => errors.off(name, fn) },
      parseKeySequence: (key) => key.replace("<leader>", "<leader> ").split(" ").map((part) => ({ display: part === "<leader>" ? "ctrl+x" : part })),
      createKeyMatcher: (key) => (event) => key === `${event.ctrl ? "ctrl+" : ""}${event.name}`,
    },
    keys: { formatSequence: (parts) => parts.map((part) => part.display).join(" ") },
    tuiConfig: { keybinds: { get: (command) => ({ leader: [{ key: "ctrl+x" }], "prompt.paste": [{ key: "ctrl+v", preventDefault: false }], "input.submit": [{ key: "return" }],
      "agent.list": [{ key: "<leader>a" }], "session.sidebar.toggle": [{ key: "<leader>b,<leader>ctrl+b" }] })[command] ?? [] } },
    slots: { register: (plugin) => { seen.slots.push(plugin); return "nurel-workflow:slots" } },
    ui: {
      dialog: { replace: (render, onClose) => seen.dialog.push(["replace", render, onClose]), setSize: (size) => seen.dialog.push(["size", size]),
        clear: () => seen.dialog.push(["clear"]), depth: 0, open: false },
      toast: (toast) => seen.toasts.push(toast),
      DialogSelect: () => "select", DialogPrompt: () => "prompt", DialogConfirm: () => "confirm",
    },
    kv: { get: (key, fallback) => seen.kv.has(key) ? seen.kv.get(key) : fallback, set: (key, value) => seen.kv.set(key, value) },
    renderer: Object.assign(new EventEmitter(), { keyInput: new EventEmitter() }),
    lifecycle: { signal: new AbortController().signal, onDispose: (fn) => { seen.disposers.push(fn); return () => {} } },
  }
  const press = (name) => {
    const event = { name, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true } }
    const taken = seen.layers.filter((item) => item.enabled === undefined || item.enabled === true || (typeof item.enabled === "function" && item.enabled()))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)).flatMap((item) => item.bindings?.filter((binding) => binding.key === name) ?? [])
      .some((binding) => binding.cmd({ event }) !== false)
    if (!taken) api.renderer.keyInput.emit("keypress", event)
    return { event, taken }
  }
  return { api, seen, press }
}

test("a detached adapter click factory keeps selection and defers ordinary focus actions", async () => {
  const { api } = runtime1194()
  const state = { selected: "copied text", focus: "chat", calls: [] }
  api.renderer.getSelection = () => ({ getSelectedText: () => state.selected })
  api.renderer.clearSelection = () => state.calls.push("clear")
  const factory = tuiRuntime(api).input.click
  const click = factory(() => { state.focus = "terminal"; state.calls.push("focus") })
  const event = { stopPropagation: () => state.calls.push("stop") }
  click(event)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(state.focus, "chat", "copying a selection cannot switch the keyboard destination")
  assert.deepEqual(state.calls, [])
  state.selected = ""
  click(event)
  assert.equal(state.focus, "chat", "the mouse release finishes before focus changes")
  assert.deepEqual(state.calls, ["clear", "stop"])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(state.focus, "terminal")
  assert.deepEqual(state.calls, ["clear", "stop", "focus"])
})

test("adapter colors read the current palette lazily and retain live theme replacements", () => {
  const { api } = runtime1194()
  const state = { current: { warning: { color: "yellow" } }, reads: 0 }
  api.theme = { get current() { state.reads++; return state.current } }
  const rt = tuiRuntime(api)
  assert.equal(state.reads, 0, "creating the adapter must not freeze or observe a palette")
  assert.equal(rt.colors.warning, state.current.warning)
  const prior = state.current.warning
  state.current = { warning: { color: "orange" } }
  assert.equal(rt.colors.warning, state.current.warning)
  assert.notEqual(rt.colors.warning, prior)
  assert.equal(state.reads, 3)
})



test("theme readiness and selection stay lazy and follow context changes", () => {
  const { api } = runtime1194()
  const state = { ready: false, selected: "nurelcode", reads: 0 }
  api.theme = {
    get ready() { state.reads++; return state.ready },
    get selected() { state.reads++; return state.selected },
  }
  const rt = tuiRuntime(api)
  assert.equal(state.reads, 0, "construction must not observe or freeze the host's theme context")
  assert.equal(rt.themes.ready, false)
  assert.equal(rt.themes.selected, "nurelcode")
  assert.equal(state.reads, 2)
  assert.ok(!TUI_EXPECTATIONS.missing(api, rt.profile).includes("theme.ready"), "false readiness is a valid state, not a missing member")
  state.ready = true
  state.selected = "paper"
  assert.equal(rt.themes.ready, true)
  assert.equal(rt.themes.selected, "paper")
  api.theme = { ready: false, selected: "castle-keep" }
  assert.equal(rt.themes.ready, false, "resetting the host context must not leave stale readiness")
  assert.equal(rt.themes.selected, "castle-keep")
  delete api.theme.ready
  assert.ok(TUI_EXPECTATIONS.missing(api, rt.profile).includes("theme.ready"))
})

test("theme installation and selection preserve host results and failures", async () => {
  const { api } = runtime1194()
  const installed = Promise.resolve()
  const failure = new Error("theme fixture not found")
  api.theme = {
    calls: [],
    install(file) { this.calls.push(["install", file]); return file === "missing.json" ? Promise.reject(failure) : installed },
    set(name) { this.calls.push(["select", name]); return name !== "missing" },
    has(name) { this.calls.push(["has", name]); return name === "nurelcode" },
  }
  const rt = tuiRuntime(api)
  const install = rt.themes.install
  const select = rt.themes.select
  const has = rt.themes.has
  assert.equal(install("theme.json"), installed, "the caller keeps the exact installation promise")
  await installed
  await assert.rejects(install("missing.json"), (error) => error === failure)
  assert.equal(select("missing"), false, "an unknown theme must remain a refusal")
  assert.equal(select("nurelcode"), true)
  assert.equal(has("nurelcode"), true)
  assert.equal(has("missing"), false)
  assert.deepEqual(api.theme.calls, [["install", "theme.json"], ["install", "missing.json"],
    ["select", "missing"], ["select", "nurelcode"], ["has", "nurelcode"], ["has", "missing"]])
})

test("moved-session navigation reads its directory before routing and leaves current-project task views available", async () => {
  const { api } = runtime1194()
  const routes = []
  const notices = []
  const pending = Promise.withResolvers()
  api.state = { path: { directory: "/new/project" } }
  api.route = { current: { name: "home" }, navigate: (...args) => routes.push(args) }
  api.ui = { toast: (notice) => notices.push(notice) }
  api.client = { session: { get: () => pending.promise } }
  const rt = tuiRuntime(api, { moved: () => ({ from: "/old/project", to: "/new/project" }) })
  const opening = rt.route.openSession("ses_old")
  assert.deepEqual(routes, [], "routing does not initialize the old missing directory before metadata arrives")
  pending.resolve({ data: { id: "ses_old", directory: "/old/project" } })
  assert.equal(await opening, false)
  assert.deepEqual(routes, [])
  assert.match(notices[0].message, /old\/project.*new\/project.*Start a new main session.*continue_from/s)
  api.client.session.get = async () => ({ data: { id: "ses_task", directory: "/new/project/.nurel/worktrees/task-one" } })
  await rt.route.openSession("ses_task")
  assert.deepEqual(routes, [["session", { sessionID: "ses_task" }]])
  const late = Promise.withResolvers()
  api.client.session.get = () => late.promise
  const obsolete = rt.route.openSession("ses_late")
  rt.route.openHome()
  late.resolve({ data: { id: "ses_late", directory: "/new/project" } })
  assert.equal(await obsolete, false)
  assert.deepEqual(routes, [["session", { sessionID: "ses_task" }], ["home"]], "a late metadata read cannot reopen a session after Home")
  api.client.session.get = async () => ({ data: { id: "ses_unrelated", directory: "/old/project-other" } })
  await rt.route.openSession("ses_unrelated")
  assert.deepEqual(routes.at(-1), ["session", { sessionID: "ses_unrelated" }], "a sibling whose name shares the old root's prefix is not refused")
})

test("unmoved session opens navigate immediately without a native metadata call", () => {
  const { api } = runtime1194()
  const routes = []
  api.state = { path: { directory: "/current/project" } }
  api.route = { navigate: (...args) => { routes.push(args); return "opened" } }
  api.client = { session: { get: () => assert.fail("an unmoved session open must not read metadata") } }
  const rt = tuiRuntime(api, { moved: () => undefined })
  assert.equal(rt.route.openSession("ses_current"), "opened")
  assert.deepEqual(routes, [["session", { sessionID: "ses_current" }]])
})

test("reopening a session leaves it for the home screen and comes back, unless another navigation came between", async () => {
  const { api } = runtime1194()
  const routes = []
  api.route = { current: { name: "session", params: { sessionID: "ses_main" } },
    navigate(name, params) { routes.push(params ? [name, params] : [name]); api.route.current = { name, params } } }
  api.state = { session: { messages: (id) => id === "ses_main" ? [{ role: "user", agent: "nurel", model: { providerID: "nurel", modelID: "deepseek" } }, { role: "assistant" }] : [] } }
  const rt = tuiRuntime(api)
  assert.deepEqual(rt.route.promptSeen(), { sessionID: "ses_main", agent: "nurel", model: "nurel/deepseek" })
  rt.route.reopen("ses_main")
  assert.deepEqual(routes, [["home"]], "the session view closes at once")
  assert.deepEqual(rt.route.promptSeen(), { sessionID: undefined }, "the home screen has no session")
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(routes, [["home"], ["session", { sessionID: "ses_main" }]])
  routes.length = 0
  rt.route.reopen("ses_main")
  rt.route.openSession("ses_other")
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(routes, [["home"], ["session", { sessionID: "ses_other" }]], "a session opened meanwhile stays on screen")
})

test("a metadata failure in a moved project keeps the actionable toast and never navigates", async () => {
  const { api, seen } = runtime1194()
  api.state = { path: { directory: "/new/project" } }
  api.route = { navigate: () => assert.fail("unverified moved session must not navigate") }
  api.client = { session: { get: async () => { throw new Error("temporary metadata failure") } } }
  const rt = tuiRuntime(api, { moved: () => ({ from: "/old/project", to: "/new/project" }) })
  assert.equal(await rt.route.openSession("ses_old"), false)
  assert.match(seen.toasts[0].message, /Cannot reopen.*Start a new main session/)
})

test("route reads stay live while owned snapshots preserve the identity of queued work", () => {
  const { api } = runtime1194()
  const state = { route: { name: "session", params: { sessionID: "ses_one", hostOnly: true } }, reads: 0, navigation: [] }
  api.route = {
    get current() { state.reads++; return state.route },
    navigate(view, params) { assert.equal(this, api.route); state.navigation.push([view, params]); return "navigated" },
  }
  const rt = tuiRuntime(api)
  assert.equal(state.reads, 0, "adapter construction must not observe or freeze the current route")
  const current = rt.route.current
  const sessionID = rt.route.sessionID
  const open = rt.route.openSession
  const scheduled = current()
  assert.deepEqual(scheduled, { view: "session", sessionID: "ses_one" })
  assert.equal(sessionID(), "ses_one")
  state.route.params.sessionID = "ses_two"
  state.route.name = "inspector"
  assert.deepEqual(scheduled, { view: "session", sessionID: "ses_one" }, "in-place host mutation cannot rewrite a queued action's identity")
  assert.deepEqual(current(), { view: "inspector", sessionID: "ses_two" })
  assert.equal(sessionID(), "ses_two")
  const copied = current()
  copied.view = "local-only"
  copied.sessionID = "local-only"
  assert.equal(state.route.name, "inspector")
  assert.equal(state.route.params.sessionID, "ses_two", "a view cannot mutate host routing through a snapshot")
  state.route = { name: "home" }
  assert.deepEqual(current(), { view: "home", sessionID: undefined })
  assert.equal(sessionID(), undefined)
  state.route = { name: "session", params: { sessionID: "" } }
  assert.equal(sessionID(), "", "the adapter must not invent a different session value")
  assert.equal(open("ses_three"), "navigated")
  assert.deepEqual(state.navigation, [["session", { sessionID: "ses_three" }]])
})

test("terminal services read current dimensions and keep title and image output on the host", () => {
  const { api } = runtime1194()
  const written = []
  const rt = tuiRuntime(api)
  assert.ok(TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.width"))
  assert.ok(TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.height"))
  Object.assign(api.renderer, {
    width: 100, height: 35,
    setTerminalTitle(value) { this.title = value },
    writeOut(sequence) { written.push([this, sequence]); return sequence.length },
  })
  const size = rt.terminal.size
  const title = rt.terminal.title
  const write = rt.terminal.write
  assert.deepEqual(size(), { width: 100, height: 35 })
  api.renderer.width = 70
  api.renderer.height = 20
  assert.deepEqual(size(), { width: 70, height: 20 }, "a resize must not leave cached dimensions")
  assert.ok(!TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.width"))
  assert.ok(!TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.height"))
  title("NurelCode · images")
  assert.equal(api.renderer.title, "NurelCode · images")
  const sequence = "\x1b_Ga=d\x1b\\"
  assert.equal(write(sequence), sequence.length)
  assert.deepEqual(written, [[api.renderer, sequence]], "image protocol bytes must not be rewritten")
  delete api.renderer.writeOut
  assert.equal(write(sequence), undefined, "raw terminal output remains optional")
})

test("exit output decoration preserves destroy arguments, stream callbacks, bytes and backpressure", async (t) => {
  const { api } = runtime1194()
  const rt = tuiRuntime(api)
  assert.ok(TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.destroy"))
  const state = { writes: [], transformed: [], finish: undefined, arguments: undefined, callbacks: [] }
  const stream = new Writable({ highWaterMark: 1, decodeStrings: false,
    write(chunk, encoding, callback) { state.writes.push([chunk, encoding]); state.finish = callback },
  })
  t.after(() => stream.destroy())
  const original = stream.write
  api.renderer.destroy = function (...args) {
    assert.equal(this, api.renderer)
    state.arguments = args
    stream.write = original
    return "destroyed"
  }
  assert.ok(!TUI_EXPECTATIONS.missing(api, rt.profile).includes("renderer.destroy"))
  const decorate = rt.terminal.decorateExit
  assert.equal(decorate((chunk) => {
    state.transformed.push(chunk)
    return typeof chunk === "string" ? chunk.toUpperCase() : chunk
  }, stream), true)
  const installed = api.renderer.destroy
  assert.equal(tuiRuntime(api).terminal.decorateExit(() => "duplicate", stream), false)
  assert.equal(api.renderer.destroy, installed)
  assert.equal(stream.write, original, "a live TUI's output handler must remain untouched")
  assert.equal(api.renderer.destroy("reason", 9), "destroyed")
  assert.deepEqual(state.arguments, ["reason", 9])
  assert.equal(stream.write("abc", "utf8", (error) => state.callbacks.push(error)), false)
  assert.deepEqual(state.writes, [["ABC", "utf8"]])
  assert.deepEqual(state.callbacks, [])
  state.finish()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(state.callbacks.length, 1)
  assert.ifError(state.callbacks[0])
  const bytes = Buffer.from([0, 1, 255])
  assert.equal(stream.write(bytes), false)
  assert.equal(state.writes[1][0], bytes)
  assert.deepEqual(state.transformed, ["abc", bytes])
  state.finish()
  await new Promise((resolve) => stream.end(resolve))
})

for (const raw of [true, false]) test(`activity observation preserves input and removes only its listeners (${raw ? "raw bytes" : "key/paste fallback"})`, () => {
  const { api } = runtime1194()
  const renderer = api.renderer
  renderer.stdin = raw ? new EventEmitter() : undefined
  const events = []
  const input = raw ? renderer.stdin : renderer.keyInput
  const kind = raw ? "data" : "keypress"
  const original = (event) => events.push(["original", event])
  input.on(kind, original)
  const stop = tuiRuntime(api).input.onActivity((event) => events.push(["activity", event]))
  assert.equal(input.listeners(kind)[0], original, "observation must not precede the existing input handler")
  const event = { defaultPrevented: false, stopped: false }
  input.emit(kind, event)
  assert.deepEqual(events, [["original", event], ["activity", event]])
  assert.deepEqual(event, { defaultPrevented: false, stopped: false })
  events.length = 0
  renderer.keyInput.emit("paste", event)
  assert.deepEqual(events, raw ? [] : [["activity", event]])
  events.length = 0
  renderer.emit("resize", event)
  assert.deepEqual(events, [["activity", event]])
  assert.equal(renderer.keyInput.listenerCount("keypress"), raw ? 0 : 2)
  assert.equal(renderer.keyInput.listenerCount("paste"), raw ? 0 : 1)
  // Disposal must detach the original subscription even if the host changes its renderer.
  api.renderer = new EventEmitter()
  stop()
  stop()
  assert.deepEqual(input.listeners(kind), [original])
  assert.equal(renderer.listenerCount("resize"), 0)
  assert.equal(renderer.keyInput.listenerCount("paste"), 0)
})

test("slots register under the runtime's names, each beside-the-session slot reading the session on screen as it changes", () => {
  const { api, seen } = runtime1194()
  const rendered = []
  const dispose = tuiRuntime(api).slots({ homeLogo: () => "logo", promptRight: (slot) => rendered.push(slot) && slot, overlay: () => "app" }, { order: 200 })
  assert.equal(seen.slots[0].order, 200)
  assert.deepEqual(Object.keys(seen.slots[0].slots), [TUI_SLOTS.homeLogo, TUI_SLOTS.promptRight, TUI_SLOTS.overlay])
  assert.deepEqual(Object.keys(seen.slots[0].slots), ["home_logo", "session_prompt_right", "app"])
  assert.equal(seen.slots[0].slots.home_logo({}, {}), "logo")
  const value = { session_id: "ses_a" }
  const slot = seen.slots[0].slots.session_prompt_right({}, value)
  assert.equal(slot.sessionID, "ses_a")
  value.session_id = "ses_b"
  assert.equal(slot.sessionID, "ses_b", "read when used, so the slot follows the runtime's props")
  // The runtime returns an id, not a disposer: nothing is registered for disposal and the result is a no-op.
  assert.equal(seen.disposers.length, 0)
  assert.equal(typeof dispose, "function")
  assert.throws(() => tuiRuntime(api).slots({ sidebar_content: () => "" }), /Unknown TUI slot: sidebar_content/)
})

test("prepended key and paste listeners run before the runtime's own and come off with the returned function", () => {
  const { api } = runtime1194()
  const rt = tuiRuntime(api)
  const order = []
  api.renderer.keyInput.on("keypress", () => order.push("runtime"))
  api.renderer.keyInput.on("paste", () => order.push("runtime paste"))
  const first = rt.input.prepend({ key: () => order.push("first") })
  const stop = rt.input.prepend({ key: () => order.push("view"), paste: () => order.push("view paste") })
  api.renderer.keyInput.emit("keypress", {})
  api.renderer.keyInput.emit("paste", {})
  assert.deepEqual(order, ["view", "first", "runtime", "view paste", "runtime paste"], "the last one added runs first, all before the runtime")
  stop()
  first()
  order.length = 0
  api.renderer.keyInput.emit("keypress", {})
  api.renderer.keyInput.emit("paste", {})
  assert.deepEqual(order, ["runtime", "runtime paste"])
  assert.deepEqual([api.renderer.keyInput.listenerCount("keypress"), api.renderer.keyInput.listenerCount("paste")], [1, 1])
})

test("editor changes are observed without replacing content handlers or taking key and paste input", () => {
  const { api } = runtime1194()
  const rt = tuiRuntime(api)
  const calls = []
  const native = () => calls.push("native")
  const editor = { editBuffer: new EventEmitter(), onContentChange: native }
  editor.editBuffer.on("content-changed", native)
  const stop = rt.input.onEditorChange(editor, () => calls.push("observer"))
  editor.editBuffer.emit("content-changed")
  assert.deepEqual(calls, ["native", "observer"])
  assert.equal(editor.onContentChange, native)
  assert.deepEqual([api.renderer.keyInput.listenerCount("keypress"), api.renderer.keyInput.listenerCount("paste")], [0, 0])
  stop()
  stop()
  editor.editBuffer.emit("content-changed")
  assert.deepEqual(calls, ["native", "observer", "native"])
  const destroyed = rt.input.onEditorChange(editor, () => calls.push("late"))
  editor.isDestroyed = true
  editor.editBuffer.emit("content-changed")
  assert.equal(calls.includes("late"), false)
  destroyed()
  assert.equal(typeof rt.input.onEditorChange(undefined, () => {}), "function")
})

test("a paste handed to the chat prompt goes through its own paste handler, then its default unless that took it", () => {
  const { api } = runtime1194()
  const rt = tuiRuntime(api)
  const calls = []
  const prompt = { plainText: "draft", onPaste(event) { calls.push(["onPaste", this === prompt, event.bytes]) }, handlePaste: (event) => calls.push(["handlePaste", event.bytes]) }
  const event = { bytes: "/tmp/shot.png", defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  assert.equal(rt.input.isEditor(prompt), true)
  assert.equal(rt.input.isEditor({ ...prompt, isDestroyed: true }), false)
  assert.equal(rt.input.isEditor({ focus: () => {} }), false, "a box holding the keys has no text of its own")
  rt.input.paste(prompt, event)
  assert.deepEqual(calls, [["onPaste", true, "/tmp/shot.png"], ["handlePaste", "/tmp/shot.png"]])
  assert.equal(event.defaultPrevented, true, "never left for the box that had it")
  const taken = { bytes: "", defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  calls.length = 0
  rt.input.paste({ plainText: "", onPaste: (paste) => paste.preventDefault(), handlePaste: () => calls.push("default") }, taken)
  assert.deepEqual(calls, [])
  const box = {}
  const handler = () => {}
  rt.input.catchPaste(box, handler)
  assert.equal(box.onPaste, handler)
  const focused = []
  const stop = rt.input.onFocus((element) => focused.push(element))
  api.renderer.emit("focused_editor", prompt)
  stop()
  api.renderer.emit("focused_editor", prompt)
  assert.deepEqual(focused, [prompt])
  api.renderer.currentFocusedRenderable = prompt
  assert.equal(rt.input.focused(), prompt)
  assert.deepEqual([rt.input.leader({ ctrl: true, name: "x" }), rt.input.leader({ ctrl: false, name: "x" })], [true, false])
})

test("a dialog opens at the size asked for after replacing the one open, and closes through the runtime", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api)
  const render = () => "dialog"
  const closed = []
  rt.dialog.open(render, { size: "xlarge", onClose: () => closed.push("dialog") })
  rt.dialog.close()
  assert.deepEqual(seen.dialog.map((entry) => entry.slice(0, 2)), [["replace", render], ["size", "xlarge"], ["clear"]])
  // The runtime calls a dialog's onClose as it leaves the stack.
  seen.dialog[0][2]()
  assert.deepEqual(closed, ["dialog"])
  assert.deepEqual([rt.dialog.Select(), rt.dialog.Prompt(), rt.dialog.Confirm(), rt.dialog.depth(), rt.dialog.isOpen()], ["select", "prompt", "confirm", 0, false])
})

test("NurelCode's dialog on screen is known until it leaves the stack, and one that steps aside to open again keeps its onClose", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api)
  const closed = []
  const settings = { size: "large", onClose: () => closed.push("manager") }
  rt.dialog.open("manager", settings)
  assert.deepEqual(rt.dialog.current(), { render: "manager", settings, kept: false })
  // A permission prompt waits: the dialog steps aside, and the runtime's clear runs its onClose.
  rt.dialog.close({ keep: true })
  seen.dialog.find(([kind, value]) => kind === "replace" && value === "manager")[2]()
  assert.deepEqual([closed, rt.dialog.current()], [[], undefined])
  // Opened again once it is answered, it ends as before when the user closes it.
  rt.dialog.open("manager", settings)
  rt.dialog.close()
  seen.dialog.filter(([kind, value]) => kind === "replace" && value === "manager").at(-1)[2]()
  assert.deepEqual([closed, rt.dialog.current()], [["manager"], undefined])
  // A dialog of the runtime's own replacing NurelCode's (its replace runs the previous onClose) leaves none of NurelCode's on screen.
  rt.dialog.open("help", {})
  seen.dialog.filter(([kind, value]) => kind === "replace" && value === "help").at(-1)[2]()
  assert.equal(rt.dialog.current(), undefined)
})

test("the runtime's asks are followed in every session that asks, told shown only where the runtime draws its prompt, and answered in their session's folder", async () => {
  const { api } = runtime1194()
  const listeners = new Map()
  const replies = []
  const sessions = { ses_main: { id: "ses_main", title: "Fix the login form", directory: "/project" }, ses_child: { id: "ses_child", parentID: "ses_main", title: "code-review: background review", directory: "/project" },
    ses_grand: { id: "ses_grand", parentID: "ses_child", title: "nested" }, ses_other: { id: "ses_other", title: "Another chat", directory: "/other" } }
  const early = { id: "per_0early", sessionID: "ses_other", permission: "bash", patterns: ["sudo true"] }
  const permissions = { ses_other: [early] }
  const questions = {}
  Object.assign(api, {
    event: { on: (type, fn) => { listeners.set(type, fn); return () => listeners.delete(type) } },
    client: {
      permission: { list: async () => ({ data: [early] }), reply: async (body) => { replies.push(body); return body.requestID === "per_gone" ? { error: { name: "NotFound" } } : { data: true } } },
      question: { list: async () => ({ data: [] }) },
    },
    route: { current: { name: "session", params: { sessionID: "ses_main" } } },
    state: { session: { get: (id) => sessions[id], permission: (id) => permissions[id] ?? [], question: (id) => questions[id] ?? [],
      messages: (id) => id === "ses_main" ? [{ role: "user", agent: "nurel" }, { role: "assistant", agent: "nurel" }] : [] } },
  })
  const rt = tuiRuntime(api)
  const changes = []
  const stop = rt.asks.onChange(() => changes.push(rt.asks.waiting().map((ask) => ask.id)))
  await new Promise((resolve) => setImmediate(resolve))
  // Asked before this UI started: found once, at start.
  assert.deepEqual(changes, [["per_0early"]])
  const asked = (item) => {
    permissions[item.sessionID] = [...permissions[item.sessionID] ?? [], item]
    listeners.get("permission.asked")({ type: "permission.asked", properties: item })
  }
  asked({ id: "per_1main", sessionID: "ses_main", permission: "external_directory", patterns: ["/etc/*"] })
  asked({ id: "per_2child", sessionID: "ses_child", permission: "bash", patterns: ["git init /tmp/x"] })
  asked({ id: "per_3grand", sessionID: "ses_grand", permission: "bash", patterns: ["sudo true"] })
  questions.ses_main = [{ id: "que_4", sessionID: "ses_main", questions: [{ question: "Which port?" }] }]
  listeners.get("question.asked")({ type: "question.asked", properties: questions.ses_main[0] })
  const waiting = rt.asks.waiting()
  assert.deepEqual(waiting.map((ask) => [ask.id, ask.kind]), [["per_0early", "permission"], ["per_1main", "permission"], ["per_2child", "permission"], ["per_3grand", "permission"], ["que_4", "question"]])
  assert.deepEqual(waiting[4].questions, ["Which port?"])
  // The runtime's prompt describes its own tools' asks; one of NurelCode's it names by its permission alone.
  assert.deepEqual(waiting.map((ask) => rt.asks.described(ask)), [true, true, true, true, true])
  assert.equal(rt.asks.described({ id: "per_9", kind: "permission", sessionID: "ses_main", permission: "git_init", patterns: [] }), false)
  const shown = () => waiting.filter((ask) => rt.asks.shown(ask)).map((ask) => ask.id)
  // Main's chat shows its own and its direct children's, never a grandchild's or another chat's.
  assert.deepEqual(shown(), ["per_1main", "per_2child", "que_4"])
  // The runtime draws no prompt in a child's chat, nor on the home screen.
  api.route.current = { name: "session", params: { sessionID: "ses_child" } }
  assert.deepEqual(shown(), [])
  api.route.current = { name: "home", params: {} }
  assert.deepEqual(shown(), [])
  api.route.current = { name: "session", params: { sessionID: "ses_other" } }
  assert.deepEqual(shown(), ["per_0early"])
  assert.deepEqual(rt.asks.origin(waiting[1]), { title: "Fix the login form", agent: "nurel", chat: "ses_main" })
  // A direct child's prompt shows in its parent's chat.
  assert.deepEqual(rt.asks.origin(waiting[2]), { title: "code-review: background review", agent: undefined, chat: "ses_main" })
  await rt.asks.reply(waiting[0], "once")
  await rt.asks.reply(waiting[3], "reject")
  assert.deepEqual(replies, [{ requestID: "per_0early", reply: "once", directory: "/other" }, { requestID: "per_3grand", reply: "reject" }])
  await assert.rejects(rt.asks.reply({ id: "per_gone", sessionID: "ses_main" }, "once"), /did not take the answer/)
  // A session whose asks were all answered is forgotten, so a long-lived screen keeps no set of every
  // session that ever asked; one that asks again is followed again.
  delete permissions.ses_other
  delete permissions.ses_grand
  rt.asks.waiting()
  const read = []
  const reading = api.state.session.permission
  api.state.session.permission = (id) => { read.push(id); return reading(id) }
  rt.asks.waiting()
  assert.deepEqual(read.toSorted(), ["ses_child", "ses_main", "ses_other"], "the screen's own session, and those still asking")
  asked({ id: "per_5grand", sessionID: "ses_grand", permission: "bash", patterns: ["ls"] })
  assert.deepEqual(rt.asks.waiting().map((ask) => ask.id).filter((id) => id.includes("grand")), ["per_5grand"])
  stop()
  assert.equal(listeners.size, 0)
})

test("a runtime command runs by the runtime's own name: the model list opens for /models", () => {
  const { api, seen } = runtime1194()
  tuiRuntime(api).trigger(TUI_COMMANDS.models)
  assert.deepEqual(seen.dispatched, ["model.list"])
})



test("the terminal uses the current minor profile and records unknown versions without a legacy API fallback", async () => {
  const { tuiProfile, TUI_PROFILES } = await import("../src/engine/ui.js")
  const api = runtime1194().api
  assert.deepEqual([tuiProfile(api).name, tuiProfile(api).version, tuiProfile(api).known], ["1.19", "1.19.4", true])
  assert.deepEqual([tuiProfile({ ...api, app: { version: "1.20.1" } }).name, tuiProfile({ ...api, app: { version: "1.20.1" } }).known], ["1.19", false])
  assert.equal(tuiProfile({ ...api, app: undefined }, { runtimeVersion: "1.19.4" }).version, "1.19.4")
  assert.equal(tuiProfile({ ...api, app: undefined }).name, "1.19")
  assert.deepEqual(Object.keys(TUI_PROFILES), ["1.19"])
})

test("on a keymap runtime keys are the defaults with the plugin's overrides, printed as the runtime prints its keys", () => {
  const { api } = runtime1194()
  const keys = tuiRuntime(api, { keybinds: { "nurel.files": "<leader>e", "nurel.btw": "none" } }).keys({ "nurel.mission": "<leader>o", "nurel.files": "<leader>f", "nurel.btw": "<leader>w" })
  assert.deepEqual([keys.get("nurel.mission"), keys.get("nurel.files"), keys.get("nurel.btw")], ["<leader>o", "<leader>e", undefined])
  assert.deepEqual([keys.print("nurel.mission"), keys.print("nurel.files"), keys.print("nurel.btw")], ["ctrl+x o", "ctrl+x e", ""], "none leaves the command without a key")
  assert.deepEqual([tuiRuntime(api).nativeKey(TUI_COMMANDS.agents), tuiRuntime(api).nativeKey(TUI_COMMANDS.themes)], ["ctrl+x a", ""],
    "the runtime's own keys of a command, printed as it prints them; none bound reads empty")
})

test("a default leader key is also taken with Ctrl held for its second key; a key the user set, and one a terminal cannot tell apart with Ctrl, are themselves alone", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api, { keybinds: { "nurel.files": "<leader>e", "nurel.btw": "none" } })
  const keys = rt.keys({ "nurel.mission": "<leader>o", "nurel.files": "<leader>f", "nurel.btw": "<leader>w", "nurel.terminal": "<leader>j" })
  assert.deepEqual(["nurel.mission", "nurel.files", "nurel.btw", "nurel.terminal"].map((id) => keys.every(id)),
    [["<leader>o", "<leader>ctrl+o"], ["<leader>e"], [], ["<leader>j"]], "Ctrl+J is a newline to a terminal")
  assert.equal(keys.print("nurel.mission"), "ctrl+x o", "hints name the plain key")
  rt.commands([{ id: "nurel.mission", title: "Mission control", key: keys.every("nurel.mission"), run: () => {} }])
  assert.deepEqual(seen.layers.at(-1).bindings.map((binding) => [binding.key, binding.cmd]), [["<leader>o", "nurel.mission"], ["<leader>ctrl+o", "nurel.mission"]])
  const toggle = keys.matcher("nurel.mission")
  assert.equal(toggle.matches([{ ctrl: true, name: "x" }, { ctrl: true, name: "o" }]), true, "Ctrl+X, then Ctrl+O")
  assert.equal(toggle.matches([{ ctrl: true, name: "x" }, { ctrl: false, name: "o" }]), true, "Ctrl+X, then O")
})

test("a keymap runtime supplies the parsed leader stroke and its label without parsing a display string", () => {
  const { api } = runtime1194()
  const binding = { key: "ctrl+g", parts: [{ stroke: { name: "g", ctrl: true, shift: false, meta: false, super: false }, display: "ctrl+g" }] }
  api.tuiConfig.keybinds.get = () => binding.key ? [{ key: binding.key }] : []
  api.keymap.parseKeySequence = (key) => {
    assert.equal(key, binding.key)
    return binding.parts
  }
  const rt = tuiRuntime(api)
  assert.deepEqual([rt.input.leaderKey().label, keyBytes(rt.input.leaderKey().event)], ["^g", "\x07"])
  binding.key = "alt+g"
  binding.parts = [{ stroke: { name: "g", ctrl: false, shift: false, meta: true, super: false }, display: "alt+g" }]
  assert.deepEqual([rt.input.leaderKey().label, keyBytes(rt.input.leaderKey().event)], ["alt+g", "\x1bg"])
  binding.key = "ctrl+space"
  binding.parts = [{ stroke: { name: "space", ctrl: true, shift: false, meta: false, super: false }, display: "ctrl+space" }]
  assert.deepEqual([rt.input.leaderKey().label, keyBytes(rt.input.leaderKey().event)], ["ctrl+space", "\x00"])
  binding.key = "up"
  binding.parts = [{ stroke: { name: "up", ctrl: false, shift: false, meta: false, super: false }, display: "up" }]
  assert.deepEqual([keyBytes(rt.input.leaderKey().event), keyBytes(rt.input.leaderKey().event, { appCursor: true })], ["\x1b[A", "\x1bOA"])
  binding.parts = [{ stroke: { name: "g", ctrl: true }, display: "ctrl+g" }, { stroke: { name: "x" }, display: "x" }]
  assert.equal(rt.input.leaderKey(), undefined, "a multi-key sequence is not one raw leader key")
  binding.key = undefined
  assert.equal(rt.input.leaderKey(), undefined)
  binding.key = "none"
  assert.equal(rt.input.leaderKey(), undefined)
})

test("on a keymap runtime commands are one layer above the runtime's, and a takeover keeps the runtime command's entry, slash and key", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api)
  const ran = []
  const dispose = rt.commands([
    { id: "nurel.mission", title: "Mission control", category: "Workflow", slash: "mission", description: "Every agent", key: "<leader>o", run: (...args) => ran.push(["mission", args.length]) },
    { id: "nurel.themes", title: "Themes", category: "Workflow", slash: "skin", aliases: ["skins", "theme"], enabled: false, run: () => ran.push("themes") },
    { title: "Themes", replaces: TUI_COMMANDS.themes, hidden: true, run: () => ran.push("takeover") },
  ])
  assert.equal(seen.layers.length, 1)
  const [layer] = seen.layers
  assert.ok(layer.priority > 0, "ahead of the runtime's own command of the same name")
  assert.deepEqual(layer.commands.map(({ run, ...command }) => command), [
    { namespace: "palette", name: "nurel.mission", title: "Mission control", desc: "Every agent", category: "Workflow", slashName: "mission" },
    { namespace: "palette", name: "nurel.themes", title: "Themes", category: "Workflow", enabled: false, slashName: "skin", slashAliases: ["skins", "theme"] },
    { namespace: "palette", name: "theme.switch", title: "Switch theme", slashName: "themes", category: "System" },
  ])
  assert.deepEqual(layer.bindings, [{ key: "<leader>o", cmd: "nurel.mission", desc: "Mission control" }], "the runtime's own key names its command, so only NurelCode's keys are bound")
  layer.commands.forEach((command) => command.run({ event: {} }))
  assert.deepEqual(ran, [["mission", 0], "themes", "takeover"])
  assert.deepEqual(seen.native, [], "the runtime's theme list does not open")
  assert.deepEqual(seen.toasts, [])
  dispose()
  assert.equal(seen.layers.length, 0)
  rt.trigger(TUI_COMMANDS.models)
  assert.deepEqual(seen.dispatched, ["model.list"])
})

// 1.19's /update installs another runtime version (it offers OpenCode 2) over the one NurelCode pins and
// upgrades itself. The runtime's palette and slash list offer the reachable command of each name, the
// one in the layer of highest priority, unless it is hidden.
test("on a keymap runtime /update is NurelCode's: its command takes the runtime's update's place in the palette and the slash list", () => {
  const { api, seen } = runtime1194()
  const update = { namespace: "palette", name: TUI_COMMANDS.update, title: "Update OpenCode", slashName: "update", category: "System", run: () => seen.native.push("update") }
  seen.layers.push({ priority: 0, commands: [update] })
  const ran = []
  tuiRuntime(api).commands([{ ...UPDATE_COMMAND, run: () => ran.push("update") }])
  const reachable = new Map(seen.layers.toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0)).flatMap((layer) => layer.commands ?? []).map((command) => [command.name, command]))
  const offered = [...reachable.values()].filter((command) => command.namespace === "palette" && command.hidden !== true)
  assert.deepEqual(offered.map((command) => [command.slashName, command.title]), [["update", "Update NurelCode"]], "the palette and the slash list offer NurelCode's alone")
  reachable.get(TUI_COMMANDS.update).run()
  assert.deepEqual([ran, seen.native], [["update"], []], "/update runs NurelCode's update, never the runtime's dialog")
})

test("on a keymap runtime a layer it refuses is told, not dropped without a word", () => {
  const { api, seen } = runtime1194()
  tuiRuntime(api).commands([{ id: "nurel.files", title: "Files", key: "refused", run: () => {} }])
  assert.equal(seen.toasts.length, 1)
  assert.match(seen.toasts[0].message, /refused NurelCode's commands: Invalid key: refused/)
})

test("an overlay is offered the runtime's unmodified keys before the runtime's keymap, and sees every other key once, while active", () => {
  const { api, seen, press } = runtime1194()
  const rt = tuiRuntime(api)
  const state = { active: true }
  const got = []
  const handler = (event) => {
    got.push(event.name)
    if (["end", "escape", "x"].includes(event.name)) event.preventDefault()
  }
  const stop = rt.input.overlay(handler, () => state.active)
  // The runtime's own binding for End (move the chat to its last message), below the overlay's layer.
  api.keymap.registerLayer({ bindings: [{ key: "end", cmd: () => got.push("chat end") }, { key: "home", cmd: () => got.push("chat home") }] })
  assert.deepEqual([press("end").taken, press("home").taken, press("x").taken], [true, true, false])
  assert.deepEqual(got, ["end", "home", "chat home", "x"], "End taken by the overlay; Home left to the runtime; x reaches the overlay's listener once")
  got.length = 0
  state.active = false
  press("end")
  press("x")
  assert.deepEqual(got, ["chat end"], "inactive, the overlay's layer offers nothing")
  stop()
  got.length = 0
  state.active = true
  press("x")
  press("end")
  assert.deepEqual(got, ["chat end"])
  assert.equal(seen.layers.length, 1, "only the runtime's layer is left")
})

test("a keymap overlay leaves modified clipboard keys in listener order and removes its listeners", () => {
  const { api, press } = runtime1194()
  const order = []
  const state = { active: true }
  api.renderer.keyInput.on("keypress", (event) => order.push(`runtime ${event.name}`))
  const stop = tuiRuntime(api).input.overlay((event) => order.push(`overlay ${event.name}`), () => state.active)
  press("tab")
  api.renderer.keyInput.emit("keypress", { name: "v", ctrl: true })
  state.active = false
  press("tab")
  stop()
  state.active = true
  press("tab")
  assert.deepEqual(order, ["overlay tab", "runtime tab", "runtime v", "overlay v", "runtime tab", "runtime tab"])
  assert.equal(api.renderer.keyInput.listenerCount("keypress"), 1, "only the runtime's listener remains")
})

test("the leader and the thinking preference are each runtime's own", () => {
  const keymap = runtime1194()
  const rt = tuiRuntime(keymap.api)
  assert.deepEqual([rt.input.leader({ ctrl: true, name: "x" }), rt.input.leader({ ctrl: false, name: "x" })], [true, false])
  assert.equal(rt.prefs.thinkingHidden(), true, "1.19.3 collapses saved thinking unless shown")
  keymap.seen.kv.set("thinking_mode", "show")
  assert.equal(rt.prefs.thinkingHidden(), false)
  rt.prefs.hideThinking()
  assert.equal(keymap.seen.kv.get("thinking_mode"), "hide")
  rt.prefs.showThinking()
  assert.equal(keymap.seen.kv.get("thinking_mode"), "show")
  assert.equal(rt.prefs.thinkingHidden(), false)
})

test("a sidebar that stepped aside for a docked panel comes back, in this UI or the next after one ended with the panel docked; one the user hid stays hidden and is named", () => {
  const keymap = runtime1194()
  const rt = tuiRuntime(keymap.api)
  assert.equal(rt.prefs.sidebarHidden(), false, "shown by default")
  rt.prefs.sidebarAside(true)
  assert.deepEqual([keymap.seen.kv.get("sidebar"), rt.prefs.sidebarHidden()], ["hide", false], "a docked panel hides it, which the chat does not call the user's choice")
  rt.prefs.sidebarAside(false)
  assert.deepEqual([keymap.seen.kv.get("sidebar"), keymap.seen.kv.get("nurel.sidebar_aside")], ["auto", false], "back once the panel leaves")
  // A UI killed with a panel docked: the next one's first call puts the sidebar back.
  rt.prefs.sidebarAside(true)
  const next = runtime1194()
  next.seen.kv = new Map(keymap.seen.kv)
  const again = tuiRuntime(next.api)
  again.prefs.sidebarAside(false)
  assert.deepEqual([next.seen.kv.get("sidebar"), next.seen.kv.get("nurel.sidebar_aside")], ["auto", false])
  // The user's own hide is never undone by a panel, and the chat names the key that shows it.
  next.seen.kv.set("sidebar", "hide")
  again.prefs.sidebarAside(true)
  again.prefs.sidebarAside(false)
  assert.deepEqual([next.seen.kv.get("sidebar"), again.prefs.sidebarHidden(), again.nativeKey(TUI_COMMANDS.sidebar)], ["hide", true, "ctrl+x b"])
})

for (const carried of [{ sidebar: "hide" }, { sidebar: "hide", timestamps: "show" }]) test(`an explicit carried sidebar choice survives an earlier UI's saved panel marker with ${Object.keys(carried).length === 1 ? "equal" : "different"} settings`, async (t) => {
  const { mkdir } = await import("node:fs/promises")
  const { attachedState } = await import("../src/runtime-folders.js")
  const folder = mkdtempSync(path.join(tmpdir(), "nurel-look-marker-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const env = { HOME: folder, XDG_STATE_HOME: path.join(folder, "original") }
  const own = path.join(env.XDG_STATE_HOME, "nurelcode", "runtime", "opencode")
  await mkdir(own, { recursive: true })
  const original = { sidebar: "hide", timestamps: "hide", "nurel.sidebar_aside": true }
  writeFileSync(path.join(own, "kv.json"), JSON.stringify(original))
  const attached = await attachedState(env, carried, folder)
  const file = path.join(attached.home ? path.join(attached.home, "opencode") : own, "kv.json")
  const keymap = runtime1194()
  keymap.seen.kv = new Map(Object.entries(JSON.parse(readFileSync(file, "utf8"))))
  const rt = tuiRuntime(keymap.api)
  rt.prefs.sidebarAside(false)
  assert.equal(keymap.seen.kv.get("sidebar"), "hide", "the arriving user's hide choice must not be mistaken for a panel's temporary hide")
  assert.equal(rt.prefs.sidebarHidden(), true)
  assert.ok(attached.home, "even an equal choice needs a private overlay to replace the old marker")
  rt.prefs.sidebarAside(true)
  rt.prefs.sidebarAside(false)
  assert.equal(rt.prefs.sidebarHidden(), true, "a panel cannot change the explicit hide")
  writeFileSync(file, JSON.stringify(Object.fromEntries(keymap.seen.kv)))
  assert.deepEqual(await attached.settle(), carried)
  assert.deepEqual(JSON.parse(readFileSync(path.join(own, "kv.json"), "utf8")), original, "the arriving look did not change this machine's stored preferences")
})

test("an attach without an explicit sidebar choice still recovers the local panel marker", async (t) => {
  const { mkdir } = await import("node:fs/promises")
  const { attachedState } = await import("../src/runtime-folders.js")
  const folder = mkdtempSync(path.join(tmpdir(), "nurel-look-marker-local-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const env = { HOME: folder, XDG_STATE_HOME: path.join(folder, "original") }
  const own = path.join(env.XDG_STATE_HOME, "nurelcode", "runtime", "opencode")
  await mkdir(own, { recursive: true })
  writeFileSync(path.join(own, "kv.json"), JSON.stringify({ sidebar: "hide", timestamps: "hide", "nurel.sidebar_aside": true }))
  const attached = await attachedState(env, { timestamps: "show" }, folder)
  const file = path.join(attached.home, "opencode", "kv.json")
  const keymap = runtime1194()
  keymap.seen.kv = new Map(Object.entries(JSON.parse(readFileSync(file, "utf8"))))
  assert.equal(keymap.seen.kv.get("nurel.sidebar_aside"), true)
  tuiRuntime(keymap.api).prefs.sidebarAside(false)
  assert.equal(keymap.seen.kv.get("sidebar"), "auto")
  writeFileSync(file, JSON.stringify(Object.fromEntries(keymap.seen.kv)))
  assert.deepEqual(await attached.settle(), { timestamps: "show" })
  assert.deepEqual(JSON.parse(readFileSync(path.join(own, "kv.json"), "utf8")), { sidebar: "auto", timestamps: "hide", "nurel.sidebar_aside": false })
})

test("while a view holds the keys on a keymap runtime, its paste key still pastes the clipboard into the chat prompt", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api)
  const box = {}
  const prompt = { plainText: "" }
  const chat = { editor: prompt }
  const pasted = () => {}
  rt.input.catchPaste(box, pasted, () => chat.editor)
  rt.input.catchPaste(box, pasted, () => chat.editor)
  assert.equal(box.onPaste, pasted)
  assert.equal(seen.layers.length, 1, "one layer per element, however often it takes the keys again")
  const [layer] = seen.layers
  assert.equal(layer.target, box, "active only while the view (or what is inside it) holds the keys")
  assert.deepEqual(layer.bindings.map(({ cmd, ...binding }) => binding), [{ key: "ctrl+v", preventDefault: false }], "the user's own paste keys")
  const event = { name: "v", ctrl: true }
  assert.equal(layer.bindings[0].cmd({ event }), true)
  assert.deepEqual(seen.dispatched, [["prompt.paste", { event, focused: prompt }]], "the runtime's paste runs as if the prompt held the keys")
  chat.editor = undefined
  assert.equal(layer.bindings[0].cmd({ event }), false, "with no chat prompt the key is the runtime's again")
})

test("a view's paste layer goes with the view, and a view shown again pastes into the chat again", () => {
  const { api, seen } = runtime1194()
  const rt = tuiRuntime(api)
  const chat = { editor: { plainText: "" } }
  const boxes = Array.from({ length: 5 }, () => ({}))
  const stops = boxes.map((box) => rt.input.catchPaste(box, () => {}, () => chat.editor))
  assert.equal(seen.layers.length, 5)
  stops.forEach((stop) => stop())
  stops[0]()
  assert.equal(seen.layers.length, 0, "a view opened and closed again and again leaves no layer behind")
  const again = rt.input.catchPaste(boxes[0], () => {}, () => chat.editor)
  assert.equal(seen.layers.length, 1, "the same box shown again takes the paste key again")
  const event = { name: "v", ctrl: true }
  assert.equal(seen.layers[0].bindings[0].cmd({ event }), true)
  assert.deepEqual(seen.dispatched.at(-1), ["prompt.paste", { event, focused: chat.editor }], "and pastes into the chat prompt")
  const twice = rt.input.catchPaste(boxes[0], () => {}, () => chat.editor)
  assert.equal(seen.layers.length, 1, "taking the keys again adds none")
  twice()
  assert.equal(seen.layers.length, 1, "a second catch's stop leaves the first's layer")
  again()
  assert.equal(seen.layers.length, 0)
})

test("NurelCode's own editor gets its keys as its key bindings take them, also where the runtime suspends them", () => {
  const editor = (traits) => ({ traits, seen: [], handleKeyPress(event) { this.seen.push([event.name, this.traits.suspend === true]); return true } })
  const managed = editor({ suspend: true, status: "x" })
  assert.equal(tuiRuntime(runtime1194().api).input.editKey(managed, { name: "z", ctrl: true }), true)
  assert.deepEqual(managed.seen, [["z", false]], "a keymap runtime's suspension is lifted for the key")
  assert.deepEqual(managed.traits, { suspend: true, status: "x" }, "and put back after it")
  const plain = editor({})
  tuiRuntime(runtime1194().api).input.editKey(plain, { name: "z", ctrl: true })
  assert.deepEqual(plain.seen, [["z", false]])
})

test("on a keymap runtime a line NurelCode takes is claimed from the chat prompt before the runtime sends it", () => {
  const { api, seen, press } = runtime1194()
  const rt = tuiRuntime(api)
  const claimed = []
  const prompt = { plainText: "/goal Ship it", traits: { role: "prompt" }, clear() { this.plainText = "" } }
  api.renderer.currentFocusedEditor = prompt
  // The runtime's own submit, below the claim's layer.
  api.keymap.registerLayer({ bindings: [{ key: "return", cmd: () => claimed.push(["sent", prompt.plainText]) }] })
  const stop = rt.input.claimSubmit((text) => text.startsWith("/goal ") && claimed.push(["claimed", text]) > 0)
  assert.equal(press("return").taken, true)
  assert.deepEqual(claimed, [["claimed", "/goal Ship it"]])
  assert.equal(prompt.plainText, "", "emptied as after a send")
  prompt.plainText = "hello"
  press("return")
  assert.deepEqual(claimed.at(-1), ["sent", "hello"], "any other line is the runtime's to send")
  api.ui.dialog.depth = 1
  prompt.plainText = "/goal In a dialog"
  press("return")
  assert.deepEqual(claimed.at(-1), ["sent", "/goal In a dialog"], "not while a dialog has the keys")
  api.ui.dialog.depth = 0
  prompt.plainText = "/goal In the shell"
  prompt.traits = { role: "prompt", status: "SHELL" }
  press("return")
  assert.deepEqual(claimed.at(-1), ["sent", "/goal In the shell"], "not in the prompt's shell mode: that line is a shell command")
  prompt.plainText = "/goal Elsewhere"
  prompt.traits = undefined
  press("return")
  assert.deepEqual(claimed.at(-1), ["sent", "/goal Elsewhere"], "not from another text area")
  stop()
  assert.equal(seen.layers.length, 1)
})

test("a line claimed until it is saved stays in the chat prompt when it is not, and is not offered twice meanwhile", async () => {
  const { api, press } = runtime1194()
  const rt = tuiRuntime(api)
  const sent = []
  const claims = []
  const prompt = { plainText: "/btw why is it slow?", traits: { role: "prompt" }, clear() { this.plainText = "" } }
  api.renderer.currentFocusedEditor = prompt
  api.keymap.registerLayer({ bindings: [{ key: "return", cmd: () => sent.push(prompt.plainText) }] })
  rt.input.claimSubmit((text) => {
    const saved = Promise.withResolvers()
    claims.push({ text, saved })
    return saved.promise
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  assert.equal(press("return").taken, true)
  assert.equal(press("return").taken, true, "the same line again while it is saving")
  assert.deepEqual([claims.length, sent, prompt.plainText], [1, [], "/btw why is it slow?"], "taken from the runtime, offered once, kept while saving")
  claims[0].saved.resolve(false)
  await settle()
  assert.equal(prompt.plainText, "/btw why is it slow?", "a line that was not saved stays to send again")
  press("return")
  claims[1].saved.reject(new Error("offline"))
  await settle()
  assert.equal(prompt.plainText, "/btw why is it slow?", "as does one whose save failed")
  press("return")
  claims[2].saved.resolve(true)
  await settle()
  assert.deepEqual([prompt.plainText, sent], ["", []], "emptied once saved")
  prompt.plainText = "/goal Ship it"
  press("return")
  prompt.plainText = "/goal Ship it today"
  claims[3].saved.resolve(true)
  await settle()
  assert.equal(prompt.plainText, "/goal Ship it today", "a draft edited meanwhile is the user's")
})

test("a claimed line is the text its pastes stand for, and says when it holds a picture no claim can carry", async () => {
  const { api, press } = runtime1194()
  const rt = tuiRuntime(api)
  const claims = []
  // As the runtime's prompt: a long paste and a picture each stand as a virtual placeholder, and
  // getClipboardText gives back what the text pastes stand for (a picture's placeholder stays).
  const prompt = {
    traits: { role: "prompt" },
    plainText: "/goal [Pasted ~4 lines] ",
    marks: [{ start: 6, end: 23, virtual: true }],
    extmarks: { getVirtual: () => prompt.marks },
    getTextRange: (start, end) => prompt.plainText.slice(start, end),
    getClipboardText: (text) => text.replace("[Pasted ~4 lines]", "a\nb\nc\nd"),
    clear() { this.plainText = ""; this.marks = [] },
  }
  api.renderer.currentFocusedEditor = prompt
  rt.input.claimSubmit((text, held) => {
    const saved = Promise.withResolvers()
    claims.push({ text, held, saved })
    return saved.promise
  })
  press("return")
  assert.deepEqual([claims[0].text, claims[0].held], ["/goal a\nb\nc\nd ", { pictures: false }], "the paste, not its placeholder")
  assert.equal(press("return").taken, true, "the same expanded line is not offered twice while it saves")
  assert.equal(claims.length, 1)
  claims[0].saved.resolve(true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(prompt.plainText, "", "emptied once saved, as its expanded text was unchanged")
  prompt.plainText = "/btw what is this? [Image 1] "
  prompt.marks = [{ start: 19, end: 28, virtual: true }]
  press("return")
  assert.deepEqual([claims[1].text, claims[1].held], ["/btw what is this? [Image 1] ", { pictures: true }])
  claims[1].saved.resolve(false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual([prompt.plainText, prompt.marks.length], ["/btw what is this? [Image 1] ", 1], "a line not taken keeps its picture")
})

test("OSC 52 carries the text in base64 and ends with ST", () => {
  assert.equal(osc52("héllo"), "\x1b]52;c;aMOpbGxv\x1b\\")
  assert.deepEqual([osc52(""), osc52(undefined)], ["", ""])
})

// Stand-ins for tmux and the clipboard tools, alone on PATH so no real clipboard is ever written:
// each records its arguments and what it read, and exits as FAKE_<NAME>_EXIT says (0 by default);
// tmux show-options prints FAKE_PASSTHROUGH. FAKE_COPY_BLOCK (tool:first-argument) ignores TERM
// and answers after 12 s, so a broken deadline fails without leaving an endless process behind.
// A tool missing from `tools` is not installed.
const copyStand = (tools) => {
  const dir = mkdtempSync(path.join(tmpdir(), "nurel-copy-"))
  const log = path.join(dir, "calls.jsonl")
  for (const tool of tools) writeFileSync(path.join(dir, tool), `#!${process.execPath}
const fs = require("node:fs")
const name = require("node:path").basename(process.argv[1])
const input = process.argv[2] === "show-options" ? "" : fs.readFileSync(0, "utf8")
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: name, args: process.argv.slice(2), input, pid: process.pid }) + "\\n")
const finish = () => {
  if (process.argv[2] === "show-options") process.stdout.write((process.env.FAKE_PASSTHROUGH ?? "off") + "\\n")
  process.exit(Number(process.env["FAKE_" + name.replace("-", "_").toUpperCase() + "_EXIT"] ?? 0))
}
if (process.env.FAKE_COPY_BLOCK !== name + ":" + (process.argv[2] ?? "")) finish()
process.on("SIGTERM", () => {})
setTimeout(finish, 12000)
`, { mode: 0o755 })
  return { env: (extra) => ({ PATH: dir, ...extra }), done: () => rmSync(dir, { recursive: true, force: true }),
    calls: () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [] }
}
const TMUX = "/tmp/tmux-1000/default,4242,0"
const SSH = "10.0.0.2 50000 10.0.0.1 22"
const TEXT = "ssh -L 3000:localhost:3000 me@host"
const copied = async (stand, extra, options) => {
  const written = []
  const result = await copyText(TEXT, { env: stand.env(extra), write: (sequence) => written.push(sequence), ...options })
  return { result, written, calls: stand.calls().map((call) => [call.tool, call.args.join(" "), call.input]) }
}

test("inside tmux over SSH the text goes to tmux's paste buffer, unconfirmed, and nothing raw reaches the terminal unless passthrough is on", async (t) => {
  const stand = copyStand(["tmux", "pbcopy", "xclip"])
  t.after(stand.done)
  const off = await copied(stand, { TMUX, TMUX_PANE: "%7", SSH_CONNECTION: SSH }, { platform: "linux" })
  assert.deepEqual(off.result, { via: "tmux", confirmed: false, tmux: true, passthrough: false })
  assert.deepEqual(off.written, [], "tmux with set-clipboard external ignores an application's OSC 52: none is sent")
  assert.deepEqual(off.calls, [["tmux", "load-buffer -w -", TEXT], ["tmux", "show-options -Apv -t %7 allow-passthrough", ""]], "no clipboard tool of the remote machine runs")
  const on = await copied(stand, { TMUX, TMUX_PANE: "%7", SSH_CONNECTION: SSH, FAKE_PASSTHROUGH: "on" }, { platform: "linux" })
  assert.deepEqual(on.result, { via: "tmux", confirmed: false, tmux: true, passthrough: true })
  assert.deepEqual(on.written, [`\x1bPtmux;\x1b\x1b]52;c;${Buffer.from(TEXT).toString("base64")}\x07\x1b\\`], "only the passthrough wrapper, its escape doubled")
  assert.equal((await copied(stand, { TMUX, SSH_CONNECTION: SSH, FAKE_PASSTHROUGH: "all" })).result.passthrough, true)
})

test("when tmux refuses the text, or is not there, it goes to the terminal as plain OSC 52 and says tmux failed", async (t) => {
  const stand = copyStand(["tmux"])
  t.after(stand.done)
  const refused = await copied(stand, { TMUX, SSH_CONNECTION: SSH, FAKE_TMUX_EXIT: "1" })
  assert.deepEqual(refused.result, { via: "terminal", confirmed: false, tmux: "failed", passthrough: false })
  assert.deepEqual(refused.written, [osc52(TEXT)])
  assert.deepEqual(refused.calls.map((call) => call[1]), ["load-buffer -w -"], "passthrough is not asked of a tmux that refused")
  const none = copyStand([])
  t.after(none.done)
  assert.deepEqual((await copied(none, { TMUX, SSH_CONNECTION: SSH })).result, { via: "terminal", confirmed: false, tmux: "failed", passthrough: false })
})

test("over SSH without tmux the text goes to the terminal as OSC 52, unconfirmed, and no tool of the remote machine runs", async (t) => {
  const stand = copyStand(["pbcopy", "xclip", "xsel"])
  t.after(stand.done)
  const sent = await copied(stand, { SSH_CONNECTION: SSH }, { platform: "linux" })
  assert.deepEqual(sent.result, { via: "terminal", confirmed: false, tmux: false, passthrough: false })
  assert.deepEqual(sent.written, [osc52(TEXT)])
  assert.deepEqual(sent.calls, [])
})

test("on this machine the clipboard tool copies it, confirmed; with no tool that works it goes out as OSC 52, unconfirmed", async (t) => {
  const stand = copyStand(["pbcopy", "wl-copy", "xclip", "xsel"])
  t.after(stand.done)
  const mac = await copied(stand, {}, { platform: "darwin" })
  assert.deepEqual(mac.result, { via: "pbcopy", confirmed: true, tmux: false, passthrough: false })
  assert.deepEqual([mac.written, mac.calls], [[], [["pbcopy", "", TEXT]]])
  const linux = copyStand(["wl-copy", "xclip", "xsel"])
  t.after(linux.done)
  const wayland = await copied(linux, { WAYLAND_DISPLAY: "wayland-0", FAKE_WL_COPY_EXIT: "1" }, { platform: "linux" })
  assert.deepEqual(wayland.result, { via: "xclip", confirmed: true, tmux: false, passthrough: false })
  assert.deepEqual(wayland.calls.map((call) => [call[0], call[1]]), [["wl-copy", ""], ["xclip", "-selection clipboard"]], "the first tool that works, in order")
  const failing = await copied(linux, { FAKE_XCLIP_EXIT: "1", FAKE_XSEL_EXIT: "1" }, { platform: "linux" })
  assert.deepEqual([failing.result, failing.written], [{ via: "terminal", confirmed: false, tmux: false, passthrough: false }, [osc52(TEXT)]])
})

test("in a tmux on this machine the text goes to tmux's buffer and the clipboard tool, confirmed by the tool", async (t) => {
  const stand = copyStand(["tmux", "pbcopy"])
  t.after(stand.done)
  const local = await copied(stand, { TMUX }, { platform: "darwin" })
  assert.deepEqual(local.result, { via: "pbcopy", confirmed: true, tmux: true, passthrough: false })
  assert.deepEqual(local.calls.map((call) => call[0]), ["tmux", "tmux", "pbcopy"])
})

for (const [tool, extra, via, tmux, passthrough] of [
  ["pbcopy", { FAKE_COPY_BLOCK: "pbcopy:" }, "terminal", false, false],
  ["tmux", { TMUX, SSH_CONNECTION: SSH, FAKE_COPY_BLOCK: "tmux:load-buffer" }, "terminal", "failed", false],
  ["tmux", { TMUX, SSH_CONNECTION: SSH, FAKE_PASSTHROUGH: "on", FAKE_COPY_BLOCK: "tmux:show-options" }, "tmux", true, false],
]) test(`a copy helper that ignores termination times out: ${extra.FAKE_COPY_BLOCK}`, { timeout: 20000 }, async (t) => {
  const stand = copyStand([tool])
  t.after(stand.done)
  const started = performance.now()
  const result = await copied(stand, extra, { platform: "darwin" })
  assert.deepEqual(result.result, { via, confirmed: false, tmux, passthrough }, "a late success never confirms a copy or enables passthrough")
  assert.deepEqual(result.written, via === "terminal" ? [osc52(TEXT)] : [], "the existing fallback remains available")
  // Halfway between the 3 s deadline and the helper's answer after 12 s.
  assert.ok(performance.now() - started < 7500, `the 3 s deadline must finish before the helper answers after 12 s: ${Math.round(performance.now() - started)} ms`)
})

test("a press on the runtime's screen is heard through its routes' box after what was pressed handled it; a press on an overlay is not", () => {
  const { api } = runtime1194()
  const rt = tuiRuntime(api)
  const order = []
  // As the runtime's renderables: a press goes to what it landed on, then rises through its parents.
  const node = (name, fields) => Object.assign({ onMouseEvent() { order.push(name) },
    processMouseEvent(event) { this.onMouseEvent(event); if (this.parent && !event.propagationStopped) this.parent.processMouseEvent(event) } }, fields)
  const app = node("app", { height: 40 })
  const routes = node("routes", { parent: app, height: 39, yogaNode: { getPositionType: () => 1 } })
  const overlay = node("overlay", { parent: app, height: 1, yogaNode: { getPositionType: () => 2 } })
  const prompt = node("prompt", { parent: routes })
  app.getChildren = () => [routes, overlay]
  const first = rt.layout.onPress(overlay, (event) => order.push(`heard ${event.type}`))
  const second = rt.layout.onPress(overlay, () => order.push("second"))
  prompt.processMouseEvent({ type: "down" })
  assert.deepEqual(order, ["prompt", "routes", "heard down", "second", "app"], "after the prompt and the box's own handling, before it rises on")
  order.length = 0
  prompt.processMouseEvent({ type: "up" })
  overlay.processMouseEvent({ type: "down" })
  assert.deepEqual(order, ["prompt", "routes", "app", "overlay", "app"], "a release, and a press on an overlay, are not heard")
  order.length = 0
  first()
  prompt.processMouseEvent({ type: "down" })
  second()
  prompt.processMouseEvent({ type: "down" })
  assert.deepEqual(order, ["prompt", "routes", "second", "app", "prompt", "routes", "app"], "each listener stops on its own")
  const lone = node("lone", { parent: node("parent", { height: 40, getChildren: () => [] }) })
  assert.equal(typeof rt.layout.onPress(lone, () => order.push("never")), "function", "a layout other than the one expected hears nothing")
})

// The runtime's screen as its renderer drives a mouse selection: a release goes to what it landed on
// and rises through its parents. The screen's root box, the parent of the routes' box and of
// NurelCode's overlays, holds the runtime's own copy, which copies whatever is still selected when
// the release reaches it, clears it and says "Copied" (runtimeCopies records what it found).
const selectionScreen = (env) => {
  const { api } = runtime1194()
  const state = { selection: undefined, runtimeCopies: [], written: [], requests: [] }
  Object.assign(api.renderer, {
    getSelection: () => state.selection,
    clearSelection: () => { state.selection = undefined },
    writeOut: (sequence) => state.written.push(sequence),
  })
  const rt = tuiRuntime(api, { env })
  const node = (fields) => Object.assign({ onMouseEvent() {},
    processMouseEvent(event) { this.onMouseEvent(event); if (this.parent && !event.propagationStopped) this.parent.processMouseEvent(event) } }, fields)
  const root = node({ height: 40, onMouseEvent(event) {
    if (event.type !== "up") return
    state.runtimeCopies.push(state.selection?.getSelectedText())
    state.selection = undefined
  } })
  const routes = node({ parent: root, height: 39, yogaNode: { getPositionType: () => 1 } })
  const anchor = node({ parent: root, height: 1, yogaNode: { getPositionType: () => 2 } })
  root.getChildren = () => [routes, anchor]
  const select = (text, renderables = []) => { state.selection = { getSelectedText: () => text, selectedRenderables: renderables } }
  // The companion link as src/companion.js gives it: request(op, fields, options) resolves once the
  // Mac took it, and rejects when it did not.
  const link = (answer) => ({ request: (op, fields, options) => { state.requests.push([op, fields, options]); return answer() } })
  const told = () => new Promise((resolve) => rt.clipboard.onSelection(resolve))
  return { api, rt, state, node, root, routes, anchor, select, link, told }
}

test("over SSH a selection on the chat goes to the Mac through its companion, and the runtime's copy finds nothing left to copy or claim", async () => {
  const screen = selectionScreen({ SSH_CONNECTION: SSH })
  const message = screen.node({ parent: screen.routes })
  screen.rt.clipboard.useMac(screen.link(() => Promise.resolve({})))
  const stop = screen.rt.clipboard.watchScreen(screen.anchor)
  screen.select("npm test")
  message.processMouseEvent({ type: "down" })
  assert.equal(screen.state.requests.length, 0, "a press copies nothing")
  const told = screen.told()
  message.processMouseEvent({ type: "up" })
  assert.deepEqual(await told, { via: "mac", confirmed: true, tmux: false, passthrough: false })
  assert.deepEqual(screen.state.requests, [["clipboard.write", { text: "npm test" }, { timeout: 2000 }]])
  assert.deepEqual(screen.state.runtimeCopies, [undefined], "the release still reaches the runtime's screen, with nothing selected")
  assert.deepEqual(screen.state.written, [], "nothing goes to the terminal")
  // A focused prompt inside the selection gives what its pastes stand for, as the runtime's copy takes it.
  const prompt = screen.node({ parent: screen.routes, getClipboardText: (text) => text.replace("[Pasted 3 lines]", "a\nb\nc") })
  screen.api.renderer.currentFocusedRenderable = prompt
  screen.select("fix [Pasted 3 lines]", [prompt])
  const expanded = screen.told()
  prompt.processMouseEvent({ type: "up" })
  await expanded
  assert.deepEqual(screen.state.requests.at(-1)[1], { text: "fix a\nb\nc" })
  stop()
  screen.select("after")
  message.processMouseEvent({ type: "up" })
  assert.deepEqual([screen.state.requests.length, screen.state.runtimeCopies.at(-1)], [2, "after"], "once stopped, the runtime copies it again")
})

test("over SSH with a companion that cannot take it, or none, a selection goes to the terminal as OSC 52 and is told as unconfirmed", async () => {
  const screen = selectionScreen({ SSH_CONNECTION: SSH })
  const message = screen.node({ parent: screen.routes })
  screen.rt.clipboard.watchScreen(screen.anchor)
  screen.rt.clipboard.useMac(screen.link(() => Promise.reject(new Error("the Mac is asleep"))))
  screen.select("git status")
  const failed = screen.told()
  message.processMouseEvent({ type: "up" })
  assert.deepEqual(await failed, { via: "terminal", confirmed: false, tmux: false, passthrough: false })
  assert.equal(screen.state.requests.length, 1, "the companion was asked first")
  screen.rt.clipboard.useMac(undefined)
  screen.select("git log")
  const none = screen.told()
  message.processMouseEvent({ type: "up" })
  assert.equal((await none).via, "terminal")
  assert.deepEqual(screen.state.written, [osc52("git status"), osc52("git log")])
  assert.deepEqual(screen.state.runtimeCopies, [undefined, undefined], "the runtime never claims a copy NurelCode made")
})

test("a selection in a NurelCode view is copied once, by the view, even where the screen hears the same release", async () => {
  const screen = selectionScreen({ TMUX, SSH_CONNECTION: SSH })
  screen.rt.clipboard.useMac(screen.link(() => Promise.resolve({})))
  screen.rt.clipboard.watchScreen(screen.anchor)
  // The worst case: a view's box inside the routes' box, so both listeners are on the release's way up.
  const view = screen.node({ parent: screen.routes })
  screen.rt.clipboard.watch(view)
  const text = screen.node({ parent: view })
  const notes = []
  screen.rt.clipboard.onSelection((result) => notes.push(result))
  screen.select("a line in the Files panel")
  text.processMouseEvent({ type: "up" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(screen.state.requests.map((request) => request[1].text), ["a line in the Files panel"])
  assert.deepEqual(notes.map((note) => note.via), ["mac"], "one note")
  assert.deepEqual(screen.state.runtimeCopies, [undefined])
})

test("on this machine outside tmux the runtime copies every selection itself: nothing listens", () => {
  const screen = selectionScreen({})
  const box = {}
  screen.rt.clipboard.watch(box)
  const own = screen.routes.onMouseEvent
  screen.rt.clipboard.watchScreen(screen.anchor)()
  assert.equal(box.onMouse, undefined)
  assert.equal(screen.routes.onMouseEvent, own, "the routes' box is left as it is")
  screen.select("local")
  screen.node({ parent: screen.routes }).processMouseEvent({ type: "up" })
  assert.deepEqual(screen.state.runtimeCopies, ["local"])
})

test("the mouse goes to the terminal through the renderer's own switch and comes back once, never to a renderer torn down", () => {
  const renderer = { switched: [], mouse: true, get useMouse() { return this.mouse }, set useMouse(value) { this.mouse = value; this.switched.push(value) } }
  const { api } = runtime1194()
  api.renderer = renderer
  const mouse = tuiRuntime(api).mouse
  const restore = mouse.release()
  assert.deepEqual(renderer.switched, [false])
  restore()
  restore()
  assert.deepEqual(renderer.switched, [false, true], "restored once")
  renderer.mouse = false
  mouse.release()()
  assert.deepEqual(renderer.switched, [false, true], "a mouse already off stays as it was")
  renderer.mouse = true
  const first = mouse.release()
  const second = mouse.release()
  first()
  assert.deepEqual(renderer.switched, [false, true, false], "a panel replacing another keeps the mouse released")
  second()
  assert.deepEqual(renderer.switched, [false, true, false, true], "back once the last release ends")
  const late = mouse.release()
  renderer.isDestroyed = true
  late()
  assert.deepEqual(renderer.switched, [false, true, false, true, false], "the runtime's exit turned it off for good")
  // A renderer without the switch gets the sequences the runtime turned the mouse on with.
  const written = []
  api.renderer = { writeOut: (text) => written.push(text) }
  const back = tuiRuntime(api).mouse.release()
  back()
  back()
  assert.deepEqual(written, [MOUSE_SEQUENCES.release, MOUSE_SEQUENCES.restore])
  assert.equal(MOUSE_SEQUENCES.release, "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l")
  assert.equal(MOUSE_SEQUENCES.restore, "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h")
})

test("a Mac companion takes the runtime's own paste while connected, gives it back on asking, and pastes into a text area as the terminal would", async () => {
  const keymap = runtime1194()
  const rt = tuiRuntime(keymap.api)
  const answers = [true, false]
  const takeover = rt.input.takePaste(() => answers.shift())
  const [layer] = keymap.seen.layers
  assert.deepEqual([layer.priority > 0, layer.commands.map((command) => [command.name, command.hidden])], [true, [["prompt.paste", true]]], "above the runtime's own command of that name")
  assert.equal(layer.commands[0].run(), true, "the paste key and an empty paste reach NurelCode")
  assert.equal(layer.commands[0].run(), false, "false leaves them to the runtime's own paste")
  keymap.api.keymap.dispatchCommand = (name, options) => {
    keymap.seen.dispatched.push([name, options, layer.commands[0].run()])
    return { ok: true }
  }
  const prompt = { plainText: "" }
  takeover.native(prompt)
  assert.deepEqual(keymap.seen.dispatched, [["prompt.paste", { focused: prompt }, false]], "the runtime's own paste runs once, NurelCode's stepping aside")
  takeover()
  assert.deepEqual(keymap.seen.layers, [], "ended with the companion")
  const editor = { seen: [], onPaste(event) {
    this.seen.push(new TextDecoder().decode(event.bytes))
    if (this.seen.at(-1).endsWith(".png")) event.preventDefault()
  }, handlePaste() { this.seen.push("its own paste") } }
  await rt.input.pasteText(editor, "/home/me/.local/state/nurelcode/pastes/1/clipboard.png")
  await rt.input.pasteText(editor, "hello")
  assert.deepEqual(editor.seen, ["/home/me/.local/state/nurelcode/pastes/1/clipboard.png", "hello", "its own paste"], "a picture's path is the prompt's to attach; text goes on to the text area's own paste")
})

test("a text area's draft reads as its text, held when part of it stands for a paste, and goes back in as the chat prompt's own set puts it", () => {
  const rt = tuiRuntime(runtime1194().api)
  const editor = { plainText: "half a [Image 1] thought", extmarks: { getVirtual: () => [{ start: 7, end: 16, virtual: true }] },
    setText(text) { this.plainText = text }, gotoBufferEnd() { this.cursor = "end" } }
  assert.deepEqual(rt.input.draftOf(editor), { text: "half a [Image 1] thought", held: true })
  assert.deepEqual(rt.input.draftOf({ plainText: "typed only", extmarks: { getVirtual: () => [] } }), { text: "typed only", held: false })
  rt.input.setDraft(editor, "back after the drop")
  assert.deepEqual([editor.plainText, editor.cursor], ["back after the drop", "end"])
})

// Send now dropped a peer's mark and the message's variant: the peer's words came back as the user's.
test("a message sent again keeps its parts' metadata and the variant 1.19 keeps in its model", async () => {
  const { api } = runtime1194()
  const sent = []
  const model = { providerID: "lan", modelID: "glm", variant: "high" }
  const parts = [{ id: "prt_1", type: "text", text: "[Bridge] a peer asks", metadata: { nurelPeer: true, nurelBridge: "key-1" } }]
  api.state = { session: { messages: () => [{ id: "msg_peer", role: "user", agent: "nurel", model }] }, part: () => parts }
  api.client = { session: { deleteMessage: async () => ({ data: true }), promptAsync: async (request) => { sent.push(request); return { data: true } } } }
  assert.equal(await tuiRuntime(api).sessions.resend("ses", "msg_peer"), true)
  assert.equal(sent[0].variant, "high")
  assert.deepEqual(sent[0].parts, [{ type: "text", text: "[Bridge] a peer asks", metadata: { nurelPeer: true, nurelBridge: "key-1" } }])
})

test("sessions.inspect summarises owned parts and sessions.remove surfaces runtime refusals", async () => {
  const { api } = runtime1194()
  const parts = new Map([
    ["msg_plain", [{ id: "prt_1", type: "text", text: "plain follow-up" }, { id: "prt_2", type: "text", text: "synthetic", synthetic: true }]],
    ["msg_attach", [{ id: "prt_3", type: "text", text: "look" }, { id: "prt_4", type: "file", mime: "image/png", url: "data:image/png;base64,AA", filename: "shot.png" }]],
    ["msg_peer", [{ id: "prt_5", type: "text", text: "[Bridge] peer", metadata: { nurelPeer: true } }]],
  ])
  const deleted = []
  api.state = { session: { messages: () => [{ id: "msg_plain", role: "user" }, { id: "msg_attach", role: "user" }, { id: "msg_peer", role: "user" }] }, part: (id) => parts.get(id) ?? [] }
  api.client = { session: { deleteMessage: async (request) => {
    deleted.push(request)
    if (request.messageID === "msg_fail") return { error: { message: "session busy" } }
    if (request.messageID === "msg_unconfirmed") return {}
    if (request.messageID === "msg_false") return { data: false }
    return { data: true }
  } } }
  const runtime = tuiRuntime(api)
  assert.deepEqual(runtime.sessions.inspect("ses", "msg_plain"), { id: "msg_plain", empty: false, peer: false, nonText: false, text: "plain follow-up" })
  assert.deepEqual(runtime.sessions.inspect("ses", "msg_attach"), { id: "msg_attach", empty: false, peer: false, nonText: true, text: "look" })
  assert.deepEqual(runtime.sessions.inspect("ses", "msg_peer"), { id: "msg_peer", empty: false, peer: true, nonText: false, text: "[Bridge] peer" })
  assert.equal(runtime.sessions.inspect("ses", "msg_missing"), undefined)
  await runtime.sessions.remove("ses", "msg_plain")
  assert.deepEqual(deleted, [{ sessionID: "ses", messageID: "msg_plain" }])
  await assert.rejects(runtime.sessions.remove("ses", "msg_fail"), /could not be taken back.*session busy/)
  await assert.rejects(runtime.sessions.remove("ses", "msg_unconfirmed"), /removal could not be confirmed/)
  await assert.rejects(runtime.sessions.remove("ses", "msg_false"), /removal could not be confirmed/)
})

// A server's terminal socket, by hand (Node.js has a WebSocket client and no server): the handshake,
// then unmasked text frames and a close frame, as the runtime's server sends them.
const terminalServer = async (t) => {
  const opened = []
  const waiting = []
  const holding = []
  const server = createServer()
  server.on("upgrade", async (request, socket) => {
    t.after(() => socket.destroy())
    // A client that gives up during the handshake resets the connection.
    socket.on("error", () => {})
    const held = holding.shift()
    held?.reached.resolve()
    await held?.release.promise
    if (socket.destroyed) return
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}\r\n\r\n`)
    const connection = { typed: new Promise((resolve) => socket.once("data", resolve)),
      text: (value) => socket.write(Buffer.concat([Buffer.from([0x81, Buffer.byteLength(value)]), Buffer.from(value)])),
      close: () => socket.end(Buffer.from([0x88, 2, 0x03, 0xe8])) }
    const next = waiting.shift()
    if (next) return next(connection)
    opened.push(connection)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  return { base: `http://127.0.0.1:${server.address().port}`, connection: () => opened.length ? Promise.resolve(opened.shift()) : new Promise((resolve) => waiting.push(resolve)),
    // The next connection's handshake waits: reached once it arrives, answered on release().
    hold: () => {
      const held = { reached: Promise.withResolvers(), release: Promise.withResolvers() }
      holding.push(held)
      return { reached: held.reached.promise, release: held.release.resolve }
    } }
}
const serverTerminal = async (t) => {
  const { api } = runtime1194()
  const server = await terminalServer(t)
  const events = new EventEmitter()
  api.event = { on: (type, listener) => { events.on(type, listener); return () => events.off(type, listener) } }
  api.client = { client: { getConfig: () => ({ baseUrl: server.base }) },
    pty: { create: async () => ({ data: { id: "pty_1", pid: 1 } }), update: async () => ({ data: true }), remove: async () => ({ data: true }) } }
  const seen = []
  const ended = Promise.withResolvers()
  const terminal = await tuiRuntime(api).terminals.open({ title: "echo hi", command: "echo hi", cwd: "/", cols: 80, rows: 24 },
    { data: (text) => seen.push(text), reset: () => seen.push("reset"), exit: (code) => { seen.push(["exit", code]); ended.resolve() } })
  t.after(() => terminal.detach())
  const connection = await server.connection()
  // The command is typed into the shell once the socket is open.
  await connection.typed
  return { seen, ended: ended.promise, connection, hold: server.hold, exited: () => events.emit("pty.exited", { properties: { id: "pty_1", exitCode: 0 } }) }
}

test("a server terminal whose exit event overtakes its output still shows what a quick command printed, then ends", { timeout: 20000 }, async (t) => {
  const terminal = await serverTerminal(t)
  terminal.exited()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(terminal.seen, [], "the exit waits for the socket, which the server closes after the last output")
  const closing = Date.now()
  terminal.connection.text("hi\r\n")
  terminal.connection.close()
  await terminal.ended
  assert.deepEqual(terminal.seen, ["hi\r\n", ["exit", 0]])
  assert.ok(Date.now() - closing < 1500, `the socket's close ends it, not the bounded wait (${Date.now() - closing} ms)`)
})

test("a server terminal whose socket closes before its exit event ends once, with the exit code", { timeout: 20000 }, async (t) => {
  const terminal = await serverTerminal(t)
  terminal.connection.text("hi\r\n")
  terminal.connection.close()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(terminal.seen, ["hi\r\n"])
  terminal.exited()
  terminal.exited()
  await terminal.ended
  assert.deepEqual(terminal.seen, ["hi\r\n", ["exit", 0]])
})

test("a server terminal that exits while its socket reconnects ends at once and keeps its screen: no replay is drawn over it", { timeout: 20000 }, async (t) => {
  const terminal = await serverTerminal(t)
  terminal.connection.text("hi\r\n")
  const next = terminal.hold()
  terminal.connection.close()
  // The reconnect, a second after the close, has reached the server and waits for its answer.
  await next.reached
  terminal.exited()
  next.release()
  await terminal.ended
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(terminal.seen, ["hi\r\n", ["exit", 0]])
})

test("a server terminal that exited ends after a bounded wait when its socket never closes", { timeout: 20000 }, async (t) => {
  const terminal = await serverTerminal(t)
  const started = Date.now()
  terminal.exited()
  await terminal.ended
  assert.deepEqual(terminal.seen, [["exit", 0]])
  assert.ok(Date.now() - started >= 1900 && Date.now() - started < 5000, `ended after ${Date.now() - started} ms`)
})

test("voice waits for the final turn, skips output-limit stops and keeps long completed answers", () => {
  const { api } = runtime1194()
  const message = { sessionID: "chat", role: "assistant", agent: "nurel", id: "reply", parentID: "turn", time: {} }
  const text = "The update worked. The checklist is below.\n\n" + "item\n".repeat(6000)
  api.state = {
    session: { messages: () => [{ id: "turn", role: "user" }, message] },
    part: () => [{ type: "reasoning", text: "hidden" }, { type: "text", text }],
  }
  const sessions = tuiRuntime(api).sessions
  assert.equal(sessions.voiceStarted("chat", "turn"), true)
  assert.equal(sessions.voiceStarted("chat", "old"), false)
  assert.equal(sessions.voiceAnswer("chat", "turn"), undefined)
  message.time.completed = 1
  message.finish = "tool-calls"
  assert.equal(sessions.voiceAnswer("chat", "turn"), undefined)
  message.finish = "length"
  assert.equal(sessions.voiceAnswer("chat", "turn"), "")
  message.finish = "stop"
  assert.equal(sessions.voiceAnswer("chat", "turn"), text)
})

test("terminal focus follows repeated complete reports and never takes the input", () => {
  const { api } = runtime1194()
  const reports = []
  const handlers = new Set()
  api.renderer.prependInputHandler = handler => handlers.add(handler)
  api.renderer.removeInputHandler = handler => handlers.delete(handler)
  const off = tuiRuntime(api).input.onTerminalFocus(value => reports.push(value))
  const [report] = handlers
  for (const sequence of ["\x1b[O", "a", "\x1b[200~\x1b[I\x1b[201~", "\x1b[O", "\x1b[I"]) {
    assert.equal(report(sequence), false)
  }
  assert.deepEqual(reports, [false, false, true])
  off()
  assert.equal(handlers.size, 0)
})
