import { createInterface } from "node:readline/promises"
import { CONNECT_OPTIONS } from "./cli-commands.js"
import { choiceWording, loadRegistry, updateRegistry, backupRegistry } from "./registry.js"
import { createRegistry, newRegistry, unnamedMain, serverProvider, addEndpoint, activeProviders } from "./endpoint-setup.js"
import { keyStore, loadKeys, secretInput, KEY_NAME } from "./keys.js"
import { GATEWAY_KEY, GATEWAY_STATES, connectModels, gatewayHello, gatewayRoot, gatewayState, readCapacity, readConnect, readMedia, readRoles } from "./nurel-connect.js"
import { gatewayFor, saveRoleChoice } from "./connect-roles.js"
import { syncModels, describeModelChange, describeRefused } from "./model-sync.js"
import { connectionCode } from "./gateway-outage.js"
import { proposeCouncil, withProposedCouncil } from "./council-defaults.js"
import { chooseTeam, chooseCouncil, withTeam, teamSummary, teamChanges, describeRole, pinnedMainProblem } from "./setup-team.js"
import { agentRole } from "./team-config.js"

// nurelcode connect: a nurel gateway (src/nurel-connect.js) set up as a provider from its URL and
// the person's one key, @main as the main model, and the team step (src/setup-team.js): how many
// coders on @coder and code reviewers on @reviewer, and the default council; connect alone shows
// each gateway set up and follows its connect document; connect roles shows and changes the
// person's role choices. nurelcode endpoint add and setup take the same path for a URL that
// answers as a gateway.

// workspace: the project connect runs for; main on the gateway is that project's choice.
export async function connectCommand([target, ...rest], values, filename, workspace) {
  if (target === "loras") {
    if (rest.length) throw new Error("Use connect loras [--provider NAME]")
    const registry = await loadRegistry(filename, workspace)
    const gateways = Object.values(registry.providers).filter((provider) => provider.kind === "nurel")
    const { adapterList } = await import("./plugins/video/adapters.js")
    if (!values.provider && gateways.length > 1) {
      const { connectRole } = await import("./plugins/connect.js")
      await loadKeys(gateways.map((provider) => provider.apiKeyEnv).filter(Boolean))
      const role = await connectRole(registry, "video", { requireFresh: true })
      if (role.missing) throw new Error(role.missing)
      if (!role.capabilities) throw new Error("Cannot verify the live video adapter list. Check Connect access.")
      return process.stdout.write(adapterList(role.providerID, role.capabilities) + "\n")
    }
    const [id, provider] = gatewayFor(registry, values.provider)
    await loadKeys([provider.apiKeyEnv])
    const result = await readMedia(provider)
    if (!result || result.denied) throw new Error("Cannot verify the live video adapter list. Check Connect access.")
    return process.stdout.write(adapterList(id, result.media?.video) + "\n")
  }
  if (target === "capacity") {
    if (rest.length) throw new Error("Use connect capacity [--provider NAME]")
    const [id, provider] = gatewayFor(await loadRegistry(filename, workspace), values.provider)
    await loadKeys([provider.apiKeyEnv])
    const { capacitySummary } = await import("./connect-capacity.js")
    return process.stdout.write(capacitySummary(id, await readCapacity(provider)) + "\n")
  }
  if (target === "roles") return rolesCommand(rest, values, filename, workspace)
  if (rest.length) throw new Error("Use connect [URL], connect roles or connect roles set ROLE ALIAS[,ALIAS]")
  if (target) return connectGateway(target, values, filename, workspace)
  return connectStatus(values, filename, workspace)
}

// The gateway at url as a provider: its key from the environment, the key store or a paste, every
// role and model its connect document offers this key, then main as the options or the user's
// answer say, and the team step: the coders and code reviewers counted (--coders, --reviewers,
// else asked at a terminal) and the council chosen on the models the team leaves (--council, else
// asked; without a terminal all of it). A missing registry is created first; the previous one is
// backed up. Ends with the team as Mission control will show it.
export async function connectGateway(url, values, filename, workspace) {
  const done = await setUpGateway(url, values, filename, workspace, terminalIO())
  const changes = teamChanges(done.changes)
  process.stdout.write(`${done.created ? `Created ${filename}\n` : ""}${gatewaySummary(done.provider, done.doc)}\n`
    + `${done.moved ? `${done.moved}\n` : ""}Saved as provider ${done.providerID} with ${done.models.length} models. ${done.main ? await choiceWording(filename, workspace, "main", "Main", done.registry.main) : `Main model stays ${done.registry.main}.`}\n`
    + `${changes ? `${changes}\n` : ""}${teamSummary(done.registry)}Restart nurelcode to use it.\n${done.backup ? `Backup of the previous registry: ${done.backup}\n` : ""}`)
  return done.registry
}

/**
 * connect's steps for the gateway at url, which the terminal (connectGateway) and the UI's /connect
 * (src/ui/connect-dialog.jsx) share; io takes every decision the user makes:
 *   key(provider, refused): the key the user enters, refused the gateway's word on the last one;
 *   retry: whether a refused key is asked for again (three tries in all);
 *   ask(question, choice): the answer to a question, as typed at a terminal; choice says what it
 *     takes ({ confirm }: yes or no; { suggested, max, skip, labels }: a count). Without ask nothing
 *     is asked: main and the team follow the options, the council is seated whole;
 *   write(text): what connect says along the way;
 *   env, store: where keys are read and saved (process.env and the key store unless given).
 * The gateway is known by the id its hello gives and the address it was set up at: another address
 * answering with that id (its host on another network, or a host claiming to be it) gets the saved
 * key, and everything on the gateway, only once the user confirms the move (yes at the question, or
 * values.yes); the old address is never asked. Each gateway's key has a variable of its own.
 * The gateway is every project's; main and the agents moved onto it are the choices of the project at
 * workspace (src/registry.js splitChoices).
 * Returns the registry as saved, with what was set up: { registry, created, provider, doc,
 * providerID, models, changes, backup, main, moved (the move in a sentence, when it moved) }.
 */
export async function setUpGateway(url, values, filename, workspace, io) {
  const server = serverProvider({ url })
  const hello = await reachedHello(server.baseURL)
  const current = await loadRegistry(filename, workspace).catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  const same = activeProviders(current, { kind: "nurel", baseURL: `${gatewayRoot(server.baseURL)}/v1`, gateway: hello.gateway })
  const keyEnv = values["key-env"] ?? current?.providers[same[0]]?.apiKeyEnv ?? gatewayKeyName({ ...current?.disabledProviders, ...current?.providers }, hello.gateway.id)
  if (!KEY_NAME.test(keyEnv)) throw new Error(`${keyEnv} is not an environment variable name`)
  const provider = { kind: "nurel", baseURL: `${gatewayRoot(server.baseURL)}/v1`, apiKeyEnv: keyEnv, timeoutMs: 1800000, gateway: { id: hello.gateway.id, name: hello.gateway.name ?? hello.gateway.id } }
  await confirmMove(provider, same.map((id) => current.providers[id].baseURL), values, io)
  const address = new URL(provider.baseURL)
  if (address.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname))
    io.write(`Note: ${gatewayRoot(provider.baseURL)} is plain http, so your key crosses the network unencrypted and anyone on it can answer as the gateway. Use https, or an ssh tunnel to its 127.0.0.1.\n`)
  const doc = await keyedDocument(provider, io)
  const roles = Object.fromEntries(connectModels(doc).filter((entry) => entry.model.gateway.role).map((entry) => [entry.model.gateway.role, entry.model]))
  if (!roles.main?.tools) throw new Error(`${provider.gateway.name} offers your key no @main role with tool calling, which NurelCode's main model needs`)
  const yes = async (question) => /^(y|yes)?$/i.test(await io.ask(question, { confirm: true }))
  // A main model already on this gateway (@main, or a model the user pinned there, under any of its
  // providers) stays, unless the pinned model cannot serve now: then @main, which follows what runs,
  // is offered.
  const mainNow = current && !unnamedMain(current) ? current.main : undefined
  const here = same.some((id) => mainNow?.startsWith(`${id}/`))
  const stuck = here && pinnedMainProblem(current, doc)
  const main = !mainNow || values.main || !here && io.ask && await yes(`Make @main (${describeRole(roles.main)}) the main model instead of ${mainNow}? [Y/n] `)
    || Boolean(stuck) && io.ask && await yes(`Main is on ${mainNow}: ${stuck}. Make @main (${describeRole(roles.main)}) the main model, so Nurel Connect picks what runs? [Y/n] `)
  // The team step runs on the registry as it will be, so a count the gateway cannot serve is
  // refused and the council is proposed off the team's models before anything is saved.
  const connected = (registry) => addEndpoint(registry, { name: values.name, provider, doc, main: main ? "@main" : undefined })
  const base = current ?? await newRegistry()
  const team = await chooseTeam({ registry: base, roles, values, ask: io.ask, write: io.write })
  const preview = connected(base)
  const staffed = (await withTeam(preview.registry, preview.provider, team)).registry
  const seats = await chooseCouncil({ registry: staffed, picks: staffed.council === undefined ? await proposeCouncil(staffed, io.env ?? process.env) : [], values, ask: io.ask, write: io.write })
  const created = await createRegistry(filename)
  const saved = { providerID: undefined, models: [], changes: {}, backup: undefined, moved: undefined }
  const updated = await updateRegistry(filename, async (registry) => {
    const added = connected(registry)
    const next = await withTeam(added.registry, added.provider, team)
    Object.assign(saved, { providerID: added.provider, models: added.models, changes: next.changed, moved: added.moved, backup: created ? undefined : await backupRegistry(filename, "connect") })
    return seats && next.registry.council === undefined ? withProposedCouncil(next.registry, seats) : next.registry
  }, { workspace })
  return { ...saved, registry: updated, created, provider, doc, main: Boolean(main), moved: saved.moved && describeMove(updated, provider, saved.moved) }
}

/**
 * The variable a gateway's key is saved under unless the user names one: NUREL_CONNECT_KEY for the
 * first gateway, and for another gateway one of its own, after its id (NUREL_CONNECT_KEY_<ID>), so
 * no gateway is sent another's key, or saves its own over it.
 */
export function gatewayKeyName(providers, id) {
  const taken = Object.values(providers).some((provider) => provider.apiKeyEnv === GATEWAY_KEY && provider.gateway?.id !== id)
  return taken ? `${GATEWAY_KEY}_${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`.slice(0, 128) : GATEWAY_KEY
}

/**
 * Refuses a move the user has not confirmed: the gateway's id answering at an address where none of
 * its providers is (addresses: theirs). Anyone on the network can answer with a known id, so the
 * saved key and everything on the gateway go there only once the user says it moved: yes at the
 * question (io.ask), or values.yes (--yes) without one.
 */
export async function confirmMove(provider, addresses, values, io) {
  const here = new URL(provider.baseURL).origin
  const from = [...new Set(addresses.map((url) => new URL(url).origin))]
  if (!from.length || from.includes(here) || values.yes) return
  const root = gatewayRoot(provider.baseURL)
  const question = `${root} answers as ${provider.gateway.name}, which is set up at ${from.join(" and ")}. Did that gateway move here? Yes sends it your saved key and moves everything on it here. [y/N] `
  if (io.ask && /^(y|yes)$/i.test(await io.ask(question, { move: true }))) return
  throw new Error(`${root} answers as ${provider.gateway.name}, which is set up at ${from.join(" and ")}; nothing was sent to it and nothing changed. If that gateway moved there, connect to it again and confirm${io.ask ? "" : " (--yes without a terminal)"}.`)
}

// A gateway's move to the address it answers at now, and what follows it there, in a sentence:
// "nurel (system) moved from 192.0.2.21:8088 to 198.51.100.9:8088: main, 4 coders and 2 reviewers follow."
function describeMove(registry, provider, moved) {
  const on = (reference) => moved.providers.some((id) => reference?.startsWith(`${id}/`))
  const agents = Object.values(registry.specialists).filter((item) => item.enabled && on(item.model))
  const coders = agents.filter((item) => agentRole(item) === "coder").length
  const reviewers = agents.filter((item) => agentRole(item) === "reviewer").length
  const members = Object.values(registry.council?.members ?? {}).filter((member) => member.enabled && on(member.model)).length
  const count = (number, word) => number ? [`${number} ${word}${number === 1 ? "" : "s"}`] : []
  const followers = [...on(registry.main) ? ["main"] : [], ...count(coders, "coder"), ...count(reviewers, "reviewer"), ...count(agents.length - coders - reviewers, "other agent"), ...count(members, "council member")]
  const list = followers.length > 1 ? `${followers.slice(0, -1).join(", ")} and ${followers.at(-1)}` : followers[0]
  const alone = followers.length === 1 && /^(main|1 )/.test(followers[0])
  return `${provider.gateway.name} moved from ${moved.from.join(" and ")} to ${new URL(provider.baseURL).host}${moved.providers.length > 1 ? ` (providers ${moved.providers.join(" and ")})` : ""}: `
    + `${list ? `${list} follow${alone ? "s" : ""}.` : "nothing runs on it yet."}`
}

/**
 * The person's connect document: with the key the environment or the key store holds, or one
 * entered through io (keyedDocument's io is setUpGateway's; by default pasted at the terminal,
 * hidden, or piped in), which is saved in the key store once the gateway accepts it. A refused key
 * is asked for again while io.retry allows, twice at most.
 */
export async function keyedDocument(provider, io = terminalIO()) {
  const env = io.env ?? process.env
  const store = io.store ?? keyStore({ env })
  await loadKeys([provider.apiKeyEnv], env, store)
  if (!env[provider.apiKeyEnv]) return enteredKey(provider, io, { env, store, attempts: 3 })
  const read = await readConnect(provider, env).catch((error) => error)
  if (!(read instanceof Error)) return read.doc
  if (read.status !== 401 || !io.retry) throw read
  return enteredKey(provider, io, { env, store, attempts: 3, refused: read.message })
}

async function enteredKey(provider, io, state) {
  const typed = (await io.key(provider, state.refused)).trim()
  if (!typed) throw new Error(`No key was given and nothing was saved. Paste your key when connect asks in a terminal, or save it first with nurelcode key set ${provider.apiKeyEnv}.`)
  const read = await readConnect(provider, { ...state.env, [provider.apiKeyEnv]: typed }).catch((error) => error)
  // The UI's key dialog closed while the gateway checked the key (io.cancelled): whatever it
  // answered, nothing is saved and the key is not asked for again.
  if (io.cancelled?.()) throw Object.assign(new Error("Cancelled; nothing was saved"), { cancelled: true })
  if (read instanceof Error && read.status === 401 && io.retry && state.attempts > 1) return enteredKey(provider, io, { ...state, attempts: state.attempts - 1, refused: read.message })
  if (read instanceof Error) throw read
  await state.store.set(provider.apiKeyEnv, typed)
  state.env[provider.apiKeyEnv] = typed
  io.write(`Saved ${provider.apiKeyEnv} in ${state.store.where}.\n`)
  return read.doc
}

// connect at a terminal: the key pasted hidden (or piped in) after the gateway's word on the last
// one, and questions asked only when both ends are a terminal.
function terminalIO() {
  return {
    key(provider, refused) {
      if (refused) process.stdout.write(`${refused}\n`)
      return secretInput(`Your key for ${provider.gateway.name} at ${gatewayRoot(provider.baseURL)} (paste it; it stays hidden and is saved as ${provider.apiKeyEnv}): `)
    },
    retry: Boolean(process.stdin.isTTY),
    ask: process.stdin.isTTY && process.stdout.isTTY ? ask : undefined,
    write: (text) => process.stdout.write(text),
  }
}

// The gateway's hello; a URL that does not answer as one is refused, and one where nothing answers
// at all says how to reach a gateway that listens only on its own machine's localhost (error.unreachable).
async function reachedHello(url) {
  const failure = { error: undefined }
  const hello = await gatewayHello(url, (...request) => fetch(...request).catch((error) => { failure.error = error; throw error }))
  if (hello) return hello
  const root = gatewayRoot(url)
  const unreachable = failure.error && unreachableHint(root, failure.error)
  throw Object.assign(new Error(`${root} is not a nurel gateway: GET /nurel/v1/hello did not answer as one. For a model server, use nurelcode endpoint add URL.${unreachable ? ` ${unreachable}` : ""}`),
    { root, unreachable, notGateway: !unreachable })
}

// Why nothing answered, as the network said, and the ssh tunnel that reaches a gateway bound to its
// own 127.0.0.1 (the usual case for one on another machine), on the URL's port; undefined for a
// failure that was not about reaching the host.
// Node's fetch names the code on its cause; the runtime's (in the app) names its own code, such as
// ConnectionRefused, on the error itself.
export function unreachableHint(root, error) {
  const code = connectionCode(error) ?? error.cause?.errors?.[0]?.code
  const reasons = { ECONNREFUSED: "connection refused", ConnectionRefused: "connection refused", FailedToOpenSocket: "could not open a connection",
    EHOSTUNREACH: "host unreachable", ENETUNREACH: "network unreachable", ETIMEDOUT: "timed out",
    UND_ERR_CONNECT_TIMEOUT: "timed out", ENOTFOUND: "host not found", EAI_AGAIN: "host not found", ECONNRESET: "connection reset" }
  const reason = error.name === "TimeoutError" ? "no answer within 4 seconds" : reasons[code]
  if (!reason) return undefined
  const address = new URL(root)
  const port = address.port || (address.protocol === "https:" ? "443" : "80")
  const host = ["127.0.0.1", "localhost", "[::1]"].includes(address.hostname) ? "HOST" : address.hostname
  return `Nothing answered at ${root} (${reason}). If the gateway runs on another machine and listens only on its localhost, tunnel it first: `
    + `ssh -N -L ${port}:127.0.0.1:${port} ${host}, then connect to ${address.protocol}//127.0.0.1:${port}.`
}

// connect alone: each gateway set up, as its hello and connect document say now, and what model
// sync changed to follow it. Without one, gateways on the local network are looked for.
async function connectStatus(values, filename, workspace) {
  const registry = await loadRegistry(filename).catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  const gateways = Object.entries(registry?.providers ?? {}).filter(([id, provider]) => provider.kind === "nurel" && (!values.provider || id === values.provider))
  // A provider named that is not a gateway is no reason to look for gateways on the network.
  if (values.provider && !gateways.length) {
    const named = registry?.providers?.[values.provider]
    const set = Object.entries(registry?.providers ?? {}).filter(([, provider]) => provider.kind === "nurel").map(([id]) => id).join(", ") || "none yet"
    throw new Error(`${named ? `${values.provider} is not a nurel gateway: it is a model server (${named.kind}). nurelcode doctor checks it;` : `No provider named ${values.provider} is set up.`} nurelcode connect URL sets up a gateway, and nurelcode connect lists those set up (${set}).`)
  }
  if (!gateways.length) return findGateways(values, filename, workspace)
  const setup = CONNECT_OPTIONS.find((key) => values[key] !== undefined)
  if (setup) throw new Error(`--${setup} is a setup option. Include the gateway address with nurelcode connect URL.`)
  await loadKeys(gateways.map(([, provider]) => provider.apiKeyEnv))
  for (const [id, provider] of gateways) {
    const doc = await readConnect(provider).then((read) => read.doc, (error) => { throw new Error(`${id}: ${error.message}`) })
    process.stdout.write(`${id}: ${gatewaySummary(provider, doc)}\n`)
  }
  const synced = await syncModels({ filename, gatewaysOnly: true })
  const lines = [...synced.updates.map(describeModelChange), ...synced.refused.map(describeRefused)]
  process.stdout.write(`${lines.length ? lines.join("\n") : "The registry matches what each gateway offers."}\n${synced.backup ? `Backup of the previous registry: ${synced.backup}\n` : ""}`)
  if (synced.refused.length) process.exitCode = 1
}

// Gateways answer GET /nurel/v1/hello on port 8088 of the machine's own network; at a terminal the
// user can connect one at once.
async function findGateways(values, filename, workspace) {
  const { localRanges, parseRange, scanRange, formatFound } = await import("./lan-scan.js")
  const range = localRanges()[0]
  if (!range) throw new Error("No gateway is set up and this machine has no private network to look on; use nurelcode connect URL")
  process.stdout.write(`No nurel gateway is set up. Looking for one on ${range}…\n`)
  const found = (await scanRange(parseRange(range), { ports: [8088] })).filter((item) => item.kind === "nurel")
  if (!found.length) return process.stdout.write("No gateway answered. Connect one with nurelcode connect URL, such as http://HOST:8088.\n")
  process.stdout.write(`${formatFound(found)}\n`)
  const chosen = process.stdin.isTTY && process.stdout.isTTY ? found[Number(await ask(`Connect [1-${found.length}, or Enter to stop]: `)) - 1] : undefined
  if (chosen) return connectGateway(chosen.url, values, filename, workspace)
  process.stdout.write("Connect one with nurelcode connect URL.\n")
}

// connect roles: each role's chain for this key, where it comes from and what answers it now;
// connect roles set ROLE ALIAS[,ALIAS] makes it the key's own choice, default drops that choice.
// Choices belong to the key: another machine with another key keeps its own.
async function rolesCommand([action, role, choice, extra], values, filename, workspace) {
  const registry = await loadRegistry(filename, workspace)
  const [providerID, provider] = gatewayFor(registry, values.provider)
  await loadKeys([provider.apiKeyEnv])
  if (!action) {
    const roles = await readRoles(provider)
    process.stdout.write(`Role choices for this key (${roles.user ?? "your key"}) on ${provider.gateway?.name ?? gatewayRoot(provider.baseURL)}:\n`
      + Object.entries(roles.roles ?? {}).map(([name, entry]) => `  @${name.padEnd(10)} ${(entry.chain ?? []).join(", ") || "nothing"} (${entry.source ?? "unknown"}${entry.kind === "video" ? ", video engines" : ""})`
        + `${entry.active ? `; ${entry.active}${entry.model && entry.model !== entry.active ? ` (${entry.model})` : ""} answers now` : "; nothing can answer now"}`
        + `${entry.context?.window ? `, ${entry.context.window.toLocaleString("en-US")} tokens` : ""}`).join("\n")
      + "\nChange one for this key with nurelcode connect roles set ROLE ALIAS[,ALIAS]; nurelcode connect roles set ROLE default goes back to the gateway's choice.\n"
      + (roles.roles?.video?.kind === "video" ? `@video takes video engines${Array.isArray(roles.roles.video.available) ? ` (${roles.roles.video.available.map((item) => typeof item === "string" ? item : item?.model ?? item?.id).filter(Boolean).join(", ")})` : ""}: a plain take runs on the first, pinned frames or references on the first that takes them.\n` : ""))
    return
  }
  if (action !== "set" || !role || !choice || extra !== undefined) throw new Error("Use connect roles, or connect roles set ROLE ALIAS[,ALIAS] (default drops your choice)")
  const name = role.replace(/^@/, "")
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error(`${role} is not a role name, such as coder`)
  const aliases = choice === "default" ? null : [...new Set(choice.split(",").map((alias) => alias.trim()).filter(Boolean))]
  const saved = await saveRoleChoice(filename, { provider: providerID, role: name, aliases, workspace })
  process.stdout.write(`@${name} for this key: ${aliases ? `${aliases.join(", ")}, your choice` : "back to the gateway's choice"}`
    + `${saved.entry?.active ? `; ${saved.entry.active} answers now` : ""}. Other keys, such as another machine's, keep their own choices; every project with this key uses it. For one project alone, give its agents one of the gateway's models instead of the role.\n`)
  for (const line of [...saved.synced.updates.map(describeModelChange), ...saved.synced.refused.map(describeRefused)]) process.stdout.write(`${line}\n`)
}

// What a gateway offers this key, in a few lines.
function gatewaySummary(provider, doc) {
  const models = connectModels(doc, provider.models ?? {}).map((entry) => entry.model)
  const roles = models.filter((model) => model.gateway.role)
  const aliases = models.filter((model) => !model.gateway.role)
  const states = GATEWAY_STATES.map((state) => [state, aliases.filter((model) => model.gateway.state === state).length]).filter(([, count]) => count).map(([state, count]) => `${count} ${state}`)
  // A role nothing can answer now is worth a line; standby models are a fleet's normal state.
  const stuck = roles.map(gatewayState).filter(Boolean)
  return `${doc.gateway?.name ?? provider.gateway?.name} at ${gatewayRoot(provider.baseURL)}, your key: ${doc.user?.name ?? "unknown"} (${(doc.user?.scopes ?? []).join(", ")}), rev ${doc.rev}.\n`
    + `Roles: ${roles.map((model) => `${model.id} → ${describeRole(model)}`).join("; ")}.\n`
    + `Models: ${aliases.length} (${states.join(", ")}).${stuck.length ? `\n${stuck.map((text) => `  ${text}`).join("\n")}` : ""}`
}

// One answer per interface, so a hidden key prompt in between has the terminal to itself.
async function ask(question) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  return (await terminal.question(question).catch(() => "").finally(() => terminal.close())).trim()
}
