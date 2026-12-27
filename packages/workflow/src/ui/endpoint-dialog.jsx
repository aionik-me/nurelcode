/** @jsxImportSource @opentui/solid */
import { createSignal, onMount } from "solid-js"
import { writeFile } from "node:fs/promises"
import { chosenFor, loadRegistry, updateRegistry, backupRegistry, resolveModel } from "../registry.js"
import { needsMain, unnamedMain, readEndpoint, addEndpoint } from "../endpoint-setup.js"
import { currentKey, loadKeys, KEY_NAME } from "../keys.js"
import { TUI_COMMANDS } from "../engine/ui.js"
import { openConnect } from "./connect-dialog.jsx"
import { BROWSE, catalogRows, toggled } from "./catalog-model.js"

// Adding a model server from the UI (/endpoint, and at once on a launch without a main model): its
// URL, then the model to use from what it serves. The registry is backed up and saved under its
// lock. Without a main model the chosen one becomes main and, when the launch can start again
// (ui.relaunch: the file it checks once the runtime exits), NurelCode restarts on it (a launch
// without a model has no runtime configuration to reload). Otherwise the running NurelCode takes
// the change up once nothing runs (src/live-config-plugin.js), as it does any saved change. A URL
// that answers as a nurel gateway goes on as /connect sets one up (src/ui/connect-dialog.jsx).
// The server is every project's; a main model chosen here is the project's at ui.workspace.
// ui: { api, rt, open (opens a dialog), filename, workspace, relaunch }.
export async function addServer(ui) {
  const current = await loadRegistry(ui.filename, ui.workspace)
  const onboarding = needsMain(current)
  // A main model whose server the user named but whose model was never discovered: that server, again.
  askURL(ui, { onboarding, value: onboarding && !unnamedMain(current) ? resolveModel(current, current.main, false).provider.baseURL : "",
    main: onboarding ? undefined : current.main })
}

const EXAMPLES = [
  "llama.cpp, SGLang, vLLM   http://HOST:PORT/v1",
  "Ollama on this machine    http://127.0.0.1:11434/v1",
  "OpenRouter                https://openrouter.ai/api/v1",
  "nurel gateway             http://HOST:8088",
].join("\n")

// state: { onboarding, value (the URL typed so far), main (the current main model), keyEnv, auto
// (ask the server at once, as after naming its key) }.
function askURL(ui, state) {
  ui.open(() => {
    const [busy, setBusy] = createSignal(false)
    const confirm = (typed) => {
      const url = typed.trim()
      if (busy()) return
      if (!url) return ui.rt.dialog.close()
      setBusy(true)
      const gateway = () => openConnect(ui, url).catch((error) => toast(ui, error.message, "error"))
      void loadKeys(state.keyEnv ? [state.keyEnv] : []).then(() => readEndpoint({ url, keyEnv: state.keyEnv }))
        .then((read) => read.provider.kind === "nurel" ? gateway() : chooseModel(ui, { ...state, value: url, read }), (error) => {
          // A nurel gateway says what it is before it wants a key (error.gateway).
          if (error.gateway) return gateway()
          setBusy(false)
          // A server that wants a key says so; the variable holding it is asked for, never the key.
          if (/HTTP 40[13]$/.test(error.message) && !state.keyEnv) return askKey(ui, { ...state, value: url })
          toast(ui, error.message, "error")
        })
    }
    onMount(() => { if (state.auto) setTimeout(() => confirm(state.value), 0) })
    return <ui.rt.dialog.Prompt title={state.onboarding ? "Add a model server for the main model" : "Add a model server"}
      // The runtime's prompt calls its description: a function, not what it draws.
      description={() => <text fg={ui.rt.colors.textMuted}>{EXAMPLES}</text>}
      value={state.value} placeholder="http://HOST:PORT/v1" busy={busy()} busyText="Asking the server for its models…" onConfirm={confirm} />
  })
}

function askKey(ui, state) {
  // Opened after this Enter is handled; replacing the dialog inside it lets the same key press
  // submit the new prompt (seen in the 1.4.3 terminal UI).
  setTimeout(() => ui.open(() => <ui.rt.dialog.Prompt title="This server wants an API key"
    description={() => <text fg={ui.rt.colors.textMuted}>{"Name the environment variable that holds it, for example MY_SERVER_KEY.\nNurelCode never shows or stores the key itself: save it in a terminal\nwith nurelcode key set NAME."}</text>}
    value="" placeholder="Variable name"
    onConfirm={(typed) => {
      const keyEnv = typed.trim()
      if (!KEY_NAME.test(keyEnv)) return toast(ui, `${keyEnv || "Nothing"} is not an environment variable name.`, "error")
      void loadKeys([keyEnv]).then(() => {
        if (!process.env[keyEnv]) return toast(ui, `${keyEnv} is not saved yet. In a terminal run nurelcode key set ${keyEnv}, then add the server again.`, "warning")
        askURL(ui, { ...state, keyEnv, auto: true })
      }).catch((error) => toast(ui, `The key ${keyEnv} could not be read: ${error.message}`, "error"))
    }} />), 0)
}

// The model to use. A launch without a main model makes it main; otherwise the server can also be
// added for agents only, with every model it serves, keeping main. OpenRouter's catalog is long:
// it is browsed (browseCatalog), and only the models chosen are added.
function chooseModel(ui, state) {
  if (state.read.provider.kind === "openrouter") return browseCatalog(ui, { filters: BROWSE, added: [], ...state })
  const host = new URL(state.read.provider.baseURL).host
  // A server's own models report context; OpenRouter's catalog reports context_length; a gateway's
  // whether they can serve now (a role first, @main on top).
  const describe = (model) => {
    const context = [model.context, model.context_length].find(Boolean)
    return [model.name !== model.id ? model.name : "", context ? `${context.toLocaleString("en-US")} tokens` : "",
      model.gateway && !["ready", "busy"].includes(model.gateway.state) ? model.gateway.state : ""].filter(Boolean).join(" · ")
  }
  ui.open(() => <ui.rt.dialog.Select title={`${state.onboarding ? "Main model" : "Add"} · ${state.read.models.length} model${state.read.models.length === 1 ? "" : "s"} on ${host}`}
    options={[...(state.onboarding || state.read.provider.kind === "openrouter" ? [] : [{ title: "Add it for agents", value: "", category: "Keep the main model",
      description: `Its ${state.read.models.length} models become choices for agents; main stays ${state.main}` }]),
    ...state.read.models.map((model) => ({ title: model.id, value: model.id, category: state.onboarding ? undefined : "Make one the main model", description: describe(model) }))]}
    onSelect={(option) => save(ui, state, option.value || undefined)} />)
}

// OpenRouter's catalogue: the CLI's filters as toggles above the models (src/ui/catalog-model.js),
// each model with its price and context; typing searches the list. A model chosen is added (main, on
// a launch without one) and, while main stays, the list opens again to add another.
function browseCatalog(ui, state) {
  const shown = catalogRows(state.read.models, state.filters, state.added)
  ui.open(() => <ui.rt.dialog.Select title={`${state.onboarding ? "Main model" : "Add"} · ${shown.title}`}
    options={[...shown.filters.map((row) => ({ ...row, category: "Filters" })),
      ...shown.rows.map((row) => ({ ...row, category: state.onboarding ? "Make one the main model" : "Add one for agents" }))]}
    onSelect={(option) => option.value.startsWith("filter:") ? browseCatalog(ui, { ...state, filters: toggled(state.filters, option.value) })
      : save(ui, state, state.onboarding ? option.value : undefined, option.value)} />)
}

function save(ui, state, main, chosen = main) {
  const models = state.read.provider.kind === "openrouter" ? state.read.models.filter((model) => model.id === chosen) : state.read.models
  updateRegistry(ui.filename, async (current) => {
    const next = addEndpoint(current, { provider: state.read.provider, models, main, doc: state.read.doc }).registry
    await backupRegistry(ui.filename, "endpoint-add")
    return next
  }, { workspace: ui.workspace }).then(async (updated) => {
    const key = state.read.provider.apiKeyEnv
    if (key) await loadKeys([key])
    const missing = key && !currentKey(key)
    const restart = state.onboarding && ui.relaunch && !missing
    ui.rt.dialog.close()
    toast(ui, `${main ? `Main model: ${updated.main}, ${await chosenFor(ui.filename, ui.workspace, "main")}.` : chosen ? `Added ${chosen} for agents.` : `Added ${new URL(state.read.provider.baseURL).host} for agents.`}`
      + `${missing ? ` Save its key in a terminal with nurelcode key set ${key}; ${state.onboarding ? "then restart NurelCode" : "NurelCode takes it up once it is saved"}.`
        : restart ? " Restarting NurelCode on it…" : state.onboarding ? " Restart NurelCode to use it." : main ? " Main runs on it from its next message." : ""}`, "success")
    // Another OpenRouter model can be added at once.
    if (chosen && !main) return browseCatalog(ui, { ...state, added: [...state.added, chosen] })
    if (!restart) return
    await writeFile(ui.relaunch, "", { mode: 0o600 })
    setTimeout(() => ui.rt.trigger(TUI_COMMANDS.exit), 1500)
  }, (error) => toast(ui, error.message, "error"))
}

function toast(ui, message, variant) {
  ui.rt.dialog.toast({ title: "Model server", message, variant, duration: 10000 })
}
