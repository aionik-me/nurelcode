import { backupRegistry, choiceUsers, loadRegistry, serverKey, updateRegistry, validateRegistry } from "./registry.js"
import { endpointURL } from "./agents.js"
import { discover } from "./endpoints.js"
import { gatewayHello } from "./nurel-connect.js"
import { loadKeys } from "./keys.js"
import { moveDestination } from "./team-config.js"

export function providerRows(registry) {
  const users = choiceUsers(registry)
  return [registry.providers, registry.disabledProviders ?? {}].flatMap((providers, index) =>
    Object.entries(providers).map(([id, provider]) => ({
      id, disabled: index === 1, url: provider.baseURL, kind: provider.kind, key: provider.apiKeyEnv,
      revision: JSON.stringify([index, provider]),
      users: users.filter((entry) => entry.reference.startsWith(id + "/")).map((entry) =>
        entry.key + (entry.project ? " in " + registry.projects[entry.project].workspace : "")),
    })))
}

function checked(registry, row) {
  const current = providerRows(registry).find((entry) => entry.id === row.id)
  if (!current || current.revision !== row.revision) throw new Error("Provider changed. Reopen /providers and retry.")
  return current
}

export async function testProvider(filename, row, env = process.env, transport = fetch) {
  const registry = await loadRegistry(filename)
  const current = checked(registry, row)
  const provider = (current.disabled ? registry.disabledProviders : registry.providers)[current.id]
  if (provider.apiKeyEnv) await loadKeys([provider.apiKeyEnv], env)
  const models = await discover(provider, env, transport)
  return `${row.id} answered · ${models.length} models listed`
}

export async function changeProvider(filename, row, action, address) {
  const url = action === "change-address" ? endpointURL(address.trim(), row.kind) : undefined
  if (url) {
    const parsed = new URL(url)
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash)
      throw new Error("Use a plain HTTP or HTTPS address without credentials, query or fragment")
  }
  // Never send a stored credential to the proposed address during verification.
  const hello = url && row.kind === "nurel" ? await gatewayHello(url) : undefined
  return updateRegistry(filename, async (registry) => {
    const current = checked(registry, row)
    const id = current.id
    const source = current.disabled ? registry.disabledProviders : registry.providers
    const provider = source[id]
    if (current.users.length && action !== "change-address")
      throw new Error(`Move these choices off ${id} first: ${current.users.join(", ")}`)
    if (action === "change-address") {
      if (provider.kind === "nurel" && (!hello || hello.gateway.id !== provider.gateway?.id))
        throw new Error("The address did not identify the same gateway. Use /connect to add a different one.")
      const before = serverKey(provider.baseURL)
      provider.baseURL = url
      if (!current.disabled && !Object.values(source).some((item) => serverKey(item.baseURL) === before))
        moveDestination(registry, before, serverKey(url))
    } else if (action === "disable" && !current.disabled) {
      registry.disabledProviders ??= {}
      registry.disabledProviders[id] = provider
      delete source[id]
    } else if (action === "enable" && current.disabled) {
      registry.providers[id] = { ...provider, keepConfigured: true }
      delete source[id]
    } else if (action === "remove") delete source[id]
    else throw new Error("Invalid provider action")
    if (!Object.keys(registry.disabledProviders ?? {}).length) delete registry.disabledProviders
    validateRegistry(registry)
    await backupRegistry(filename, "providers")
    return registry
  }, { machine: true, keepProjects: true })
}
