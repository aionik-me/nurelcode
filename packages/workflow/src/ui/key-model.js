import { keyStore } from "../keys.js"
import { accountLine, readAccount } from "../openrouter.js"

// Set key (src/ui/key-dialog.jsx): a key a provider reports missing, as it was typed or pasted into a
// dialog that shows only dots. It is checked with the provider first, with that key alone: what the
// provider serves for it (a gateway's connect document, OpenRouter's account for the key, another
// server's model list: OpenRouter lists its models to anyone, so that list proves nothing). One the provider
// refuses is not saved ({ refused }). Otherwise it is saved where nurelcode key set saves it on this
// machine, and every running process takes it up as it would one saved there (src/keys.js
// currentKey and keysVersion); saved(name) lets the view that saved it check again now. { models }
// says how many models the provider answered with; { problem }, why the check could not tell (a
// server down), which the views keep showing until it answers; { account }, OpenRouter's account
// (src/openrouter.js readAccount). The key is in nothing it returns. cancelled() says the dialog
// that asked for it is gone (Esc while the provider checked it): then nothing is saved ({ cancelled }).
// target: { name, label (the providers that read it), provider (the registry's), machine }.
export async function saveKey(target, typed, { env = process.env, store = keyStore({ env }), check = listModels, saved = async () => {}, cancelled = () => false } = {}) {
  const key = typed.trim()
  const outcome = await check(target.provider, { ...env, [target.name]: key }).then((answer) => ({ answer }), (error) => ({ error }))
  if (cancelled()) return { cancelled: true }
  if (refused(outcome.error)) return { refused: `${target.label} refused this key, so nothing was saved. Paste the right key, or press Esc to cancel.` }
  await store.set(target.name, key)
  await saved(target.name)
  return { where: store.where, ...outcome.error ? { problem: outcome.error.message.replaceAll(key, "•••") }
    : Array.isArray(outcome.answer) ? { models: outcome.answer.length } : { account: outcome.answer } }
}

// What the toast says once a key is saved.
export function savedMessage(target, result) {
  const saved = `Saved ${target.name} in ${result.where}${target.machine ? ` on ${target.machine}` : ""}.`
  if (result.problem) return `${saved} ${target.label} did not answer the check: ${result.problem} Mission control shows it ready once it answers.`
  const accepted = result.account ? accountLine(result.account) : `${result.models} model${result.models === 1 ? "" : "s"}`
  return `${saved} ${target.label} accepts it (${accepted}). The checks use it now, and agents once nothing runs; no restart needed.`
}

// A gateway says so with its status; another server's refusal is its HTTP status (src/endpoints.js request).
function refused(error) {
  return [401, 403].includes(error?.status) || /: HTTP 40[13]$/.test(error?.message ?? "")
}

async function listModels(provider, env) {
  if (provider.kind === "openrouter") return readAccount(provider, env)
  const { discover } = await import("../endpoints.js")
  return discover(provider, env)
}
