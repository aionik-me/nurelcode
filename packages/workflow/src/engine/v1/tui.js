// The v1 TUI implementation owns the runtime's keymap, command, dialog and lifecycle API.
// Features and views import the engine UI facade. The supported minor profile is 1.19;
// older keybind APIs are refused before any UI registration.
import { isDeepStrictEqual } from "node:util"
import { transcript, EVENT_TYPES, EXPECTATIONS, VERSION_VARIABLE, RUNTIME, LOOK_MARKERS, runtimeProfile, runtimeText, shellEnvironment } from "./server.js"
import { ctrlLeader, sequenceMatcher } from "../../ui/key-bindings.js"
import { uiSessions } from "./sessions.js"
import { messageID, ownParts, promptParts } from "./parts.js"
import { uiFiles } from "./files.js"
import { withTimeout } from "../../timeout-signal.js"
import { latestUserModel } from "../../ui/prompt-model.js"

// NurelCode's names for the places the runtime draws plugin content, and the runtime's names for them.
export const TUI_SLOTS = {
  homeLogo: "home_logo", homeBottom: "home_bottom", homeFooter: "home_footer", promptRight: "session_prompt_right",
  sidebar: "sidebar_content", sidebarFooter: "sidebar_footer", overlay: "app",
}

// The runtime's own commands a NurelCode command may take over with `replaces`, or run with `trigger`.
// exit leaves the UI as /exit does; paste reads this machine's clipboard into the chat prompt. update
// (1.19's /update, "Update OpenCode") installs another runtime version, OpenCode 2 among them, over
// the one NurelCode pins: NurelCode's /update (src/ui/update-model.js) is a command under its name,
// which ranks above it, so the palette and the slash list offer NurelCode's alone. connect (1.19's
// /connect, "Connect provider") signs in to the runtime's own providers, which NurelCode's registry
// never reads: NurelCode's /connect (Nurel Connect, src/ui/connect-dialog.jsx) takes its name the same way.
export const TUI_COMMANDS = { themes: "theme.switch", plugins: "plugins.list", models: "model.list", agents: "agent.list", exit: "app.exit", paste: "prompt.paste", update: "opencode.update", connect: "provider.connect",
  sidebar: "session.sidebar.toggle", palette: "command.palette.show",
  modelCycles: ["model.cycle_recent", "model.cycle_recent_reverse", "model.cycle_favorite", "model.cycle_favorite_reverse"] }

// The width in columns of the runtime's dialog at each size, which it caps at the terminal's width
// less 2; its content has no side padding.
export const TUI_DIALOG_WIDTH = { medium: 60, large: 88, xlarge: 116 }

// What NurelCode relies on in each runtime generation, under the server adapter's profile names
// (runtime minor versions); keys, commands and key dispatch go through api.keymap layers in each
// (tuiProfile). thinking: the stored preference that collapses saved thinking, its shown value, its
// collapsed value and its value when unset. sidebar: the stored choice of the session's sidebar,
// its automatic value (shown on a wide terminal) and its hidden one. fastBoot: the launcher starts the
// UI before the runtime has answered its first requests (src/engine/index.js), so its state says
// ready from the start and the configuration's arrival tells when it has.
export const TUI_PROFILES = {
  "1.19": { fastBoot: true, thinking: { key: "thinking_mode", hidden: "hide", shown: "show", unset: "hide" }, sidebar: { key: "sidebar", auto: "auto", hidden: "hide" } },
}

// What this adapter, and the views through it, rely on in the runtime's TUI API, for a profile:
// `nurelcode runtime verify` checks a candidate against it (C14 the members, C15 the slots, C17 the
// dialog widths). The Files panel and Changes view call the client's file, find, path and vcs members
// on any machine (src/ui/files.jsx, src/files-git.js): a TUI attached from elsewhere reads git
// through them, so local git on the runtime's own machine never hides a missing one.
export const TUI_EXPECTATIONS = {
  members: (profile) => [
    "app.version", "slots.register", "ui.dialog.replace", "ui.dialog.clear", "ui.dialog.setSize", "ui.dialog.depth", "ui.dialog.open", "ui.toast",
    "ui.DialogSelect", "ui.DialogPrompt", "ui.DialogConfirm", "kv.get", "kv.set", "renderer.keyInput.prependListener", "renderer.keyInput.on",
    "renderer.keyInput.off", "renderer.on", "renderer.off", "renderer.width", "renderer.height", "renderer.setTerminalTitle", "renderer.destroy", "route.navigate", "route.current", "lifecycle.onDispose",
    "lifecycle.signal", "client.session.get", "client.session.status", "client.session.prompt", "client.session.promptAsync", "client.session.abort", "client.session.deleteMessage", "client.session.list", "client.session.create", "client.session.messages",
    "client.file.read", "client.file.list", "client.find.files", "client.path.get", "client.vcs.get", "client.vcs.status", "client.vcs.diff",
    "client.permission.list", "client.permission.reply", "client.question.list", "client.instance.dispose", "event.on", "theme.install", "theme.set", "theme.has",
    "theme.current", "theme.selected", "theme.ready", "state.session.messages", "state.session.status", "state.session.get", "state.session.permission", "state.session.question",
    "state.part", "state.path", "state.mcp", ...profile.fastBoot ? ["state.config"] : [],
    ...["keymap.registerLayer", "keymap.getCommands", "keymap.dispatchCommand", "keymap.on", "keymap.parseKeySequence", "keymap.createKeyMatcher",
      "keys.formatSequence", "tuiConfig.keybinds.get"],
  ],
  // The members `api` lacks: what the TUI probe reports for C14.
  missing: (api, profile) => TUI_EXPECTATIONS.members(profile).filter((member) => member.split(".").reduce((value, key) => value?.[key], api) === undefined),
  slots: TUI_SLOTS,
  dialogWidth: TUI_DIALOG_WIDTH,
}

// The keys a keymap runtime binds without a modifier, which its keymap takes before a view's own key
// listener could see them (End and Home move the chat, Esc interrupts it, Tab cycles agents): a
// NurelCode overlay holding the keys is offered them first (input.overlay).
const OVERLAY_KEYS = ["escape", "return", "tab", "shift+tab", "up", "down", "left", "right", "home", "end", "pageup", "pagedown", "space", "backspace"]
// Above the runtime's own layers (0 and 1) and below its which-key overlay (1000).
const OVERLAY_PRIORITY = 10
// A keymap runtime's commands that paste the clipboard into its chat prompt and that submit a text
// area, which name their keys.
const PASTE_COMMAND = "prompt.paste"
const SUBMIT_COMMAND = "input.submit"
// NurelCode's commands rank above the runtime's own, so a replacement wins however often the runtime
// registers its command again (it does whenever that command's title changes).
const COMMAND_PRIORITY = 1
// The parent of NurelCode's hidden sessions: an id no session has. The runtime's session list and
// --continue offer only sessions without a parent, and no chat's family holds a child of this one.
const HIDDEN_PARENT = "ses_nurelcode_hidden"
// The runtime's events for a permission ask and for a question the user must answer.
const ASK_EVENTS = { permission: "permission.asked", question: "question.asked" }
// The permissions whose asks the runtime's prompt describes (the command, the file, the folder); any
// other it names only by its permission ("Call tool git_init").
const DESCRIBED = ["edit", "read", "glob", "grep", "list", "bash", "task", "webfetch", "websearch", "external_directory", "doom_loop"]
// One exit-output transform per renderer, including repeated adapter instances for the same host.
const exiting = new WeakSet()

// The runtime reports its version, or inherits the launcher's. A keymap API is required even
// when a candidate's version is unreadable: a removed legacy profile is never inferred from shape.
export function tuiProfile(api, options) {
  if (!api.keymap) throw new Error(`The runtime's terminal API is unsupported (keymap layers required). Re-run ./setup.sh to install runtime ${RUNTIME.version}.`)
  const chosen = runtimeProfile(api.app?.version ?? options?.runtimeVersion ?? process.env[VERSION_VARIABLE])
  return { name: chosen.profile, ...TUI_PROFILES[chosen.profile], version: chosen.version, known: chosen.known }
}

// The runtime's input parser reads an Esc and a report arriving right behind it (a moving mouse's, or
// the terminal's focus report) as one Alt-prefixed sequence it cannot name, and drops both: Esc then
// fails now and then wherever the mouse moves. No report carries that prefix (a terminal puts a mouse
// event's modifiers in the report), so the pair is emitted apart where the parser emits it: the Esc,
// then the report. Input behind the pair is not queued yet there, and the parser's pending bytes (a
// key still arriving) stay as they are.
const MERGED_REPORT = /^\x1b(\x1b\[(?:<\d+;\d+;\d+[Mm]|[IO]))$/

function splitMergedEscape(renderer, lifecycle) {
  const parser = renderer?.stdinParser
  if (typeof parser?.emitKeyOrResponse !== "function" || typeof parser.emitMouse !== "function") return
  const original = parser.emitKeyOrResponse
  const emit = function (protocol, sequence) {
    const report = typeof sequence === "string" ? MERGED_REPORT.exec(sequence)?.[1] : undefined
    if (!report) return original.call(this, protocol, sequence)
    original.call(this, "unknown", "\x1b")
    if (report.startsWith("\x1b[<")) return this.emitMouse(Buffer.from(report), "sgr")
    return original.call(this, protocol, report)
  }
  parser.emitKeyOrResponse = emit
  lifecycle.onDispose(() => { if (parser.emitKeyOrResponse === emit) parser.emitKeyOrResponse = original })
}

export function tuiRuntime(api, options) {
  const profile = tuiProfile(api, options)
  // Each of NurelCode's views that follows the terminal's size adds a resize listener to the renderer,
  // so the home screen with a dialog open holds more than Node's default of 10, and Node's leak warning
  // would reach the runtime's log, which the launcher prints at exit. No screen reaches this count.
  if (typeof api.renderer?.setMaxListeners === "function" && api.renderer.getMaxListeners() < 64) api.renderer.setMaxListeners(64)
  const lifecycle = {
    onDispose: (dispose) => api.lifecycle.onDispose(dispose),
    get signal() { return api.lifecycle.signal },
  }
  splitMergedEscape(api.renderer, lifecycle)
  // A hidden session's id by title, found once (or created) per server.
  const hidden = new Map()
  const hiddenSession = (title) => {
    if (!hidden.has(title)) hidden.set(title, findHidden(api, title).catch((error) => {
      hidden.delete(title)
      throw error
    }))
    return hidden.get(title)
  }
  const leader = { match: undefined }
  // The elements whose paste key already goes to the chat, each with what stops it (input.catchPaste).
  const pasting = new WeakMap()
  const reserved = new WeakMap()
  // The listeners of each routes' box for mouse events on the runtime's screen (hearScreen).
  const pressing = new WeakMap()
  // fn(event) hears each mouse event on the runtime's own screen (layout.onPress,
  // clipboard.watchScreen): it rises through the routes' box, which handles it first, and fn hears
  // it there, before the box's parent does. element is an overlay's box. Returns the function that
  // stops it; where the layout is not the one expected nothing is heard.
  const hearScreen = (element, fn) => {
    const routes = routesBox(element, reserved)
    if (!routes) return () => {}
    if (!pressing.has(routes)) {
      const listeners = new Set()
      const own = routes.onMouseEvent
      routes.onMouseEvent = function (event) {
        own?.call(this, event)
        ;[...listeners].forEach((listener) => listener(event))
      }
      pressing.set(routes, listeners)
    }
    const listeners = pressing.get(routes)
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }
  const mouseHolds = { count: 0 }
  const shownDialog = { entry: undefined }
  // The sessions the runtime asked the user something in since this UI started (asks.waiting), each
  // with whether its ask was seen waiting: one seen and since answered is forgotten until it asks
  // again; one not seen yet is kept, as the runtime's state may follow its ask's event a moment later.
  const asked = new Map()
  const answered = () => profile.fastBoot ? Object.keys(api.state?.config ?? {}).length > 0 : api.state?.ready !== false
  const sessions = uiSessions(api, answered)
  const navigation = { sequence: 0 }
  return {
    profile,
    sessions: {
      ...sessions,
      async newChat() {
        const created = await api.client.session.create({})
        if (!created?.data?.id || created.error || created.data.parentID) throw new Error("Could not open a Main conversation.")
        return created.data.id
      },
      voiceStarted(sessionID, receipt) {
        const reply = api.state.session.messages(sessionID).findLast(item => item.role === "assistant" && item.sessionID === sessionID && item.parentID === receipt)
        return Boolean(reply && api.state.part(reply.id).some(part => part.type === "text" && !part.ignored && !part.synthetic && part.text?.trim()))
      },
      voiceAnswer(sessionID, receipt) {
        const messages = api.state.session.messages(sessionID)
        const user = messages.findLast((item) => item.role === "user")
        if (user?.id !== receipt) {
          if (messages.some((item) => item.id === receipt)) throw new Error("A newer message has taken over the chat.")
          return
        }
        const reply = messages.findLast((item) => item.role === "assistant" && item.parentID === receipt && item.sessionID === sessionID)
        if (reply?.error) throw new Error("Main’s turn was interrupted. Check chat before trying again.")
        // A completed output-limit stop has no safe spoken conclusion.
        // Release Talk instead of polling the same partial answer forever.
        if (reply?.finish === "length" && transcript.isComplete(reply)) return ""
        if (!transcript.isFinished(reply)) return
        if (reply.agent !== "nurel" || api.state.part(reply.id).some((part) => part.type === "tool")) return ""
        return api.state.part(reply.id).filter((part) => part.type === "text" && !part.ignored && !part.synthetic
          && (!part.sessionID || part.sessionID === sessionID)).map((part) => part.text).join("\n")
      },
      lastReply(sessionID) {
        if (!sessionID) return ""
        const last = api.state.session.messages(sessionID).findLast((message) =>
          message.sessionID === sessionID && message.role === "assistant" && !message.summary && !message.error && message.time?.completed
          && message.finish !== "tool-calls" && message.finish !== "length")
        if (!last) return ""
        return api.state.part(last.id).filter((part) => part.type === "text" && !part.ignored && !part.synthetic
          && (!part.sessionID || part.sessionID === sessionID)).map((part) => part.text).join("\n")
      },
      // Sends text to a session as agent (on model, when given) and returns once the server has
      // taken it, not once the turn it starts ends; a refusal throws, in the runtime's words.
      async say(sessionID, { agent, model, text, receipt = false, spoken = false }) {
        const id = receipt ? messageID() : undefined
        const reply = await api.client.session.promptAsync({ sessionID, agent, ...(id && { messageID: id }), ...(model ? { model } : {}), parts: promptParts(text, spoken) })
        if (reply?.error) throw new Error(runtimeText(JSON.stringify(reply.error)).slice(0, 200))
        return id
      },
      // Stops the session's turn, as Esc does; resolves once the server has taken the stop.
      async stop(sessionID) {
        const reply = await api.client.session.abort({ sessionID })
        if (reply?.error) throw new Error(`the reply did not stop: ${runtimeText(JSON.stringify(reply.error)).slice(0, 200)}`)
      },
      // Sends one of the user's messages again, in its place, to start a turn on it: the message is
      // taken back and the parts the user wrote go as a new one from the same agent and model (the
      // runtime stamps a message submitted again under its id with a new time, and its TUI, which files
      // messages by time and id, would draw it twice). False when it holds nothing of the user's. A
      // message refused once taken back is put back as written, without a reply, and the refusal thrown;
      // one that cannot be put back either has its words in the error, which the user sees. It is taken
      // back before the new one goes because the runtime refuses to delete a message while a turn runs
      // (SessionHttpApi.deleteMessage asserts the session idle, 1.19.4), and the new one starts one.
      async resend(sessionID, messageID) {
        const message = api.state.session.messages(sessionID).find((item) => item.id === messageID)
        const parts = ownParts(api.state.part(messageID))
        if (!message || !parts.length) return false
        const taken = await api.client.session.deleteMessage({ sessionID, messageID })
        if (taken?.error) throw new Error(`the message could not be taken back: ${runtimeText(JSON.stringify(taken.error)).slice(0, 200)}`)
        const send = (extra = {}) => api.client.session.promptAsync({ sessionID, agent: message.agent ?? "nurel", ...(message.model ? { model: message.model } : {}),
          // 1.19 keeps a user message's variant in its model ({ providerID, modelID, variant }).
          ...(message.model?.variant ? { variant: message.model.variant } : {}), ...extra, parts }).then((reply) => { if (reply?.error) throw new Error(runtimeText(JSON.stringify(reply.error)).slice(0, 200)) })
        await send().catch(async (error) => {
          const kept = await send({ noReply: true }).then(() => true, () => false)
          if (kept) throw new Error(`main did not take it: ${error.message}`)
          throw new Error(`main did not take it (${error.message}) and it could not be put back; it said: "${parts.filter((part) => part.type === "text").map((part) => part.text).join(" ").slice(0, 500)}"`)
        })
        return true
      },
      // Summarises one of the user's waiting messages in owned fields only, so queued-message
      // controls never inspect raw runtime parts outside this adapter.
      inspect(sessionID, messageID) {
        const message = api.state.session.messages(sessionID).find((item) => item.id === messageID)
        if (!message) return undefined
        const parts = ownParts(api.state.part(messageID))
        return {
          id: messageID,
          empty: !parts.length,
          peer: parts.some((part) => Boolean(part.metadata?.nurelPeer)),
          nonText: parts.some((part) => part.type !== "text"),
          text: parts.filter((part) => part.type === "text").map((part) => part.text).join("\n"),
        }
      },
      // Deletes one message from an idle session; throws on runtime refusal or absent confirmation.
      async remove(sessionID, messageID) {
        const taken = await api.client.session.deleteMessage({ sessionID, messageID })
        if (taken?.error) throw new Error(`the message could not be taken back: ${runtimeText(JSON.stringify(taken.error)).slice(0, 200)}`)
        if (taken?.data !== true) throw new Error("the message removal could not be confirmed")
      },
    },
    files: uiFiles(api),
    // The runtime's instance for this screen's project: restart() disposes it, which the runtime
    // starts again at once and every attached screen answers by reading its state afresh from the
    // server (as a configuration reload does).
    instance: {
      restart: async () => {
        const reply = await api.client.instance.dispose({ directory: api.state.path.directory })
        if (reply?.error) throw new Error(runtimeText(JSON.stringify(reply.error)).slice(0, 200))
      },
    },
    // Keep palette replacement reactive instead of freezing the initial theme.
    get colors() { return api.theme.current },
    themes: {
      install: (file) => api.theme.install(file),
      select: (name) => api.theme.set(name),
      has: (name) => api.theme.has(name),
      get selected() { return api.theme.selected },
      get ready() { return api.theme.ready },
    },
    terminal: {
      size: () => ({ width: api.renderer.width, height: api.renderer.height }),
      title: (value) => api.renderer.setTerminalTitle(value),
      // Image protocols are best effort when the host has no raw terminal output.
      write: (sequence) => api.renderer.writeOut?.(sequence),
      // The host restores stdout during destroy. Decorate later output only after that
      // restoration, so the running TUI keeps its own output handler and native TTY.
      decorateExit(transform, stream = process.stdout) {
        const renderer = api.renderer
        if (exiting.has(renderer)) return false
        exiting.add(renderer)
        const destroy = renderer.destroy
        renderer.destroy = function (...args) {
          const result = Reflect.apply(destroy, this, args)
          const write = stream.write
          stream.write = function (chunk, ...rest) {
            return Reflect.apply(write, this, [transform(chunk), ...rest])
          }
          return result
        }
        return true
      },
    },
    // Whether the runtime has answered the UI's first requests: its agents and configuration loaded.
    answered,
    // NurelCode's key ids with their default keys ("<leader>o"); the plugin option `keybinds` rebinds
    // them. get(id) is the key; every(id) the keys a command's `key` takes, a default leader key also
    // with Ctrl held for its second key (ctrlLeader); print(id) is the key as the user reads it.
    keys(defaults) {
      const set = keymapKeys(api, defaults, options?.keybinds)
      return { get: (id) => set.get(id), every: (id) => set.every(id), print: (id) => set.print(id), matcher: (id) => commandMatcher(api, set.every(id)) }
    },
    // The key the runtime binds to one of its own commands (a TUI_COMMANDS value) as the user reads
    // it, "" for none: the keys of /agents and /themes, which NurelCode's replacements keep, and the
    // paste key the chat names for pasting pictures. Of a binding's comma-separated keys (the sidebar's
    // "<leader>b,<leader>ctrl+b", src/tui-config.js), the first.
    nativeKey: (command) => api.tuiConfig.keybinds.get(command).map((bind) => bind.key.split(",").find(Boolean)).filter(Boolean)
      .map((key) => api.keys.formatSequence(api.keymap.parseKeySequence(key))).find(Boolean) ?? "",
    // NurelCode's commands as one keymap layer, from items { id, title, description, category, slash,
    // aliases, key, hidden, enabled, run }; one with `replaces: TUI_COMMANDS.x` takes over that runtime
    // command and its key. Unregistered with the plugin, or by the function returned: a list that
    // changes is registered again, as the runtime registers its own commands again (commandLayer).
    commands: (items) => commandLayer(api, items),
    // Runs one of the runtime's own commands (a TUI_COMMANDS value) as its key or palette entry does:
    // trigger(TUI_COMMANDS.models) opens the model list.
    trigger: (command) => api.keymap.dispatchCommand(command),
    // While it is taken, the runtime's quit (its command and keys: /exit, Ctrl+C on an empty prompt)
    // calls ask() instead; ask() returns false to quit as the runtime would. quit() quits for real.
    // The function returned ends it.
    takeQuit(ask) {
      const state = { bypass: false }
      const native = api.keymap.getCommands({ visibility: "registered", filter: (command) => command.name === TUI_COMMANDS.exit })[0] ?? { namespace: "palette" }
      const stop = api.keymap.registerLayer({ priority: COMMAND_PRIORITY, commands: [{ ...native, name: TUI_COMMANDS.exit, run: () => state.bypass ? false : ask() }] })
      return Object.assign(() => stop(), {
        quit() {
          state.bypass = true
          api.keymap.dispatchCommand(TUI_COMMANDS.exit)
        },
      })
    },
    // map: a TUI_SLOTS name → render({ sessionID }); slots beside a session get the session on screen.
    // A higher `order` draws later among plugins. 1.19.3 keeps these names and adds app_bottom.
    slots(map, placement) {
      const unregister = api.slots.register({ order: placement?.order, slots: Object.fromEntries(Object.entries(map).map(([name, render]) => {
        if (!Object.hasOwn(TUI_SLOTS, name)) throw new Error(`Unknown TUI slot: ${name}`)
        // A getter keeps the session reactive, as reading it inside the JSX would.
        return [TUI_SLOTS[name], (_context, value) => render({ get sessionID() { return value.session_id } })]
      })) })
      // Both generations return the registration's id, not a function to undo it; the plugin's
      // disposal unregisters it.
      if (typeof unregister !== "function") return () => {}
      lifecycle.onDispose(unregister)
      return unregister
    },
    dialog: {
      // render replaces any open dialog. The runtime resets the size on each replace, so it is set after.
      open(render, settings) {
        const entry = { render, settings, kept: false }
        shownDialog.entry = entry
        // The runtime calls a dialog's onClose whenever it leaves the stack: Esc, a clear, or a
        // dialog of the runtime's own replacing it.
        api.ui.dialog.replace(render, () => {
          if (shownDialog.entry === entry) shownDialog.entry = undefined
          if (!entry.kept) settings?.onClose?.()
        })
        if (settings?.size) api.ui.dialog.setSize?.(settings.size)
      },
      // The dialog of NurelCode's on screen, { render, settings } as opened, until it closes; undefined
      // while none is, or while one of the runtime's own took its place.
      current: () => shownDialog.entry,
      resize: (size) => api.ui.dialog.setSize?.(size),
      // keep: the dialog of NurelCode's on screen steps aside to open again later, so its onClose,
      // which ends it, does not run.
      close(options) {
        if (options?.keep && shownDialog.entry) shownDialog.entry.kept = true
        api.ui.dialog.clear()
      },
      // How many dialogs are stacked; a view compares it to skip keys meant for a dialog above it.
      depth: () => api.ui.dialog.depth,
      isOpen: () => api.ui.dialog.open,
      toast: (toast) => api.ui.toast(toast),
      // The runtime's dialog components, for JSX: <rt.dialog.Select title options onSelect onMove current />.
      get Select() { return api.ui.DialogSelect },
      get Prompt() { return api.ui.DialogPrompt },
      get Confirm() { return api.ui.DialogConfirm },
    },
    input: {
      // Selection-aware actions run after the mouse release has been handled.
      click: (action) => clickHandler(api.renderer, action),
      // Activity observation takes no input: raw bytes include mouse activity; hosts without
      // that stream report keys and pastes instead. Keep cleanup on the original renderer.
      onActivity(fn) {
        const renderer = api.renderer
        const stdin = renderer.stdin?.on ? renderer.stdin : undefined
        if (stdin) stdin.on("data", fn)
        if (!stdin) renderer.keyInput.on("keypress", fn)
        if (!stdin) renderer.keyInput.on("paste", fn)
        renderer.on("resize", fn)
        return () => {
          stdin?.removeListener("data", fn)
          if (!stdin) renderer.keyInput.off("keypress", fn)
          if (!stdin) renderer.keyInput.off("paste", fn)
          renderer.off("resize", fn)
        }
      },
      // Key and paste listeners that run before the runtime's own (the last one added runs first, and
      // after the runtime's keymap was made), so a view holding the keys sees each key or paste first.
      // Returns the function that removes them.
      prepend(listeners) {
        if (listeners.key) api.renderer.keyInput.prependListener("keypress", listeners.key)
        if (listeners.paste) api.renderer.keyInput.prependListener("paste", listeners.paste)
        return () => {
          if (listeners.key) api.renderer.keyInput.off("keypress", listeners.key)
          if (listeners.paste) api.renderer.keyInput.off("paste", listeners.paste)
        }
      },
      // The keys of a NurelCode overlay (a view drawn over the chat, or a dialog of its own):
      // Navigation keys reach an active overlay through a keymap layer above the runtime's. Modified keys
      // retain their normal path, including the runtime's clipboard read. Other keys reach the view
      // listener once, and inactive overlays take nothing. Returns the function that removes them.
      overlay(handler, active) {
        const offered = new WeakSet()
        const listener = (event) => { if (!offered.has(event) && (active?.() ?? true)) handler(event) }
        api.renderer.keyInput.on("keypress", listener)
        const unbind = api.keymap.registerLayer({ priority: OVERLAY_PRIORITY, enabled: active ?? true, bindings: OVERLAY_KEYS.map((key) => ({ key, cmd: (context) => {
          offered.add(context.event)
          handler(context.event)
          return context.event.defaultPrevented
        } })) })
        return () => {
          api.renderer.keyInput.off("keypress", listener)
          unbind()
        }
      },
      // A child has no editable prompt. Let the runtime own busy-session
      // interrupts and every dialog. Only an idle child needs an Esc binding.
      childBack(back) {
        return api.keymap.registerLayer({ priority: OVERLAY_PRIORITY - 1,
          bindings: [{ key: "escape", cmd: () => api.ui.dialog.depth === 0 && back() }] })
      },
      // The element that holds the keys.
      focused: () => api.renderer.currentFocusedRenderable,
      // fn(element) runs whenever a text area takes the keys, as the chat prompt does after a dialog
      // closes. Returns the function that stops it.
      onFocus(fn) {
        api.renderer.on("focused_editor", fn)
        return () => api.renderer.off("focused_editor", fn)
      },
      // Observe text changes, including asynchronous paste, without changing the editor's own
      // content handler or registering an input listener. Unknown editor APIs keep the UI's poll.
      onEditorChange(editor, fn) {
        const buffer = editor?.editBuffer
        if (typeof buffer?.on !== "function" || typeof buffer?.off !== "function") return () => {}
        const changed = () => { if (!editor.isDestroyed) fn() }
        buffer.on("content-changed", changed)
        return () => buffer.off("content-changed", changed)
      },
      // A live text area: typed text and pastes go to it.
      isEditor: (element) => Boolean(element) && !element.isDestroyed && typeof element.plainText === "string",
      // What a text area holds, as its text shows it: { text, held }, held when some of it stands for
      // what was pasted (a picture, a long paste), which the chat prompt keeps apart from its text.
      draftOf: (editor) => ({ text: editor.plainText, held: (editor.extmarks?.getVirtual?.() ?? []).length > 0 }),
      // Puts text in a text area, as the chat prompt's own set does, with the cursor after it: the
      // prompt takes it as typed (its content change).
      setDraft(editor, text) {
        editor.setText(text)
        editor.gotoBufferEnd?.()
      },
      // Gives a text area a paste as if it held the keys: its own paste handler, then its default one.
      paste(editor, event) {
        editor.onPaste?.call(editor, event)
        if (!event.defaultPrevented) editor.handlePaste?.(event)
        event.preventDefault()
      },
      // Gives a text area a key as its own key bindings (its keyBindings, then typing) take it, for an
      // editor of NurelCode's that takes its keys before the runtime's (the Files panel). A keymap
      // runtime suspends a focused text area's own bindings and acts for them from its keymap, which
      // never sees these keys, so the suspension is lifted for this key.
      editKey(editor, event) {
        if (editor.traits?.suspend !== true) return editor.handleKeyPress(event)
        const traits = editor.traits
        editor.traits = { ...traits, suspend: false }
        const handled = editor.handleKeyPress(event)
        editor.traits = traits
        return handled
      },
      // fn(event) takes the pastes that reach element while it holds the keys, and the runtime's own
      // paste key (Ctrl+V unless rebound: its clipboard read) pastes into chat(), the chat prompt, as
      // it does while the prompt holds the keys. The runtime binds it to its prompt alone, so a layer on element
      // runs the runtime's paste command there as if the prompt held the keys. One layer an element,
      // however often it takes the keys; the function returned removes it once the view is gone (a
      // second catch's does nothing), so a view opened again and again leaves no layers behind.
      catchPaste(element, fn, chat) {
        element.onPaste = fn
        if (pasting.has(element)) return () => {}
        const unbind = api.keymap.registerLayer({ target: element, bindings: api.tuiConfig.keybinds.get(PASTE_COMMAND).map((binding) => ({ ...binding, cmd: (context) => {
          const editor = chat?.()
          return Boolean(editor && !editor.isDestroyed) && api.keymap.dispatchCommand(PASTE_COMMAND, { event: context.event, focused: editor }).ok
        } })) })
        const stop = () => {
          if (pasting.get(element) !== stop) return
          pasting.delete(element)
          unbind()
        }
        pasting.set(element, stop)
        return stop
      },
      // Gives a text area `text` as if the terminal had pasted it there: in the chat prompt a picture's
      // or PDF's path attaches it, as a terminal's paste of one does. Resolves once the text area took it.
      pasteText(editor, text) {
        const event = { type: "paste", bytes: new TextEncoder().encode(text), metadata: undefined, defaultPrevented: false, propagationStopped: false,
          preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.propagationStopped = true } }
        const taken = editor.onPaste?.call(editor, event)
        if (!event.defaultPrevented) editor.handlePaste?.(event)
        event.preventDefault()
        return Promise.resolve(taken)
      },
      // While it is taken, the runtime's own paste (its paste key, Ctrl+V unless rebound, and an empty
      // paste, which the chat prompt takes as that key) calls run() instead of reading this machine's
      // clipboard; run() returns false to leave it to the runtime. native(editor) runs the runtime's
      // own paste once while this layer steps aside. The function
      // returned ends it.
      takePaste(run) {
        const state = { bypass: false }
        const native = api.keymap.getCommands({ visibility: "registered", filter: (command) => command.name === PASTE_COMMAND })[0]
        const stop = api.keymap.registerLayer({ priority: COMMAND_PRIORITY, commands: [{ namespace: "palette", category: "Prompt", ...native, title: "Paste", hidden: true,
          name: PASTE_COMMAND, run: () => state.bypass ? false : run() }] })
        return Object.assign(() => {
          stop()
        }, {
          native(editor) {
            state.bypass = true
            api.keymap.dispatchCommand(PASTE_COMMAND, editor ? { focused: editor } : undefined)
            state.bypass = false
          },
        })
      },
      // fn(true) when the terminal reports it has the user's focus, fn(false) when it lost it (only
      // where the terminal, and tmux, report focus). Returns the function that stops it.
      onTerminalFocus(fn) {
        // The renderer coalesces consecutive blur reports. If focus-in was
        // lost and typing resumed, the next blur still has to stop capture.
        // Observe complete reports only, letting the runtime handle all input.
        if (api.renderer.prependInputHandler && api.renderer.removeInputHandler) {
          const report = sequence => {
            if (sequence === "\x1b[I" || sequence === "\x1b[O") fn(sequence === "\x1b[I")
            return false
          }
          api.renderer.prependInputHandler(report)
          return () => api.renderer.removeInputHandler(report)
        }
        const focus = () => fn(true)
        const blur = () => fn(false)
        api.renderer.on("focus", focus)
        api.renderer.on("blur", blur)
        return () => {
          api.renderer.off("focus", focus)
          api.renderer.off("blur", blur)
        }
      },
      // claim(text) may take a line typed in the chat prompt before the runtime sends it (true), and
      // the prompt is emptied as after a send. A layer above the prompt offers each line to claim()
      // on the submit key, before a server refusal could be displayed as a failed send.
      // A promise taken from claim() takes the line at once but empties the prompt only when it
      // resolves true: a line that was not saved stays for the user to send again. Meanwhile the
      // same line submitted again is not offered twice. Returns the function that stops it.
      // The line is what the prompt would send: a long paste shows as a placeholder ([Pasted ~N
      // lines]) that its getClipboardText expands. A picture or PDF shows as one too, which expanding
      // leaves as it is, and it goes only with the runtime's own send: claim(text, { pictures }) hears
      // that the line holds one. Only the chat prompt's lines are offered: not a line in its shell mode
      // (a command for the shell), nor one in another text area.
      claimSubmit(claim) {
        const pending = new Set()
        return api.keymap.registerLayer({ priority: OVERLAY_PRIORITY, enabled: () => api.ui.dialog.depth === 0,
          bindings: api.tuiConfig.keybinds.get(SUBMIT_COMMAND).map((binding) => ({ ...binding, cmd: () => {
            const editor = api.renderer.currentFocusedEditor
            if (!editor || editor.isDestroyed || editor.traits?.role !== "prompt" || editor.traits.status === "SHELL") return false
            const expand = (shown) => editor.getClipboardText?.(shown) ?? shown
            const text = expand(editor.plainText)
            if (pending.has(text)) return true
            const pictures = (editor.extmarks?.getVirtual?.() ?? []).some((mark) => {
              const shown = editor.getTextRange?.(mark.start, mark.end)
              return shown === undefined || expand(shown) === shown
            })
            const taken = claim(text, { pictures })
            if (!taken) return false
            if (taken === true) {
              editor.clear()
              return true
            }
            pending.add(text)
            void Promise.resolve(taken).catch(() => false).then((saved) => {
              pending.delete(text)
              // A prompt edited meanwhile is the user's newer draft.
              if (saved === true && !editor.isDestroyed && expand(editor.plainText) === text) editor.clear()
            })
            return true
          } })) })
      },
      // Whether a key is the runtime's leader (Ctrl+X unless rebound).
      leader(event) {
        leader.match ??= leaderMatcher(api)
        return leader.match(event)
      },
      // The first configured leader, for a dock's hints and for sending that key to its shell.
      leaderKey: () => leaderBinding(api),
    },
    // Room for a panel docked beside or below the chat. The runtime lays its screen out as one
    // column: the routes' box (the home screen or the session, growing to fill it), the app_bottom
    // slot, then the app slot where NurelCode's overlays mount. Margins on the routes' box reflow the
    // chat into what is left, so a docked panel hides none of it. element is an overlay's box; false
    // when the layout is not the one expected, and the panel then draws over the chat.
    layout: {
      reserve(element, margins) {
        const routes = routesBox(element, reserved)
        if (!routes) return false
        const next = { marginLeft: margins?.left ?? 0, marginRight: margins?.right ?? 0, marginBottom: margins?.bottom ?? 0 }
        const last = reserved.get(routes) ?? { marginLeft: 0, marginRight: 0, marginBottom: 0 }
        for (const key of Object.keys(next)) if (last[key] !== next[key]) routes[key] = next[key]
        reserved.set(routes, next)
        return true
      },
      // fn(event) hears each mouse button pressed on the runtime's own screen: the chat or the home
      // screen, their messages, prompt and sidebar, after what was pressed handled it (the chat
      // prompt takes the keys on a press). A press there rises through the routes' box, which keeps
      // its own handling of it; NurelCode's overlays sit beside that box, so a press on one is not
      // heard. element is an overlay's box. Returns the function that stops it; where the layout is
      // not the one expected nothing is heard.
      onPress: (element, fn) => hearScreen(element, (event) => { if (event.type === "down") fn(event) }),
    },
    terminals: terminalTransport(api),
    // Over SSH and inside tmux, text selected with the mouse goes where copy(text) puts text
    // (selectionClipboard): watch(element) in a NurelCode view (element is its box),
    // watchScreen(element) on the runtime's own screen, the chat and the home screen (element is an
    // overlay's box; it returns the function that stops it); onSelection(fn) hears copyText's result
    // for each such selection. copy(text) puts text on a clipboard the user can reach and says
    // whether it surely got there (copyText); useMac(link) sends all of them to the user's Mac first
    // while a companion is connected (src/companion.js).
    clipboard: selectionClipboard(api, hearScreen, options?.env ?? process.env),
    // release() hands the mouse to the terminal, which then selects text itself, until the function
    // it returns takes the mouse back (once every release made meanwhile has been undone).
    mouse: { release: () => releaseMouse(api, mouseHolds) },
    // Shows another session in place of the one on screen, as the runtime's session list does.
    route: {
      sessionID: () => api.route.current.params?.sessionID,
      // Copy the identity now: a host may mutate its route object before a queued action runs.
      current() {
        const route = api.route.current
        return { view: route.name, sessionID: route.params?.sessionID }
      },
      openSession(sessionID) {
        const sequence = ++navigation.sequence
        const move = options?.moved?.()
        const directory = api.state?.path?.directory
        if (!move?.from || !directory) return api.route.navigate("session", { sessionID })
        return withTimeout(3000, (signal) => sessions.info(sessionID, { directory, signal }), api.lifecycle?.signal).then((session) => {
          if (api.lifecycle?.signal?.aborted || sequence !== navigation.sequence || api.state?.path?.directory !== directory) return false
          // Only the exact old project is unavailable. Sessions in the new root or another
          // folder keep their ordinary navigation behavior.
          if (session.directory === move.from || session.directory?.startsWith(`${move.from}/`)) {
            api.ui.toast({ title: "NurelCode", variant: "warning", duration: 15000,
              message: `This session was made in ${session.directory} and cannot be reopened in ${directory} after the project moved. Start a new main session here; cancel interrupted tasks and use workflow_task_start continue_from with their task ID, or request a fresh review of the same candidate.` })
            return false
          }
          return api.route.navigate("session", { sessionID })
        }).catch((error) => {
          if (!api.lifecycle?.signal?.aborted && sequence === navigation.sequence) api.ui.toast({ title: "NurelCode", variant: "warning", duration: 15000, message: `Cannot reopen this session: ${error.message}. Start a new main session here; its earlier task branches and work remain available through workflow_task_start continue_from.` })
          return false
        })
      },
      openHome() { navigation.sequence++; return api.route.navigate("home") },
      // The session on screen and its latest user message's agent and model, as the chat prompt reads
      // them (src/ui/prompt-model.js); read in an effect, it follows both.
      promptSeen() {
        const sessionID = api.route.current.params?.sessionID
        return { sessionID, ...sessionID ? latestUserModel(api.state.session.messages(sessionID)) : {} }
      },
      // Opens the session on screen again, as leaving it and coming back does: the chat prompt then takes
      // its model from the session's latest user message again (src/ui/prompt-model.js). Another
      // navigation meanwhile (openSession, openHome, the user's) wins.
      reopen(sessionID) {
        const sequence = ++navigation.sequence
        api.route.navigate("home")
        setTimeout(() => {
          if (api.lifecycle?.signal?.aborted || sequence !== navigation.sequence || api.route.current.name !== "home") return
          api.route.navigate("session", { sessionID })
        }, 0)
      },
    },
    // What the runtime waits on the user for: its permission asks and the question tool's questions,
    // in any session. Its own prompt for one shows only in the chat of a session without a parent,
    // for that session and its direct children, never in a child's chat or for a grandchild.
    asks: {
      // fn() whenever the runtime asks the user something, in any session, and once for what it
      // asked before this UI started. Returns the function that stops it.
      onChange(fn) {
        const note = (event) => {
          if (typeof event?.properties?.sessionID !== "string") return
          asked.set(event.properties.sessionID, false)
          fn()
        }
        const stops = [ASK_EVENTS.permission, ASK_EVENTS.question].map((type) => api.event.on(type, note))
        void Promise.resolve().then(() => Promise.all([api.client.permission.list(), api.client.question.list()])).then((lists) => {
          lists.flatMap((list) => list?.data ?? []).forEach((item) => asked.set(item.sessionID, false))
          if (asked.size) fn()
        }, () => {})
        return () => stops.forEach((stop) => typeof stop === "function" && stop())
      },
      // The asks waiting now, oldest first, as the runtime holds them (reactive: read in a memo, it
      // follows them being answered): { id, kind ("permission" or "question"), sessionID,
      // permission, patterns, questions }. The runtime's ids sort by when they were made, after
      // their kind's prefix.
      waiting() {
        const current = api.route.current.params?.sessionID
        return [...new Set([...current ? [current] : [], ...asked.keys()])].flatMap((sessionID) => {
          const asks = [
            ...api.state.session.permission(sessionID).map((item) => ({ id: item.id, kind: "permission", sessionID, permission: item.permission, patterns: item.patterns ?? [] })),
            ...api.state.session.question(sessionID).map((item) => ({ id: item.id, kind: "question", sessionID, questions: (item.questions ?? []).map((question) => question.question) })),
          ]
          if (asks.length && asked.has(sessionID)) asked.set(sessionID, true)
          if (!asks.length && asked.get(sessionID)) asked.delete(sessionID)
          return asks
        }).sort((a, b) => a.id.slice(a.id.indexOf("_")).localeCompare(b.id.slice(b.id.indexOf("_"))))
      },
      // Whether the runtime's prompt for the ask says what it wants, rather than its permission's name alone.
      described: (ask) => ask.kind !== "permission" || DESCRIBED.includes(ask.permission),
      // Whether the runtime draws its own prompt for the ask on the screen now (reactive).
      shown(ask) {
        if (api.route.current.name !== "session") return false
        const current = api.route.current.params?.sessionID
        if (api.state.session.get(current)?.parentID) return false
        return ask.sessionID === current || api.state.session.get(ask.sessionID)?.parentID === current
      },
      // Who asks: the session's title, the agent of its latest turn and the session whose chat shows
      // the runtime's prompt for it (its parent for a direct child).
      origin(ask) {
        const session = api.state.session.get(ask.sessionID)
        const agent = api.state.session.messages(ask.sessionID).findLast((message) => message.role === "assistant" || message.role === "user")?.agent
        return { title: session?.title ?? ask.sessionID, agent, chat: session?.parentID ?? ask.sessionID }
      },
      // Answers a permission ask as the runtime's prompt does: "once", "always" or "reject".
      reply(ask, answer) {
        const directory = api.state.session.get(ask.sessionID)?.directory
        return Promise.resolve(api.client.permission.reply({ requestID: ask.id, reply: answer, ...directory ? { directory } : {} })).then((reply) => {
          if (reply?.error) throw new Error(`The runtime did not take the answer: ${runtimeText(JSON.stringify(reply.error)).slice(0, 200)}`)
        })
      },
    },
    // The runtime's display preferences NurelCode reads or sets, and NurelCode's own values kept in the
    // runtime's store (get and set).
    prefs: {
      terminalTitle: () => api.kv.get("terminal_title_enabled", true),
      thinkingHidden: () => api.kv.get(profile.thinking.key, profile.thinking.unset) === profile.thinking.hidden,
      // A display preference: neither session records nor model history change.
      hideThinking: () => api.kv.set(profile.thinking.key, profile.thinking.hidden),
      showThinking: () => api.kv.set(profile.thinking.key, profile.thinking.shown),
      get: (key, fallback) => api.kv.get(key, fallback),
      set: (key, value) => api.kv.set(key, value),
      // Whether the session's sidebar is hidden by the stored choice (the user's, or the one this
      // machine saved), not by a panel docked beside the chat: then the chat says how to show it.
      sidebarHidden: () => api.kv.get(profile.sidebar.key, profile.sidebar.auto) === profile.sidebar.hidden && api.kv.get(LOOK_MARKERS.sidebar, false) !== true,
      // While a panel docks beside the chat, the session's sidebar (which a wide terminal shows)
      // steps aside so the chat keeps its width, and comes back once the panel leaves. Only the
      // automatic choice changes: a sidebar the user showed or hid stays as they left it. The
      // runtime saves the choice, so the step aside is marked beside it (LOOK_MARKERS): a UI that
      // ended with a panel docked (killed, its host gone) leaves the mark, and the next UI's first
      // call brings the sidebar back rather than keeping it hidden as if the user had hidden it.
      sidebarAside(aside) {
        const sidebar = profile.sidebar
        const set = api.kv.get(LOOK_MARKERS.sidebar, false) === true
        if (aside && !set && api.kv.get(sidebar.key, sidebar.auto) === sidebar.auto) {
          api.kv.set(LOOK_MARKERS.sidebar, true)
          api.kv.set(sidebar.key, sidebar.hidden)
        }
        if (aside || !set) return
        if (api.kv.get(sidebar.key, sidebar.auto) === sidebar.hidden) api.kv.set(sidebar.key, sidebar.auto)
        api.kv.set(LOOK_MARKERS.sidebar, false)
      },
    },
    // A line for NurelCode's own server plugins, for what the runtime's API cannot do (the Files
    // panel saving on another machine): a message to the hidden session `title`, where a plugin acts
    // on it and refuses it (src/inline-commands-plugin.js). The prompt route answers only after
    // every plugin saw the message (prompt_async would report the refusal as a session error);
    // noReply keeps a server without that plugin from starting a turn, though it stores the line.
    // Resolves { refused } when a plugin took it, { stored } when none did, or { error }.
    async serverRequest(title, text) {
      const send = async (again) => {
        const sessionID = await hiddenSession(title)
        // The prompt route answers before it looks the session up, and the server prints the
        // failure, so a session gone meanwhile (deleted, or a server on a new data folder) is
        // found out first and found or created again, once.
        if ((await api.client.session.get({ sessionID })).response?.status === 404 && again) {
          hidden.delete(title)
          return send(false)
        }
        const reply = await api.client.session.prompt({ sessionID, noReply: true, parts: [{ type: "text", text }] })
        if (reply.error) return { error: reply.error }
        return reply.data?.info ? { stored: true } : { refused: true }
      }
      return send(true).catch((error) => ({ error }))
    },
    lifecycle,
  }
}

// A selection is copied, without also activating what was released over. The
// deferred action preserves the runtime's dialog and focus update order.
export function clickHandler(renderer, action) {
  return (event) => {
    if (renderer?.getSelection?.()?.getSelectedText?.()) return
    renderer?.clearSelection?.()
    event?.stopPropagation?.()
    setTimeout(action, 0)
  }
}

// C23 exercises the production hidden-request path, its two incoming event kinds
// and actual SDK histories. It owns no key listeners and never prompts the main.
export function createUIChannelProbe(api, rt, record, options) {
  const state = { closed: false, controller: undefined, waiting: undefined, stops: [] }
  const write = (entry) => record({ nonce: options.channel, pid: process.pid, ...entry })
  const dispose = () => {
    if (state.closed) return
    state.closed = true
    state.controller?.abort(new Error("Channel UI probe disposed"))
    for (const stop of state.stops) stop()
    write({ type: "channel-ui-disposed" })
  }
  return {
    dispose,
    async run() {
      const controller = new AbortController()
      state.controller = controller
      const timer = setTimeout(() => controller.abort(new Error("Channel UI probe timed out")), options.timeoutMs ?? 10000)
      const signal = AbortSignal.any([controller.signal, ...rt.lifecycle.signal ? [rt.lifecycle.signal] : []])
      const ended = Promise.withResolvers()
      const abort = () => ended.reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      const call = (operation) => Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }), ended.promise])
      const route = () => ({ name: api.route.current.name, sessionID: api.route.current.params?.sessionID ?? null })
      try {
        if (state.closed || signal.aborted) throw signal.reason ?? new Error("Channel UI probe is closed")
        state.stops.push(api.event.on(EVENT_TYPES.command, (event) => {
          if (!state.waiting || event.properties?.command !== EXPECTATIONS.channel.command + state.waiting.challenge) return
          write({ type: "channel-ui-command", challenge: state.waiting.challenge })
          state.waiting.command = true
          if (state.waiting.toast) state.waiting.received.resolve()
        }))
        state.stops.push(api.event.on(EXPECTATIONS.channel.toastType, (event) => {
          if (!state.waiting || event.properties?.title !== EXPECTATIONS.channel.toast || event.properties?.message !== state.waiting.challenge) return
          write({ type: "channel-ui-toast", challenge: state.waiting.challenge })
          state.waiting.toast = true
          if (state.waiting.command) state.waiting.received.resolve()
        }))
        await write({ type: "channel-ui-ready", main: options.session })
        const beforeRoute = route()
        const before = await call(() => api.client.session.messages({ sessionID: options.session }))
        if (before?.error || !Array.isArray(before?.data) || !before.data.length || before.data.some((message) => message.info?.sessionID !== options.session))
          throw new Error("Channel UI probe could not bind its main history")
        const history = structuredClone(before.data)
        for (let round = 1; round <= EXPECTATIONS.channel.rounds; round++) {
          const challenge = `${options.channel}:${round}`
          state.waiting = { challenge, command: false, toast: false, received: Promise.withResolvers() }
          await write({ type: "channel-ui-send", challenge })
          const title = `${EXPECTATIONS.channel.title} ${options.channel}`
          const reply = await call(() => rt.serverRequest(title, EXPECTATIONS.channel.request + challenge))
          // A refused hook can return an opaque SDK error on 1.19. Delivery and
          // empty hidden history below prove refusal; an error alone does not.
          if (reply?.stored || reply?.refused !== true && !reply?.error) throw new Error("Channel hidden request was not refused before storage")
          await call(() => state.waiting.received.promise)
          const listed = await call(() => api.client.session.list({ search: title }))
          const hidden = listed?.data?.filter((session) => session.title === title && session.parentID === HIDDEN_PARENT && session.directory === options.directory)
          if (listed?.error || hidden?.length !== 1 || !hidden[0].id || hidden[0].id === options.session) throw new Error("Channel UI probe lost its hidden session")
          const [messages, after] = await call(() => Promise.all([api.client.session.messages({ sessionID: hidden[0].id }), api.client.session.messages({ sessionID: options.session })]))
          if (messages?.error || !Array.isArray(messages?.data) || messages.data.length || after?.error || !isDeepStrictEqual(after?.data, history)
            || !isDeepStrictEqual(route(), beforeRoute)) throw new Error("Channel request changed hidden history, main history or the visible route")
          await write({ type: "channel-ui-result", challenge, sessionID: hidden[0].id, refused: true, transport: reply.error ? "error" : "empty", hiddenMessages: 0, mainUnchanged: true, routeUnchanged: true })
          state.waiting = undefined
        }
        // Keep a short probe toast from covering the next terminal screenshot.
        await call(() => new Promise((resolve) => setTimeout(resolve, EXPECTATIONS.channel.duration + 50)))
      } catch (error) {
        await write({ type: "channel-ui-error", detail: error?.message ?? String(error) })
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
        dispose()
      }
    },
  }
}

// A keymap runtime keeps no keybinds for a plugin, and its tui.json refuses ids it does not know: the
// keys are the defaults with the plugin's overrides, which commandLayer binds, printed as the runtime
// prints its own keys (the leader as the user set it). "none" leaves a command without a key.
function keymapKeys(api, defaults, overrides) {
  const own = (id) => typeof overrides?.[id] === "string" && overrides[id].trim() ? overrides[id].trim() : undefined
  const all = Object.fromEntries(Object.entries(defaults).map(([id, key]) => [id, own(id) ?? key]))
  const get = (id) => all[id] === "none" ? undefined : all[id] ?? id
  // A key the user set is theirs alone.
  const every = (id) => !get(id) ? [] : own(id) ? [get(id)] : ctrlLeader(get(id))
  return { get, every, print: (id) => get(id) ? api.keys.formatSequence(api.keymap.parseKeySequence(get(id))) : "" }
}

function commandMatcher(api, keys) {
  return sequenceMatcher(keys.filter((key) => key !== "none").map((key) => api.keymap.parseKeySequence(key).map((part) => api.keymap.createKeyMatcher(api.keys.formatSequence([part])))))
}

// One keymap layer holds NurelCode's palette commands (with their slash names) and their keys. It is
// registered directly, not through api.command (a deprecated shim over the same call that drops a
// layer it cannot register without a word), so a refusal is told. A replacement keeps the runtime
// command's own palette entry and slash name, and the runtime's key for it, which names the command,
// runs the replacement: this layer ranks above the runtime's, as does a command of NurelCode's own
// under a runtime command's name (TUI_COMMANDS.update).
function commandLayer(api, items) {
  const native = (name) => api.keymap.getCommands({ visibility: "registered", filter: (command) => command.name === name })[0] ?? { namespace: "palette", hidden: true }
  // A replacement with its own description does something else now (/agents opens the agent manager),
  // so its palette entry takes NurelCode's title and description; one without keeps the runtime's.
  const commands = items.map((item) => item.replaces ? { ...native(item.replaces), ...item.description ? { title: item.title, desc: item.description } : {}, name: item.replaces, run: () => item.run() } : defined({
    namespace: "palette", name: item.id, title: item.title, desc: item.description, category: item.category, hidden: item.hidden, enabled: item.enabled,
    slashName: item.slash, slashAliases: item.aliases, run: () => item.run(),
  }))
  // An item's key is one key or several (rt.keys every).
  const bindings = items.flatMap((item) => [item.key ?? []].flat().filter(Boolean).map((key) => ({ key, cmd: item.replaces ?? item.id, desc: item.title })))
  const refused = []
  const stop = api.keymap.on("error", (error) => refused.push(error.message))
  const dispose = api.keymap.registerLayer({ priority: COMMAND_PRIORITY, commands, bindings })
  stop()
  if (refused.length) api.ui.toast({ variant: "error", title: "NurelCode", message: `The runtime refused NurelCode's commands: ${refused.join("; ")}`, duration: 15000 })
  return dispose
}

// The leader the user set (tuiConfig.keybinds "leader", Ctrl+X by default); none matches nothing.
function leaderMatcher(api) {
  const key = api.tuiConfig.keybinds.get("leader")?.[0]?.key
  return key ? api.keymap.createKeyMatcher(key) : () => false
}

function leaderBinding(api) {
  const key = api.tuiConfig.keybinds.get("leader")?.[0]?.key
  if (!key || key === "none") return undefined
  const sequence = api.keymap.parseKeySequence(key)
  if (sequence.length !== 1 || !sequence[0].stroke) return undefined
  const event = sequence[0].stroke
  return { label: api.keys.formatSequence(sequence).replace(/^ctrl\+([a-z])$/i, "^$1"),
    event: { ...event, sequence: event.name?.length === 1 ? event.name : undefined } }
}

// Nothing may run in a hidden session: no turn starts there, and if one did it could use no tool.
async function findHidden(api, title) {
  const listed = await api.client.session.list({ search: title })
  const found = listed.data?.find((session) => session.title === title && session.parentID === HIDDEN_PARENT)
  if (found) return found.id
  const created = await api.client.session.create({ title, parentID: HIDDEN_PARENT, permission: [{ permission: "*", pattern: "*", action: "deny" }] })
  if (!created.data?.id) throw new Error(`The runtime did not create the session ${title}: ${JSON.stringify(created.error ?? "no answer").slice(0, 200)}`)
  return created.data.id
}

// The runtime's routes' box: of the overlays' parent's children laid out in its column (Yoga
// numbers an absolute position 2), the one that takes most of the screen's height.
const POSITION_ABSOLUTE = 2
function routesBox(element, reserved) {
  const parent = element?.parent
  // Measured with the room it gives a docked panel added back: a bottom dock over half the screen
  // leaves it shorter than half, and it must still be found to shrink or close the dock.
  const full = (child) => child.height + (reserved.get(child)?.marginBottom ?? 0)
  const inFlow = (parent?.getChildren?.() ?? []).filter((child) => child !== element && child.yogaNode?.getPositionType?.() !== POSITION_ABSOLUTE && typeof child.height === "number")
  const tallest = inFlow.sort((a, b) => full(b) - full(a))[0]
  return tallest && full(tallest) >= parent.height / 2 ? tallest : undefined
}

// Shells for the docked terminal, on the machine that runs the session's server. A TUI attached
// over HTTP opens them there through the server's terminal routes: they outlive the TUI and
// replay their output when it comes back. A TUI that runs its server in-process has no socket to
// stream them through, and opens them itself with the runtime's Bun terminal; they end with it.
// open() takes data(text) and exit(code) handlers and gives write, resize and close. With a
// `command` the shell runs that and exits with it (interactive, so the user's aliases and PATH
// apply).
function terminalTransport(api) {
  const config = api.client?.client?.getConfig?.() ?? {}
  const base = typeof config.baseUrl === "string" && /^https?:\/\//.test(config.baseUrl) && !config.baseUrl.includes("opencode.internal") ? config.baseUrl.replace(/\/+$/, "") : undefined
  const local = typeof Bun !== "undefined" && typeof Bun.Terminal === "function"
  if (base) return serverTerminals(api, base, config)
  if (!local) return undefined
  return {
    remote: false, where: "this machine",
    list: async () => [],
    async open(options, handlers) {
      const decoder = new TextDecoder()
      const shell = process.env.SHELL || "/bin/sh"
      const child = Bun.spawn([shell, "-l", ...options.command ? ["-i", "-c", options.command] : []], { cwd: options.cwd, env: { ...shellEnvironment(process.env), ...options.env },
        terminal: { cols: options.cols, rows: options.rows, data: (_, bytes) => handlers.data(decoder.decode(bytes, { stream: true })) } })
      void child.exited.then((code) => handlers.exit(code))
      return { id: `local-${child.pid}`, pid: child.pid, write: (text) => child.terminal.write(text), resize: (cols, rows) => child.terminal.resize(cols, rows), close: () => { if (child.exitCode === null) child.kill("SIGHUP") } }
    },
  }
}

// The server's terminal routes: create, resize and remove through the runtime's client, the output
// over a WebSocket that replays it from the start (the screen is drawn again from the server's
// buffer each time it connects again), then streams it. A dropped socket reconnects while the
// shell runs.
function serverTerminals(api, base, config) {
  const directory = config.directory ?? api.state?.path?.directory ?? ""
  const headers = Object.fromEntries(config.headers instanceof Headers ? config.headers.entries() : Object.entries(config.headers ?? {}).filter((entry) => typeof entry[1] === "string"))
  const exits = new Map()
  const lifetime = { disposed: false }
  const stop = api.event.on("pty.exited", (event) => exits.get((event.properties ?? event).id)?.exit((event.properties ?? event).exitCode))
  api.lifecycle.onDispose(() => {
    lifetime.disposed = true
    stop?.()
    for (const entry of exits.values()) entry.detach()
  })
  const data = (reply, what) => {
    if (reply.error || reply.data === undefined) throw new Error(`The server could not ${what}: ${runtimeText(JSON.stringify(reply.error ?? "no answer")).slice(0, 200)}`)
    return reply.data
  }
  return {
    remote: true, where: new URL(base).host,
    list: async () => data(await api.client.pty.list(), "list its terminals").filter((item) => item.status === "running"),
    async open(options, handlers) {
      if (lifetime.disposed) throw new Error("The terminal view has closed")
      const pty = options.id ? { id: options.id, pid: options.pid } : data(await api.client.pty.create({ title: options.title, cwd: options.cwd, ...options.env ? { env: options.env } : {} }), "open a terminal")
      if (lifetime.disposed) throw new Error("The terminal view has closed")
      // Input waits in queue while the socket connects or reconnects.
      const state = { closed: false, socket: undefined, retry: undefined, drain: undefined, ended: undefined, tries: 0, queue: [], connected: false }
      const write = (text) => {
        if (state.closed) return
        return state.socket?.readyState === 1 ? state.socket.send(text) : state.queue.push(text)
      }
      const detach = () => {
        if (state.closed) return
        state.closed = true
        // The socket may already be closed while its delayed reconnect is still queued.
        clearTimeout(state.retry)
        clearTimeout(state.drain)
        state.queue.length = 0
        state.socket?.close()
        if (exits.get(pty.id)?.detach === detach) exits.delete(pty.id)
      }
      const finish = () => {
        if (state.closed) return
        detach()
        handlers.exit(state.ended.code)
      }
      // The exit event and the shell's last output arrive on separate connections, in either order.
      // The server closes the socket after the last output, so an exit that comes first waits for
      // that close (2 s at most) instead of dropping what a quick command printed. Only an open
      // socket has output to wait for: one still connecting would replay over the screen.
      const exit = (code) => {
        if (state.closed || state.ended) return
        state.ended = { code }
        if (state.socket?.readyState !== 1) return finish()
        state.drain = setTimeout(finish, 2000)
      }
      // A command is typed into the new shell, which exits with it, once the socket is open: run as
      // the shell's own program, a quick one would end before the socket connects, and a server
      // shows nothing of a shell that ended (1.4.3 removes it, 1.19.3 refuses to attach).
      if (options.command && !options.id) write(`${options.command}; exit\r`)
      exits.get(pty.id)?.detach()
      exits.set(pty.id, { exit, detach })
      const connect = () => {
        if (state.closed) return
        state.retry = undefined
        const socket = new WebSocket(`${base.replace(/^http/, "ws")}/pty/${encodeURIComponent(pty.id)}/connect?directory=${encodeURIComponent(directory)}&cursor=0`, { headers })
        socket.binaryType = "arraybuffer"
        state.socket = socket
        socket.onopen = () => {
          if (state.closed || state.socket !== socket) return socket.close()
          state.tries = 0
          // The first replay lands on the screen as it is (a tab opened again keeps what it showed).
          if (state.connected) handlers.reset?.()
          state.connected = true
          if (state.queue.length) socket.send(state.queue.splice(0).join(""))
        }
        socket.onmessage = (message) => {
          if (state.closed || state.socket !== socket) return
          if (typeof message.data === "string") return handlers.data(message.data)
          const bytes = new Uint8Array(message.data)
          // A frame starting with a zero byte is the server's own (the replay's cursor), not output.
          if (bytes[0] !== 0) handlers.data((socket.decoder ??= new TextDecoder()).decode(bytes, { stream: true }))
        }
        socket.onclose = () => {
          if (state.closed || state.socket !== socket) return
          if (state.ended) return finish()
          if (state.tries >= 5) return exit(undefined)
          state.tries++
          state.retry = setTimeout(connect, 1000 * state.tries)
        }
      }
      connect()
      void api.client.pty.update({ ptyID: pty.id, size: { cols: options.cols, rows: options.rows } })
      return {
        id: pty.id,
        pid: pty.pid,
        write,
        resize: (cols, rows) => { if (!state.closed) void api.client.pty.update({ ptyID: pty.id, size: { cols, rows } }) },
        close: () => { detach(); void api.client.pty.remove({ ptyID: pty.id }) },
        // Leaves the shell running on the server for the next TUI.
        detach,
      }
    },
  }
}

// The runtime copies a mouse selection when the button comes up, in its screen's root box (the
// parent of the routes' box and of NurelCode's overlays), with its clipboard tool (pbcopy, xclip:
// the clipboard of the machine it runs on) and an OSC 52 sequence of its own (inside tmux only in
// tmux's passthrough wrapper, which tmux drops unless allow-passthrough is on); it clears the
// selection and says "Copied" whether or not the text reached the user, though Terminal.app
// ignores OSC 52. Over SSH or inside tmux NurelCode copies it instead: the release rises through
// the view's box (watch) or the routes' box (watchScreen) before it reaches that root box, and the
// selection is copied there with copyText (to the Mac through its companion first) and cleared, so
// the runtime finds nothing left to copy or claim, and a second listener on the way up finds
// nothing either: each selection is copied once. The event itself goes on rising untouched.
// onSelection's fn hears where it went. env is the process environment's shape (process.env).
// NurelCode changes no setting of the terminal's or tmux's.
function selectionClipboard(api, hearScreen, env) {
  const write = (sequence) => typeof api.renderer.writeOut === "function" ? api.renderer.writeOut(sequence) : process.stdout.write(sequence)
  const holder = { mac: undefined, told: undefined }
  const copy = (event) => {
    if (event.type !== "up") return
    const renderer = api.renderer
    const selection = renderer.getSelection?.()
    const selected = selection?.getSelectedText?.()
    if (!selected) return
    // As the runtime's copy: a focused prompt inside the selection gives what its pastes stand for.
    const focused = renderer.currentFocusedRenderable
    const text = typeof focused?.getClipboardText === "function" && selection.selectedRenderables?.includes(focused) ? focused.getClipboardText(selected) : selected
    renderer.clearSelection()
    // A copy that fails (a terminal gone mid-write, no process to start) is told too, not lost.
    void copyText(text, { env, write, mac: holder.mac }).then((result) => holder.told?.(result), (error) => holder.told?.({ via: "none", confirmed: false, error: error.message }))
  }
  return {
    watch: (element) => { if (element && throughTerminal(env)) element.onMouse = copy },
    watchScreen: (element) => throughTerminal(env) ? hearScreen(element, copy) : () => {},
    onSelection: (fn) => { holder.told = fn },
    copy: (text) => copyText(text, { env, write, mac: holder.mac }),
    useMac: (link) => { holder.mac = link },
  }
}

/**
 * Puts `text` on a clipboard the user can reach. With a Mac companion (options.mac, src/companion.js
 * companionLink) that takes it: the Mac's own clipboard, a confirmed copy ({ via: "mac" }), and
 * nothing else is written; a companion that is missing or fails within 2 s leaves the rest to run.
 * Inside tmux: tmux's paste buffer (load-buffer -w,
 * which also hands it to the outer terminal where tmux's set-clipboard lets it), and where tmux's
 * allow-passthrough is on, an OSC 52 in tmux's passthrough wrapper too: tmux ignores a plain one an
 * application writes unless set-clipboard is on. Over SSH without tmux: an OSC 52 to the terminal.
 * On this machine, and in a tmux here: its clipboard tool (pbcopy, wl-copy, xclip, xsel), else an
 * OSC 52. Resolves { via, confirmed, tmux, passthrough }: via is the tool, "tmux" or "terminal";
 * confirmed only for a tool, which surely put it on a system clipboard, never for tmux's buffer or
 * a sequence the terminal may ignore; tmux says whether tmux's buffer holds it ("failed" when tmux
 * refused it). options: env (process.env), write (the sequence writer, stdout) and platform
 * (process.platform).
 */
export async function copyText(text, options) {
  const mac = options?.mac && await options.mac.request("clipboard.write", { text }, { timeout: 2000 }).then(() => true, () => false)
  if (mac) return { via: "mac", confirmed: true, tmux: false, passthrough: false }
  const { spawn } = await import("node:child_process")
  const env = options?.env ?? process.env
  const write = options?.write ?? ((sequence) => process.stdout.write(sequence))
  // Resolves whether the command took the text on stdin and exited 0 within 3 s (a tmux server that
  // never answers is given up). xclip stays behind to serve the selection: its exit is enough.
  const run = (command, args) => new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "ignore", "ignore"] })
    // TERM can be ignored: the deadline is final failure, and only this owned helper is stopped.
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(false) }, 3000)
    const done = (ok) => { clearTimeout(timer); resolve(ok) }
    child.once("error", () => done(false))
    child.once("exit", (code) => done(code === 0))
    child.stdin.on("error", () => {})
    child.stdin.end(text)
  })
  const buffered = Boolean(env.TMUX) && await run("tmux", ["load-buffer", "-w", "-"])
  const passthrough = buffered && await tmuxPassthrough(env)
  // Inside the wrapper each escape character is doubled, so the inner sequence ends with BEL.
  if (passthrough) write(`\x1bPtmux;\x1b\x1b]52;c;${Buffer.from(text).toString("base64")}\x07\x1b\\`)
  const platform = options?.platform ?? process.platform
  if (platform === "linux" && env.NURELCODE_DESKTOP !== "linux") {
    const { localWSL, windowsAction } = await import("../../wsl-desktop.js")
    if (localWSL(env, platform) && await windowsAction("copy", text, env).then(() => true, () => false))
      return { via: "Windows", confirmed: true, tmux: buffered, passthrough }
  }
  const tools = env.SSH_CONNECTION ? [] : platform === "darwin" ? [["pbcopy", []]]
    : [...env.WAYLAND_DISPLAY ? [["wl-copy", []]] : [], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]]
  for (const tool of tools) if (await run(tool[0], tool[1])) return { via: tool[0], confirmed: true, tmux: buffered, passthrough }
  if (buffered) return { via: "tmux", confirmed: false, tmux: true, passthrough }
  write(osc52(text))
  return { via: "terminal", confirmed: false, tmux: env.TMUX ? "failed" : false, passthrough: false }
}

// Whether tmux lets an application's passthrough wrapper through to the terminal in this pane
// (allow-passthrough on, or all), as the pane inherits it.
async function tmuxPassthrough(env) {
  const { execFile } = await import("node:child_process")
  return new Promise((resolve) => execFile("tmux", ["show-options", "-Apv", ...env.TMUX_PANE ? ["-t", env.TMUX_PANE] : [], "allow-passthrough"], { env, timeout: 3000, killSignal: "SIGKILL" },
    (error, stdout) => resolve(!error && ["on", "all"].includes(String(stdout).trim()))).stdin?.end())
}

/**
 * The OSC 52 sequence that puts `text` on the clipboard of the terminal NurelCode is shown in,
 * where the terminal accepts it; "" for no text. It ends with ST, which tmux and terminals accept
 * as they do BEL.
 */
export function osc52(text) {
  if (!text) return ""
  return `\x1b]52;c;${Buffer.from(text).toString("base64")}\x1b\\`
}

const throughTerminal = (env) => Boolean(env.SSH_CONNECTION || env.TMUX)

/**
 * The sequences that turn the terminal's mouse reporting off, and on again as the runtime turns it
 * on at start: clicks, drags, all motion, SGR coordinates.
 */
export const MOUSE_SEQUENCES = { release: "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l", restore: "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h" }

// Both runtime generations' renderer turns its mouse off and on through useMouse, writing these
// sequences itself and keeping its own state in step; a renderer without it gets them written.
// Releases overlap (a Copy panel replacing another): the mouse comes back when the last one ends,
// never where the runtime had it off already, and never to a renderer already torn down (the
// runtime's exit turned the terminal's mouse off for good). Frames drawn while it was off left the
// renderer's map of what each cell's click reaches empty, and 1.4.3 draws no frame of its own when
// it comes back: one is asked for, so the next click lands.
function releaseMouse(api, holds) {
  const renderer = api.renderer
  const write = (sequence) => typeof renderer.writeOut === "function" ? renderer.writeOut(sequence) : process.stdout.write(sequence)
  const owned = typeof renderer.useMouse === "boolean"
  if (!holds.count && owned && !renderer.useMouse) return () => {}
  holds.count++
  if (holds.count === 1 && owned) renderer.useMouse = false
  if (holds.count === 1 && !owned) write(MOUSE_SEQUENCES.release)
  const state = { released: true }
  return () => {
    if (!state.released) return
    state.released = false
    holds.count--
    if (holds.count || renderer.isDestroyed) return
    if (owned) renderer.useMouse = true
    if (!owned) write(MOUSE_SEQUENCES.restore)
    renderer.requestRender?.()
  }
}

// Only the fields a command sets reach the runtime, as in a command list written for it directly.
function defined(fields) {
  return Object.fromEntries(Object.entries(fields).filter((entry) => entry[1] !== undefined))
}
