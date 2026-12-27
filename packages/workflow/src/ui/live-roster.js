// The team every view shows: the registry's agents as saved now, against the roster the runtime
// runs. The agent manager, nurelcode agent in a terminal and other UIs change the registry; changes
// take effect while NurelCode runs (src/live-config-plugin.js). Some at once: main's or a chat
// agent's next turn on a model the runtime has, and in a coding team a coder's or reviewer's next task
// or review (each starts on its agent as saved). The rest wait for the runtime's reload, which the
// terminal UI asks for once nothing runs; each view says which agents wait.
//
// running: the roster the runtime runs (src/status.js workflowRoster), its launch's until a reload
// replaces it (src/live-config.js); current: workflowRoster of the registry as saved now, undefined
// until it has been read; switchable: the models main and chat agents move to without a reload;
// until: when the reload comes, as the views say it ("when main's turn ends"), on each change that
// waits for it. Returns the running roster's shape, { main, coordinator, specialists, changes }, which
// workflowStatus takes:
// - specialists, in the registry's order: an agent the runtime runs as saved is its running entry,
//   its model described as saved now (a gateway role's serving model, context and budgets follow the
//   gateway). One that takes effect at once is its saved entry with live true: in a coding team a coder or
//   reviewer added, turned on, moved or re-roled since (a move or a new role pending "next": its
//   next task or review), and a chat agent moved to a switchable model. Of the others, one enabled now that
//   the runtime does not run is the saved entry with pending "start"; one the runtime runs in
//   another role or on another model is its running entry with pending "change", change "role" or
//   "model", and the saved entry as next; one turned off since is its running entry, off, with change
//   "disabled". A removed agent is not listed.
// - coordinator, and main while main is nurel: on another model than saved (registry.main, changed
//   from the manager or nurelcode model select), the saved coordinator with live true when its model
//   is switchable, else its running entry with pending "change", change "model" and the saved
//   coordinator as next. A launch's other main is the agent it selected, listed under specialists.
// - changes: [{ id, change, live }], what a reload applies: added, enabled, role, model, disabled,
//   removed; live when it is in effect already.
export function liveRoster(running, current, switchable = [], until = "when the team is idle") {
  if (!current) return { ...running, changes: [] }
  // Each coding task and review starts on its agent as saved (src/team-broker.js, src/team-review-admission.js).
  const team = running.specialists.some((item) => item.enabled && item.role === "coder")
  const worker = (item) => team && item?.kind === "agent" && item.role !== "primary"
  const moved = running.coordinator.reference !== current.coordinator.reference
  const coordinator = !moved ? described(running.coordinator, current.coordinator) : switchable.includes(current.coordinator.reference) ? { ...current.coordinator, live: true }
    : { ...running.coordinator, pending: "change", change: "model", next: current.coordinator, until }
  const ran = new Map(running.specialists.map((item) => [item.id, item]))
  const specialists = current.specialists.map((saved) => {
    const before = ran.get(saved.id)
    // A launch's --agent turns its agent on for that launch only (src/agents.js selectAgent).
    const enabled = saved.enabled || saved.id === running.main.id
    if (!enabled) return before?.enabled ? { ...before, enabled: false, change: "disabled", live: worker(before) } : saved
    const change = !before?.enabled ? before ? "enabled" : "added" : before.role !== saved.role ? "role" : before.reference !== saved.reference ? "model" : undefined
    if (!change) return described(before, saved)
    if (worker(saved) && (!before || worker(before))) return { ...saved, enabled, change, live: true, ...(["model", "role"].includes(change) ? { pending: "next" } : {}) }
    if (change === "model" && saved.role === "primary" && switchable.includes(saved.reference)) return { ...saved, change, live: true }
    // Not running, it holds no slot: a slot's live readings belong to the agent the runtime runs there.
    if (!before?.enabled) return { ...saved, enabled, slotsURL: undefined, pending: "start", change, until }
    return { ...before, pending: "change", change, next: saved, until }
  })
  return { ...running, specialists, coordinator,
    main: moved && running.main.id === "nurel" ? { ...running.main, ...coordinator, id: running.main.id } : running.main.id === current.main.id ? described(running.main, current.main) : running.main,
    changes: [
      ...(moved ? [{ id: "nurel", change: "model", live: coordinator.live === true }] : []),
      ...specialists.filter((item) => item.change).map((item) => ({ id: item.id, change: item.change, live: item.live === true })),
      ...running.specialists.filter((item) => item.enabled && !current.specialists.some((saved) => saved.id === item.id))
        .map((item) => ({ id: item.id, change: "removed", live: worker(item) })),
    ] }
}

/**
 * The runtime's providers (its provider list) with each Nurel Connect model's name and context as
 * the registry has them now (registry: as saved, undefined until read): the gateway changes the
 * model serving a role while the runtime keeps the one it was configured with until it reloads, so
 * the views read a session's model and window from here, as the roster's.
 */
export function liveProviders(providers, registry) {
  return providers.map((provider) => registry?.providers?.[provider.id]?.kind !== "nurel" ? provider : { ...provider,
    models: Object.fromEntries(Object.entries(provider.models ?? {}).map(([alias, model]) => {
      const saved = registry.providers[provider.id].models[alias]
      return [alias, saved ? { ...model, name: saved.name ?? model.name, limit: { ...model.limit, ...(saved.context ? { context: saved.context } : {}) } } : model]
    })) })
}

// An agent the runtime runs as saved, with its model described as the registry has it now: a Nurel
// Connect role is served by whichever model the gateway gives it, whose name, context and budgets
// change with the gateway rather than with a reload (model sync saves them, src/model-sync.js). The
// agent's own settings stay as the runtime runs them.
const AGENT_FIELDS = ["id", "enabled", "kind", "role", "background", "steps"]
function described(running, saved) {
  if (running.reference !== saved?.reference) return running
  return { ...saved, ...Object.fromEntries(Object.entries(running).filter(([key]) => AGENT_FIELDS.includes(key))) }
}

const ROLES = { primary: "chat agent", reviewer: "reviewer", coder: "coder" }

// What a view says about an agent whose change is not in effect yet, or undefined. It is plain text:
// the change applies by itself.
export function pendingNote(item) {
  const until = item.until ?? "when the team is idle"
  if (item.pending === "start") return `starts ${until}`
  if (item.pending === "next") {
    const next = item.role === "coder" ? "its next task" : "its next review"
    return item.change === "role" ? `${ROLES[item.role] ?? item.role} from ${next}` : `on ${item.model} from ${next}`
  }
  if (item.pending !== "change") return undefined
  if (item.change === "role") return `${ROLES[item.next.role] ?? item.next.role} ${until}`
  // Main's session may run the saved model already: /models switches it at once.
  if (item.reference === item.next.reference) return undefined
  return `on ${item.next.model}${item.next.slot === undefined ? "" : ` slot ${item.next.slot}`} ${until}`
}
