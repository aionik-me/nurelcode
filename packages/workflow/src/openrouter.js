import { timedFetch } from "./timeout-signal.js"
import { currentKey } from "./keys.js"

// An OpenRouter account as its key sees it: what checks a key, what the providers view shows of its
// credit, and what a request refused for want of credit says to do. A library; it reads only account
// metadata (GET /key and /credits), which costs nothing, and never sends a prompt.

/**
 * The account behind provider's key: { label, limit, remaining, usage, freeTier, credits? }, USD.
 * limit and remaining are the key's own spending limit (null: none set); credits, where the key may
 * read them, the account's balance (purchased less used). A key OpenRouter refuses rejects with its
 * HTTP status on the error (status), as src/endpoints.js request does.
 */
export async function readAccount(provider, env = process.env, transport = fetch) {
  const key = currentKey(provider.apiKeyEnv, env)
  if (!key) throw new Error(`Missing ${provider.apiKeyEnv}: save it with nurelcode key set ${provider.apiKeyEnv}, or export it`)
  const ask = (route) => timedFetch(transport, 8000)(`${provider.baseURL.replace(/\/+$/, "")}/${route}`, { method: "GET", headers: { Authorization: `Bearer ${key}` }, redirect: "error" })
  const response = await ask("key")
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error(`${new URL(provider.baseURL).origin}: HTTP ${response.status}${response.status === 401 ? " (the key is not valid)" : ""}`), { status: response.status })
  }
  const data = (await response.json())?.data
  if (!data || typeof data !== "object") throw new Error("OpenRouter returned no key data from /key")
  const amount = (value) => Number.isFinite(value) ? value : null
  // Reading the balance may need a management key: without it the key's own limit is what is known.
  const credits = await ask("credits").then((answer) => answer.ok ? answer.json() : answer.body?.cancel().then(() => undefined)).catch(() => undefined)
  const total = credits?.data
  return { label: typeof data.label === "string" ? data.label : undefined, limit: amount(data.limit), remaining: amount(data.limit_remaining), usage: amount(data.usage),
    freeTier: data.is_free_tier === true,
    ...(Number.isFinite(total?.total_credits) && Number.isFinite(total?.total_usage) ? { credits: Math.round((total.total_credits - total.total_usage) * 100) / 100 } : {}) }
}

/** What an account (readAccount) has left, in words: "$4.20 credit · key limit $10.00, $2.50 left". */
export function accountLine(account) {
  const dollars = (value) => `$${value.toFixed(2)}`
  return [account.credits !== undefined ? `${dollars(account.credits)} credit` : "",
    account.limit !== null ? `key limit ${dollars(account.limit)}${account.remaining !== null ? `, ${dollars(account.remaining)} left` : ""}`
      : account.usage !== null ? `${dollars(account.usage)} used, no key limit` : "",
    account.freeTier ? "free tier" : ""].filter(Boolean).join(" · ") || "no credit details"
}

/** Why an account cannot pay for a request now, as a launch note's words, or undefined while it can. */
export function accountProblem(name, account) {
  if (account.credits !== undefined && account.credits <= 0) return `${name}'s OpenRouter credit is used up (${accountLine(account)}): ${ADD_CREDIT}`
  if (account.remaining !== null && account.remaining <= 0) return `${name}'s OpenRouter key has reached its spending limit (${accountLine(account)}): raise it at https://openrouter.ai/settings/keys, or ${ADD_CREDIT}`
  return undefined
}

const ADD_CREDIT = "add credit at https://openrouter.ai/settings/credits, or use a :free model (nurelcode catalog openrouter --free --tools)"

/**
 * A provider fetch for an OpenRouter provider (name: its registry name): a request it refuses with 402
 * (too little credit for the request's max_tokens, or none left) comes back with OpenRouter's reason
 * and what to do, in the error message the runtime shows; every other response passes unchanged.
 */
export function creditFetch(transport, name) {
  return async (url, init) => {
    const response = await transport(url, init)
    if (response.status !== 402) return response
    const said = await response.json().then((body) => body?.error?.message, () => undefined)
    const reason = typeof said === "string" && said.trim() ? said.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300) : "insufficient credit"
    const message = `OpenRouter refused the request for want of credit (402: ${reason}). Each request reserves credit for its whole output budget: ${ADD_CREDIT}; or lower the model's output with nurelcode generation set ${name}/ALIAS --max-output TOKENS.`
    return Response.json({ error: { message, code: 402 } }, { status: 402, statusText: "Payment Required", headers: { "content-type": "application/json" } })
  }
}
