/** @jsxImportSource @opentui/solid */
import { appendFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { TUI_EXPECTATIONS, createUIChannelProbe, tuiRuntime } from "../engine/ui.js"
import { UPDATE_COMMAND } from "../ui/update-model.js"

// The TUI plugin `nurelcode runtime verify` runs in a candidate runtime (checks C14-C18 and C20),
// driven in a terminal by tui-terminal.py. A plugin module: it exports only its plugin. It does
// everything through the TUI adapter (src/engine/ui.js), so what works is the adapter's
// contract, and it appends what it saw to the JSONL file options.trace. options.session is the
// probe run's session, which /probe-session opens.
export default {
  id: "nurel-runtime-probe",
  async tui(api, options) {
    const record = (entry) => appendFileSync(options.trace, `${JSON.stringify({ ...entry, at: Date.now() })}\n`)
    const rt = tuiRuntime(api, options)
    record({ type: "api", profile: rt.profile.name, version: rt.profile.version, missing: TUI_EXPECTATIONS.missing(api, rt.profile) })
    // C20: a stored value read back, a theme installed and chosen, the route of the session on screen.
    rt.prefs.set("nurel.probe", { stored: "back" })
    const theme = await rt.themes.install(fileURLToPath(new URL("../../themes/nurelcode.json", import.meta.url))).then(() => ({ set: rt.themes.select("nurelcode") }), (error) => ({ error: error.message }))
    record({ type: "state", kv: rt.prefs.get("nurel.probe")?.stored, theme: { ...theme, has: rt.themes.has("nurelcode"), selected: rt.themes.selected } })
    createEffect(() => {
      const route = rt.route.current()
      record({ type: "route", name: route.view, sessionID: route.sessionID })
    })
    // The chat prompt, noted as each key arrives (a leader key may blur it before its command runs).
    const chat = { editor: undefined }
    rt.lifecycle.onDispose(rt.input.prepend({ key: () => { if (rt.input.isEditor(rt.input.focused())) chat.editor = rt.input.focused() } }))
    const messages = () => api.state.session.messages(options.session).length
    const [overlay, setOverlay] = createSignal(false)
    const [channelDone, setChannelDone] = createSignal(!options.channel)
    // C18: a view drawn over the chat holding the keys, as Mission control does.
    function Overlay() {
      record({ type: "overlay", phase: "open", messages: messages(), draft: chat.editor?.plainText })
      onCleanup(rt.input.overlay((event) => {
        if (rt.dialog.depth() > 0) return
        record({ type: "overlay-key", name: event.name })
        event.preventDefault()
        event.stopPropagation()
        if (event.name === "escape") setTimeout(() => setOverlay(false), 0)
      }, () => rt.dialog.depth() === 0))
      onCleanup(() => {
        chat.editor?.focus()
        setTimeout(() => record({ type: "overlay", phase: "closed", messages: messages(), draft: chat.editor?.plainText }), 300)
      })
      return <box ref={(element) => queueMicrotask(() => element.focus())} focusable position="absolute" left={0} top={0} width="100%" height="100%" zIndex={100}
        backgroundColor={rt.colors.background}>
        <text>PROBE-OVERLAY</text>
      </box>
    }
    // C15: a marker in every slot NurelCode draws in; the overlay slot also draws the overlay.
    const marker = (name) => <text>{`PROBE-SLOT-${name}`}</text>
    rt.slots({
      ...Object.fromEntries(Object.keys(TUI_EXPECTATIONS.slots).map((name) => [name, () => marker(name)])),
      homeLogo: () => <box flexDirection="column">{marker("homeLogo")}<Show when={channelDone()}><text>PROBE-CHANNEL-DONE</text></Show></box>,
      overlay: () => <>
        <box position="absolute" right={1} top={0} zIndex={50}>{marker("overlay")}</box>
        <Show when={overlay()}><Overlay /></Show>
      </>,
    }, { order: 200 })
    // C16 and C17: a slash command, a hidden command run by its key, NurelCode's /update in the place of
    // the runtime's own, and a dialog of each size whose ruler fills the dialog's width.
    const keys = rt.keys({ "probe.key": "<leader>j", "probe.overlay": "<leader>i" })
    rt.commands([
      { id: "nurel.probe.session", title: "NurelCode probe", category: "Probe", slash: "probe-session", description: "Open the probe run's session",
        run() { record({ type: "slash" }); rt.route.openSession(options.session) } },
      { id: "nurel.probe.key", title: "Hidden probe key", hidden: true, key: keys.get("probe.key"), run: () => record({ type: "key", printed: keys.print("probe.key") }) },
      { id: "nurel.probe.overlay", title: "Hidden probe overlay", hidden: true, key: keys.get("probe.overlay"), run: () => setOverlay(true) },
      { ...UPDATE_COMMAND, run: () => record({ type: "update" }) },
      ...Object.entries({ medium: "probe-medium", large: "probe-large", xlarge: "probe-huge" }).map(([size, slash]) => ({
        id: `nurel.probe.${size}`, title: `Probe ${size} dialog`, category: "Probe", slash,
        run: () => rt.dialog.open(() => <box flexDirection="column">
          <text wrapMode="none">{`PROBE-DIALOG-${size}`}</text>
          <text wrapMode="none">{"=".repeat(400)}</text>
        </box>, { size }),
      })),
    ])
    if (options.channel) {
      const channel = createUIChannelProbe(api, rt, record, options)
      rt.lifecycle.onDispose(channel.dispose)
      void channel.run().then(() => setChannelDone(true))
    }
  },
}
