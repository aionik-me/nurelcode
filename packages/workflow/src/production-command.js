import { addGrant, annotateAction, listActions, listGrants, productionState, readAction, readPolicy, revokeGrant } from "./production-records.js"
import { decideStep } from "./production-guard.js"
import { productionDetails, productionItems } from "./ui/production-model.js"
import { APPROVAL_MODES, PRODUCTION_FILE } from "./production-risk.js"

// nurelcode production: the Production view in a terminal (src/tui-app.jsx /production shows the
// same records the same way). list shows what waits for a decision, most pressing first, then recent
// steps and the auto-approve grants; show prints one step in full; approve and deny decide a waiting
// step as the user (the first decision counts, bound to that exact step); review asks a reviewer for
// an advisory verdict; grant and revoke manage auto-approval; approval sets who decides. Nothing here
// waits on a terminal: it reads and writes the records and returns.

export const PRODUCTION_USAGE = "Use production [list], production show ID, production approve|deny ID --reason TEXT, production review ID, production grant (--task ID[,ID] | --main) --category NAME[,NAME] [--data-loss] [--target WORD] [--minutes N], production revoke GRANT, or production approval main|user|main-or-user"

/** Runs a production subcommand; resolves the text to print. values: the CLI's parsed options. */
export async function productionCommand({ workspace, registry }, positionals, values) {
  const [, verb, id, extra] = positionals
  if (extra !== undefined) throw new Error(PRODUCTION_USAGE)
  // With no subcommand it lists.
  const run = verb === undefined ? () => list(workspace) : Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined
  if (!run) throw new Error(PRODUCTION_USAGE)
  return run({ workspace, registry, verb, id, values })
}

const VERBS = {
  list: ({ workspace }) => list(workspace),
  async show({ workspace, id }) {
    const record = await readAction(workspace, id)
    if (!record) throw new Error(`There is no production step ${id ?? ""}; nurelcode production list shows them`)
    return `${productionDetails(record)}\n`
  },
  approve: (input) => decide(input, true),
  deny: (input) => decide(input, false),
  async review({ workspace, id }) {
    const record = await readAction(workspace, id)
    if (!record) throw new Error(`There is no production step ${id ?? ""}`)
    if (record.state !== "pending") throw new Error(`${record.id} is ${record.state}; a reviewer is asked about a step still waiting`)
    await annotateAction(workspace, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
    return `Asked a reviewer about ${record.id}. Its advisory verdict lands on the step (nurelcode production show ${record.id}); it starts while NurelCode runs. It never decides by itself.\n`
  },
  async grant({ workspace, id, values }) {
    if (id !== undefined) throw new Error(PRODUCTION_USAGE)
    const tasks = values.main ? null : String(values.task ?? "").split(",").map((item) => item.trim()).filter(Boolean)
    const categories = (values.category ?? []).flatMap((item) => item.split(",")).map((item) => item.trim()).filter(Boolean)
    const minutes = values.minutes === undefined ? undefined : Number(values.minutes)
    if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60)) throw new Error("--minutes takes a whole number from 1 to 10080")
    const grant = await addGrant(workspace, { tasks: tasks?.length === 0 ? undefined : tasks, categories, dataLoss: values["data-loss"] === true, target: values.target ?? null,
      until: minutes === undefined ? null : Date.now() + minutes * 60000, note: values.reason ?? null })
    return `Granted ${grant.id}: ${productionItems({ grants: [grant] }).grants[0].title.replace(`${grant.id} · `, "")}. Each step it covers still leaves its record and passes every other check; nurelcode production revoke ${grant.id} ends it.\n`
  },
  async revoke({ workspace, id }) {
    const grant = await revokeGrant(workspace, id)
    if (!grant) throw new Error(`There is no live grant ${id ?? ""}; nurelcode production list shows them`)
    return `Revoked ${grant.id}: its steps wait for a decision again.\n`
  },
  async approval({ workspace, registry, id, values }) {
    if (!APPROVAL_MODES.includes(id) && id !== "default") throw new Error(`production approval takes ${APPROVAL_MODES.join(", ")} or default`)
    const { applyProjectChange } = await import("./goal.js")
    const change = await applyProjectChange(workspace, { action: "setting", payload: { setting: "production.approval", value: id }, reason: values.reason ?? "Set by the user", by: "user", registry })
    return `Production steps are now decided by ${{ main: "main (you decide after 90 s without a decision or during a model outage)", user: "you (main only recommends)", "main-or-user": "main or you, whoever decides first", default: "main or you, whoever decides first" }[id]} (${change.id}; nurelcode lessons undo ${change.id} puts it back).\n`
  },
}

// approve or deny, as the user: the first decision counts, bound to that exact step.
async function decide({ workspace, verb, id, values }, approve) {
  if (!id || typeof values.reason !== "string" || !values.reason.trim()) throw new Error(`production ${verb} needs the step's id and --reason TEXT, which the agent reads`)
  const record = await decideStep({ workspace }, { id, by: "user", who: "user", approve, reason: values.reason })
  return `${approve ? "Approved" : "Denied"} ${record.id}: ${record.kind === "merge" ? "its merge goes on with the root's next pass" : record.requester?.role === "coder" ? "the waiting coder goes on at once" : "main may run it now"}.\n`
}

async function list(workspace) {
  const [actions, grants, policy, state] = await Promise.all([listActions(workspace, { limit: 60 }), listGrants(workspace), readPolicy(workspace), productionState(workspace)])
  const view = productionItems({ actions, grants })
  const live = view.grants.filter((grant) => grant.live)
  return [`Production steps · decided by ${policy.approval === "main-or-user" ? "main or you, whoever decides first" : policy.approval === "user" ? "you" : "main"} (${PRODUCTION_FILE}${policy.production ? "" : ": none declared yet"})${policy.error ? ` · ${policy.error}` : ""}`,
    ...state.incidents.length ? ["", "Health incidents:", ...state.incidents.map((incident) => `  ✕ ${incident.check} (${incident.target}) ${incident.kind}: ${incident.detail}`)] : [],
    "", view.pending.length ? "Waiting for a decision (nurelcode production show|approve|deny|review ID):" : "Nothing waits for a decision.",
    ...view.pending.map((item) => `  ${item.id} ${item.title}\n     ${item.description}`),
    ...view.recent.length ? ["", "Recent:", ...view.recent.slice(0, 15).map((item) => `  ${item.id} ${item.title} · ${item.state}`)] : [],
    ...live.length ? ["", "Auto-approve grants (nurelcode production revoke GRANT):", ...live.map((grant) => `  ${grant.title}`)] : []].join("\n") + "\n"
}
