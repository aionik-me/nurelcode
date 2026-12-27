/** @jsxImportSource @opentui/solid */
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { writeFile } from "node:fs/promises"
import { chosenFor, loadRegistry } from "../registry.js"
import { needsMain } from "../endpoint-setup.js"
import { gatewayRoot } from "../nurel-connect.js"
import { TUI_COMMANDS } from "../engine/ui.js"
import { askChoice, pastedSecret, secretMask, typedSecret } from "./connect-model.js"

// Nurel Connect from the UI (/connect, and /endpoint for a URL that answers as a gateway): the
// gateway's URL, then the steps nurelcode connect URL takes (src/connect-command.js setUpGateway),
// each question asked in a dialog: the key in one that shows only dots, @main, how many coders and
// code reviewers, the council. Esc on any of them ends it with the registry unchanged; a failure
// opens the URL again with what went wrong. Saved, a launch without a main model restarts on it
// when it can (ui.relaunch), as /endpoint's does; otherwise the running NurelCode takes it up once
// nothing runs.
// ui: { rt, open (opens a dialog), filename, workspace, relaunch }; url: one /endpoint found to be a gateway.
export async function openConnect(ui, url) {
  const current = await loadRegistry(ui.filename, ui.workspace)
  const state = { onboarding: needsMain(current) }
  if (url) return connect(ui, state, url, dialogFlow(ui))
  const main = current.main && current.providers[current.main.split("/")[0]]
  const known = main?.kind === "nurel" ? main : Object.values(current.providers).find((provider) => provider.kind === "nurel")
  askURL(ui, { ...state, value: known ? gatewayRoot(known.baseURL) : "" })
}

const ABOUT = "Your Nurel Connect gateway's address, for example http://HOST:8088.\n"
  + "Your key is asked for next unless it is saved: it shows only as dots and goes to your key store, never the registry.\n"
  + "A gateway on another machine that listens only on its localhost needs an ssh tunnel first (ssh -N -L 8088:127.0.0.1:8088 HOST)."

// state: { onboarding, value (the URL typed), problem (why the last try failed) }.
function askURL(ui, state) {
  const flow = dialogFlow(ui)
  flow.show(() => {
    const [busy, setBusy] = createSignal(false)
    const confirm = (typed) => {
      const url = typed.trim()
      if (busy()) return
      if (!url) return flow.close()
      setBusy(true)
      void connect(ui, state, url, flow).catch((error) => toast(ui, `${error.message}\n/connect tries again.`, "error", 10000))
    }
    // The runtime's prompt takes its description as a function.
    return <ui.rt.dialog.Prompt title={state.onboarding ? "Nurel Connect · the main model" : "Nurel Connect"}
      description={() => <text fg={ui.rt.colors.textMuted} wrapMode="word">
        {state.problem ? <span style={{ fg: ui.rt.colors.error }}>{`${state.problem}\n\n`}</span> : null}{ABOUT}</text>}
      value={state.value} placeholder="http://HOST:8088" busy={busy()} busyText="Asking the gateway…" onConfirm={confirm} />
  })
}

async function connect(ui, state, url, flow) {
  const [{ setUpGateway }, { teamChanges, teamSummary }] = await Promise.all([import("../connect-command.js"), import("../setup-team.js")])
  // What connect says along the way (a key saved, the agents a role has) shows over the next question.
  const notes = []
  const io = {
    retry: true,
    // Esc on the key dialog while the gateway checks the key: its answer is not acted on.
    cancelled: () => flow.cancelled(),
    write: (text) => { notes.push(text) },
    key: (provider, refused) => flow.ask((resolve) => <SecretDialog rt={ui.rt} refused={refused} onSubmit={resolve}
      title={`Your key for ${provider.gateway.name}`}
      note={`Paste your key for ${provider.gateway.name} at ${gatewayRoot(provider.baseURL)}. It shows only as dots and is saved as ${provider.apiKeyEnv} in your key store once the gateway accepts it.`} />),
    ask: (question, choice) => {
      const view = askChoice(question, choice, notes.splice(0).join(""))
      return flow.ask((resolve) => <ui.rt.dialog.Select title={view.title} options={view.options} current={view.current} onSelect={(option) => resolve(option.value)} />)
    },
  }
  return setUpGateway(url, {}, ui.filename, ui.workspace, io).then(async (done) => {
    // Saved after its last dialog was cancelled, it is said so, and nothing restarts.
    const restart = state.onboarding && ui.relaunch && !flow.cancelled()
    flow.close()
    toast(ui, [notes.join("").trim(), done.moved, `${done.provider.gateway.name} is connected as provider ${done.providerID} with ${done.models.length} models. ${done.main ? `Main model: ${done.registry.main}, ${await chosenFor(ui.filename, ui.workspace, "main")}.` : `Main model stays ${done.registry.main}.`}`,
      teamChanges(done.changes), teamSummary(done.registry).trimEnd(),
      restart ? "Restarting NurelCode on it…" : state.onboarding ? "Restart NurelCode to use it." : "NurelCode takes it up once nothing runs.",
      done.backup ? `Backup of the previous registry: ${done.backup}` : ""].filter(Boolean).join("\n"), "success", 20000)
    if (!restart) return
    await writeFile(ui.relaunch, "", { mode: 0o600 })
    setTimeout(() => ui.rt.trigger(TUI_COMMANDS.exit), 1500)
  }, (error) => {
    if (error.cancelled) return toast(ui, "Cancelled; the registry is unchanged. /connect starts Nurel Connect again.", "info", 8000)
    const problem = error.unreachable ?? (error.notGateway ? `${error.root} is not a nurel gateway: GET /nurel/v1/hello did not answer as one. For a model server, use /endpoint.` : error.message)
    // A user who closed the dialog meanwhile is told, not shown it again.
    if (flow.cancelled()) return toast(ui, `${problem}\n/connect tries again.`, "error", 10000)
    askURL(ui, { ...state, value: url, problem })
  })
}

// The dialogs of one connect, one at a time. Each opens after the key press that led to it is handled
// (opened inside it, the same press would reach the new dialog). Esc on the one shown, or a dialog
// not of this connect taking its place, ends the connect: the question waiting, and any asked after
// it, is refused as cancelled, and close() leaves alone the dialog that took its place.
function dialogFlow(ui) {
  const flow = { current: undefined, cancelled: false, reject: undefined }
  const cancelled = () => Object.assign(new Error("Cancelled; the registry is unchanged"), { cancelled: true })
  const show = (render) => setTimeout(() => {
    const entry = {}
    flow.current = entry
    ui.open(render, () => {
      if (flow.current !== entry) return
      flow.cancelled = true
      flow.reject?.(cancelled())
    })
  }, 0)
  return {
    show,
    // render(resolve) is a dialog that resolves the answer; it stays up until the next one replaces it.
    ask: (render) => new Promise((resolve, reject) => {
      if (flow.cancelled) return reject(cancelled())
      flow.reject = reject
      show(() => render(resolve))
    }),
    cancelled: () => flow.cancelled,
    close() {
      flow.current = undefined
      if (!flow.cancelled) ui.rt.dialog.close()
    },
  }
}

// The key, typed or pasted, drawn only as dots and a count: never its characters. Keys and pastes
// are taken only while this dialog is the one shown and its box holds the keys; Enter submits, Esc
// (the runtime's) cancels. Once submitted the key leaves this dialog's state. busyText and hint say
// what Enter does, for a dialog that does more than connect (src/ui/key-dialog.jsx's set key).
export function SecretDialog(props) {
  const rt = props.rt
  const depth = rt.dialog.depth()
  const holder = { box: undefined }
  const [value, setValue] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [hint, setHint] = createSignal("")
  const active = () => rt.dialog.depth() === depth && Boolean(holder.box) && !holder.box.isDestroyed && rt.input.focused() === holder.box
  const submit = () => {
    const key = value().trim()
    if (!key) return setHint("Paste your key first, or press Esc to cancel.")
    setBusy(true)
    setValue("")
    props.onSubmit(key)
  }
  onCleanup(rt.input.overlay((event) => {
    if (event.defaultPrevented || busy() || !active()) return
    if (event.name === "return" && !event.ctrl && !event.meta) {
      event.preventDefault()
      event.stopPropagation()
      return submit()
    }
    const next = typedSecret(value(), event)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    setHint("")
    setValue(next)
  }, active))
  // The box takes the keys once the runtime's dialog has it on screen, and again on a click.
  const focus = () => { if (holder.box && !holder.box.isDestroyed) holder.box.focus() }
  onMount(() => queueMicrotask(focus))
  const take = (element) => {
    holder.box = element
    element.onPaste = (event) => {
      if (busy() || !active()) return
      event.preventDefault()
      setHint("")
      setValue(pastedSecret(value(), event.bytes))
    }
  }
  return <box ref={take} focusable paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1} onMouseUp={focus}>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={rt.colors.text}><b>{props.title}</b></text>
      <text fg={rt.colors.textMuted} onMouseUp={() => rt.dialog.close()}>esc</text>
    </box>
    <text fg={rt.colors.textMuted} wrapMode="word">{props.note}</text>
    <Show when={props.refused}><text fg={rt.colors.error} wrapMode="word">{props.refused}</text></Show>
    <box backgroundColor={rt.colors.backgroundElement} paddingLeft={1} paddingRight={1}>
      <text fg={value() ? rt.colors.text : rt.colors.textMuted} wrapMode="none">{busy() ? props.busyText ?? "Checking your key with the gateway…" : value() ? secretMask(value()) : "Paste your key here"}</text>
    </box>
    <text fg={hint() ? rt.colors.warning : rt.colors.textMuted} wrapMode="word">{hint() || (props.hint ?? "Enter connects · Ctrl+U clears · Esc cancels")}</text>
  </box>
}

function toast(ui, message, variant, duration) {
  ui.rt.dialog.toast({ title: "Nurel Connect", message, variant, duration })
}
