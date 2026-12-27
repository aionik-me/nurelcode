/** @jsxImportSource @opentui/solid */
import { keyStore } from "../keys.js"
import { SecretDialog } from "./connect-dialog.jsx"
import { saveKey, savedMessage } from "./key-model.js"

// Set key, offered wherever a provider reports its key missing (Mission control's PROVIDERS, the
// sidebar's notice, /key): the key pasted or typed into a dialog that shows only dots, checked with
// the provider and saved on the machine this NurelCode runs on (over ssh, nurelcode remote's host),
// as nurelcode key set saves it (src/ui/key-model.js). A key the provider refuses is asked for again
// with nothing saved; Esc leaves everything as it was, also while the key is checked: once this
// dialog is gone (Esc, or another dialog in its place) the check's answer saves nothing, reopens
// nothing and closes nothing. The key appears in no toast, log or transcript.
// ui: { rt, open (opens a dialog; onClose runs once it is gone), notify (title, message, variant,
// duration), saved (name) }; target: { name, label, provider, machine }; refused: why the last key
// was not saved.
export function openSetKey(ui, target, refused) {
  const on = target.machine ? ` on ${target.machine}` : ""
  const dialog = { gone: false }
  ui.open(() => <SecretDialog rt={ui.rt} refused={refused} title={`Set ${target.name}${on}`}
    note={`${target.label} needs ${target.name}, which is not saved${on}. Paste it: it shows only as dots, is checked with ${target.label}, then saved in ${keyStore().where}${on}, as nurelcode key set saves it.`}
    busyText={`Checking the key with ${target.label}…`} hint="Enter saves · Ctrl+U clears · Esc cancels"
    onSubmit={(key) => void saveKey(target, key, { saved: ui.saved, cancelled: () => dialog.gone }).then((result) => {
      if (result.cancelled) return
      if (result.refused) return dialog.gone || openSetKey(ui, target, result.refused)
      // Saved just as the dialog went, it is still said so.
      if (!dialog.gone) ui.rt.dialog.close()
      ui.notify("Set key", savedMessage(target, result), result.problem ? "warning" : "success", 15000)
    }, (error) => dialog.gone || openSetKey(ui, target, `Nothing was saved: ${error.message}`))} />, () => { dialog.gone = true })
}
