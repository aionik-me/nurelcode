// The launch's connection record: what the background connector (src/connector.js) has learned
// about each server, model and agent, while the TUI is already up and for as long as it runs. The
// connector writes it whole to .nurel/connect/PID.json in the workspace; the TUI reads it and draws
// it from these functions.
//
// Each server, model and agent is in one state: connecting (being checked), loading (a llama.cpp
// server loading its weights, or a gateway loading the model, since a time), standby (a gateway
// model that is not loaded: requests wait until its operator loads it), ready, unreachable (its
// server does not answer, with the reason), unavailable (its server or gateway answers but cannot
// serve that model: not listed, offline, or not offered to this key, with the reason) or unchecked
// (a cloud server nothing asked: never probed). An agent or model can also be changed (model sync
// moved its alias to the model its server serves now, from and to), which is usable: the session's
// requests follow the move. One still connecting to a loading server is loading too.
//
// models holds every model main, an enabled agent or an enabled council member is saved on, by
// reference, as the registry has them now (the connector follows it): server is its server's
// host, name its name now, gateway marks a gateway's model and serves names the alias answering
// for a gateway role. agents holds main ("nurel") and each enabled agent with its saved model,
// in that model's state. servers holds every configured server by host (a gateway's with its
// models counted by state); checked is when it last answered or failed a check. Once the launch's
// checks have finished, done is true and warnings lists what used to print at launch, as notes
// (src/launch-choice.js launchNotes); the record keeps following changes after that. starts holds the program starts timed beside the checks
// (src/start-cost.js: { at, slowMs, targets: [{ name, file, ms | error }], warning when slow }),
// once they are.

// agents: [{ id, model, server }], server being the host the agent's model is served from.
// servers: the other configured servers, [{ host, checked }]: one that is never checked (a cloud
// server nothing uses) starts unchecked.
export function connectionRecord(agents, { pid = process.pid, now = Date.now(), servers = [] } = {}) {
  const hosts = [...agents.map((agent) => ({ host: agent.server, checked: true })), ...servers]
  return {
    version: 1, pid, started: now, updated: now, done: false,
    servers: Object.fromEntries([...new Map(hosts.map((item) => [item.host, item])).values()]
      .map((item) => [item.host, { state: item.checked === false ? "unchecked" : "connecting", since: now }])),
    models: Object.fromEntries(agents.map((agent) => [agent.model, { server: agent.server, state: "connecting", since: now }])),
    agents: Object.fromEntries(agents.map((agent) => [agent.id, { model: agent.model, server: agent.server, state: "connecting", since: now }])),
    warnings: [],
  }
}

// details: reason (unreachable), since (when loading began) and counts (a gateway's models by state).
// A server checked again in the state it was in keeps its since.
export function markServer(record, server, state, details = {}, now = Date.now()) {
  const before = record.servers[server]
  record.servers[server] = { state, since: details.since ?? (before?.state === state ? before.since : now), checked: now,
    ...(details.reason ? { reason: details.reason } : {}), ...(details.counts ? { counts: details.counts } : {}), ...(details.account ? { account: details.account } : {}) }
  record.updated = now
}

// details: reason (unreachable), from and to (changed).
export function markAgent(record, id, state, details = {}, now = Date.now()) {
  record.agents[id] = { model: record.agents[id].model, server: record.agents[id].server, state, since: now, ...details }
  record.updated = now
}

// One model's state, and every agent's on it. details: reason, since (when loading began), name,
// gateway, serves (a gateway role's model now), roles (the roles answering a fallback), from and to
// (changed). One checked again in the state it was in keeps its since, so a server asked again and
// again stays unreachable since the first time.
export function markModel(record, reference, state, details = {}, now = Date.now()) {
  const before = record.models[reference]
  const since = details.since ?? (before?.state === state ? before.since : now)
  const fields = Object.fromEntries(["reason", "name", "gateway", "serves", "roles", "from", "to"].filter((key) => details[key] !== undefined).map((key) => [key, details[key]]))
  record.models[reference] = { server: before?.server ?? details.server, state, since, ...fields }
  for (const [id, agent] of Object.entries(record.agents).filter(([, agent]) => agent.model === reference))
    record.agents[id] = { model: agent.model, server: agent.server, state, since, ...fields }
  record.updated = now
}

// main: the coordinator's model cannot be used ({ model, reason, choices }), when it cannot.
export function finishConnection(record, { warnings = [], main } = {}, now = Date.now()) {
  Object.assign(record, { done: true, finished: now, updated: now, warnings, ...(main ? { main } : {}) })
}

// An agent's state as the user sees it: one still connecting to a loading server is loading.
export function agentConnection(record, id) {
  return waiting(record, record.agents[id])
}

// What runs on reference, on server: its model's entry when the record follows it, otherwise its
// server's state (main switched with /models to a model nothing else uses), or undefined.
export function modelConnection(record, reference, server) {
  if (!record) return undefined
  if (record.models?.[reference]) return waiting(record, record.models[reference])
  const host = record.servers?.[server]
  return host && host.state !== "unchecked" ? { server, ...host } : undefined
}

function waiting(record, entry) {
  const server = record.servers[entry.server]
  return entry.state === "connecting" && server?.state === "loading" ? { ...entry, state: "loading", since: server.since } : entry
}

// Usable now, or nothing to wait for: a changed model is followed, an unchecked one never asked.
// An agent pinned to a model the gateway cannot serve is answered by its role, so it is settled too.
const SETTLED = ["ready", "changed", "unchecked", "fallback"]

export function connectionCounts(record) {
  const states = Object.keys(record.agents).map((id) => agentConnection(record, id).state)
  return { ready: states.filter((state) => SETTLED.includes(state)).length, total: states.length, done: record.done }
}

// connecting, loading (12s), standby (reason), ready, unreachable (reason), unavailable (reason),
// not checked or model changed.
export function connectionLabel(entry, now = Date.now()) {
  if (entry.state === "loading") return `loading (${seconds(entry, now)}s)`
  if (["unreachable", "unavailable", "standby", "fallback"].includes(entry.state)) return entry.reason ? `${entry.state === "fallback" ? "offline, role answers" : entry.state} (${entry.reason})` : entry.state
  if (entry.state === "changed") return "model changed"
  if (entry.state === "unchecked") return "not checked"
  return entry.state
}

// What the TUI draws from a record (none: nothing to draw). main is the id of the agent the chat
// prompt talks to and mainModel the model its chat runs on (the session's, which /models can
// switch), on mainServer; prompt says how that model is doing below the home screen's prompt, and brief says it in
// the session prompt's narrow corner. agents holds only those not ready, each with a short status
// for its row, dim while it connects, and the notice or problem its row's second line shows; models
// holds the same for every model the record follows, ready ones too (a gateway role's names the
// model answering for it); servers each server's. Slow program starts are a warning as soon as
// they are measured, before the checks finish: a note on this session among warnings.
export function connectionView(record, { now = Date.now(), main, mainModel, mainServer } = {}) {
  if (!record?.agents) return { active: false, agents: {}, models: {}, servers: {}, warnings: [] }
  const counts = connectionCounts(record)
  const agents = Object.fromEntries(Object.keys(record.agents).map((id) => [id, agentConnection(record, id)])
    .filter(([, entry]) => entry.state !== "ready").map(([id, entry]) => [id, row(entry, now)]))
  const models = Object.fromEntries(Object.keys(record.models ?? {}).map((reference) => [reference, row(modelConnection(record, reference), now)]))
  const servers = Object.fromEntries(Object.entries(record.servers).map(([host, entry]) => [host, row(entry, now)]))
  const own = mainModel && modelConnection(record, mainModel, mainServer)
  const notice = own ? promptNotice(own, now) : main && record.agents[main] ? promptNotice(agentConnection(record, main), now) : undefined
  return {
    active: !record.done, ...counts,
    headline: record.done ? undefined : `Connecting to your agents… ${counts.ready}/${counts.total} ready`,
    agents, models, servers, prompt: notice?.[0], brief: notice?.[1], main: record.main,
    warnings: [...record.done ? record.warnings ?? [] : [], ...record.starts?.warning ? [{ group: "session", text: record.starts.warning }] : []],
  }
}

// The row of what an agent runs on, from a view: its model's when the record follows it, else its
// server's when that cannot serve or is still being asked (a ready server says nothing about a model
// it was not asked about), else the agent's own (a record written before models were followed).
export function connectionRow(view, { id, reference, server }) {
  const host = view?.servers?.[server]
  return view?.models?.[reference] ?? (host && !["ready", "unchecked"].includes(host.state) ? host : undefined) ?? (reference ? undefined : view?.agents?.[id])
}

// state, a short status, dim while it is being asked, and the notice or problem a second line shows.
function row(entry, now) {
  const named = { ...(entry.name ? { name: entry.name } : {}), ...(entry.serves ? { serves: entry.serves } : {}) }
  if (entry.state === "loading") return { state: entry.state, status: "loading", dim: true, ...named,
    notice: entry.gateway ? `the gateway is loading it (${seconds(entry, now)}s); requests wait until it is ready` : `server is loading its model (${seconds(entry, now)}s)` }
  if (entry.state === "standby") return { state: entry.state, status: "standby", ...named, notice: entry.reason ?? "not loaded now; requests wait until it is" }
  if (entry.state === "unreachable") return { state: entry.state, status: "unreachable", ...named, problem: entry.reason ?? "server unreachable" }
  if (entry.state === "unavailable") return { state: entry.state, status: "unavailable", ...named, problem: entry.reason ?? "its server does not serve it now" }
  if (entry.state === "fallback") return { state: entry.state, status: "offline · role answers", ...named, notice: `${entry.reason ?? "it cannot serve now"}; ${roleList(entry.roles)}` }
  if (entry.state === "changed") return { state: entry.state, status: "model changed", ...named, notice: `now serves ${entry.to} (was ${entry.from})` }
  if (entry.state === "ready") return { state: entry.state, status: "ready", ...named, ...(entry.counts ? { counts: entry.counts } : {}) }
  if (entry.state === "unchecked") return { state: entry.state, status: "not checked", ...named }
  return { state: entry.state, status: "connecting", dim: true, ...named }
}

// Said by the chat prompt while main's model is not ready, in full and briefly. The runtime
// retries a request a loading server refuses, so a message sent meanwhile waits for it.
function promptNotice(entry, now) {
  if (entry.state === "connecting") return ["connecting to main's server…", "connecting to main's server…"]
  if (entry.state === "loading") return [`main's server is loading (${seconds(entry, now)}s); your message will send when it's ready`, `main's server loading ${seconds(entry, now)}s · sends when ready`]
  if (entry.state === "standby") return ["main's model is on standby at the gateway; your message waits until it is loaded", "main's model on standby · waits"]
  if (["unreachable", "unavailable"].includes(entry.state)) return ["main's model is unavailable; /models picks another model", "main's model unavailable · /models"]
  if (entry.state === "fallback") return [`main's model cannot serve now; @main answers${entry.roles?.main ? ` (${entry.roles.main})` : ""} · /agents → Main → @main lets Nurel Connect pick`,
    `@main answers${entry.roles?.main ? ` (${entry.roles.main})` : ""} · main's model offline`]
}

// The roles serving now, as a fallback's notice names them: "@main: qwen36, @coder: qwen36".
function roleList(roles = {}) {
  const named = Object.entries(roles).map(([role, alias]) => `@${role}${alias ? `: ${alias}` : ""}`)
  return named.length ? `answered by ${named.join(", ")}` : "answered by its role"
}

function seconds(entry, now) {
  return Math.max(0, Math.round((now - entry.since) / 1000))
}
