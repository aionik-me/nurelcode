import { access } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "./plugin-api.js"
import { readTeamPause } from "./team-pause.js"
import { readRequestCapStatus, resolveTurnRequest } from "./team-request-cap.js"
import { teamStore } from "./team-store.js"
import { loadGoal } from "./goal.js"
import { readPlan, setPlan, revisePlan, completePlan, planState, planDigest, MILESTONE_STATUSES, PLAN_TASK_ID, PLAN_TRIGGERS } from "./plan-record.js"
import { listObjections, resolveObjection, objectionLine } from "./objections.js"
import { heldConsultations, listConsultations } from "./council-store.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

const UNAVAILABLE = "[Plan and objections unavailable: the team records could not be read]"
const ACTIVE = { opening: "starting", discussion: "discussing", waiting: "waiting for your workflow_council_reply", closing: "closing" }
const PHASES = [...Object.keys(ACTIVE), "reported", "failed", "cancelled"]
const VERDICTS = ["support", "concerns", "object"]

// Main's plan and the council's objections: coordinator tools, and a short digest frozen into
// each of main's user messages (wakes included) so it always knows where the plan stands.
export default startupTimed("orchestration-plugin", orchestrationPlugin)

async function orchestrationPlugin(input, options) {
  const tool = await pluginTool(input)
  const z = tool.schema
  const coordinator = options.coordinator ?? "nurel"
  const leads = [coordinator, ...(options.chatAgents ?? [])]
  // The plan digest main last received, per session.
  const digests = new Map()
  const lead = (context) => {
    if (!leads.includes(context.agent)) throw new Error(`Only the ${coordinator} coordinator or a chat agent can change the plan`)
    return { sessionID: context.sessionID, agent: context.agent }
  }
  const store = () => teamStore(options.workspace)
  const ledger = () => loadGoal(options.workspace)
  // Objections come from council consultations: without a member that can take part (options.council
  // false, src/config.js) only those of one this workspace held earlier are left to resolve.
  const objections = options.council !== false || await heldConsultations(options.workspace)
  // What a plan write returns: the new version, its state and only the milestones it added or
  // changed (the ones it removed by id), so main's history does not take in the whole plan again
  // with each revision; workflow_plan_status shows it whole. before is the head read before the write.
  const shown = async (record, before) => {
    const prior = new Map((before?.number === record.number - 1 ? before.milestones : []).map((item) => [item.id, JSON.stringify(item)]))
    const removed = [...prior.keys()].filter((id) => !record.milestones.some((item) => item.id === id))
    return { version: record.number, kind: record.kind, ...record.change ? { change: record.change } : {}, state: planState(record, await ledger()),
      milestones: record.milestones.length, changed: record.milestones.filter((item) => prior.get(item.id) !== JSON.stringify(item)), ...removed.length ? { removed } : {} }
  }
  // A signed plan describes work but starts none. Give the first handoff
  // here, only for this turn's build. A hint must never fail a saved plan.
  const firstBuild = async (records, context) => {
    const batch = await resolveTurnRequest({ store: records, client: input.client, directory: options.workspace, context, humanOnly: true })
    if (batch?.mode !== "build" || await readTeamPause(records)) return false
    const cap = await readRequestCapStatus(records, context.sessionID)
    return cap?.batchID === batch.batchID && !cap.used && !cap.active && !cap.reserved && cap.remaining > 0
  }
  const head = async (records) => (await readPlan(records, { history: 1 }).catch(() => null))?.head
  const taskID = z.string().regex(PLAN_TASK_ID, "Omit IDs for all unassigned tasks. Keep every milestone and task title.").optional()
  const milestone = z.object({
    id: z.string().describe("Existing ID such as M2. Omit for new.").optional(),
    title: z.string().min(1).max(200).describe("Give new milestones a short title. Required for multiple tasks.").optional(),
    criteria: z.array(z.string()).describe("Criterion IDs like C1").optional(),
    status: z.enum([...MILESTONE_STATUSES]).optional(),
    tasks: z.array(z.object({ title: z.string().min(1).max(200), agent: z.string().optional(), task_id: taskID, taskID,
      paths: z.array(z.string()).describe("Edit paths for parallel work").optional(),
      after: z.array(z.string()).describe("Prior milestones to finish").optional() })).describe("Omit task IDs until assigned.").optional(),
  })
  return hooks({
    tools: {
      workflow_plan_set: tool({ description: "Plan milestones with criteria, tasks, paths and dependencies. Mark current work active. Keep draft IDs. Approve with sign_off, then workflow_plan_revise.",
        args: { milestones: z.array(milestone).describe("Omit only to sign unchanged draft by version.").optional(), sign_off: z.boolean(),
          expected_version: z.number().int().min(0).describe("From workflow_plan_status. Omit for first plan.").optional() },
        async execute(args, context) {
          const by = lead(context)
          const records = await store()
          const before = await head(records)
          const plan = await setPlan(records, { by, expected: args.expected_version, milestones: args.milestones, signOff: args.sign_off, ledger: await ledger() })
          const result = await shown(plan, before)
          if (options.team && result.state.current && plan.milestones.some((item) => item.status === "planned" || item.status === "active")
            && await firstBuild(records, context).catch(() => false))
            result.next = "For implementation beyond a small edit, use workflow_task_start. Commit shared inputs you create before dispatch. Each coder gets a fixed snapshot. For a goal, pass the matching criterion ID as serves. Start independent tasks together, one owner per file. Test integration after merge."
          if (result.next && plan.milestones.length > 1 && plan.milestones.every(item => !item.tasks.length))
            result.next += " No tasks are listed. Record independent work with narrow paths and prerequisites via workflow_plan_revise. Avoid assigning the whole source tree to the first coder when files can be split. Start independent tests alongside implementation."
          return JSON.stringify(result)
        } }),
      workflow_plan_revise: tool({ description: "Revise signed plan. Patch by ID, add without ID. Omitted milestones stay. Use remove to delete, list all survivors to reorder. Mark done here. Goal criteria stay fixed.",
        args: { expected_version: z.number().int().min(0), milestones: z.array(milestone).optional(),
          remove: z.array(z.string()).describe("Milestone ids to remove, e.g. [\"M3\"]").optional(),
          reason: z.string(), trigger: z.enum([...PLAN_TRIGGERS]).describe("What prompted the change").optional(), sign_off: z.boolean().optional() },
        async execute(args, context) {
          const by = lead(context)
          const records = await store()
          const before = await head(records)
          return JSON.stringify(await shown(await revisePlan(records, { by, expected: args.expected_version, milestones: args.milestones ?? [],
            remove: args.remove ?? [], reason: args.reason, trigger: args.trigger ?? "main", signOff: args.sign_off === true, ledger: await ledger() }), before))
        } }),
      workflow_plan_status: tool({ description: "Show plan, sign-off validity, recent revisions, reasons and unresolved or unacknowledged council objections with evidence.",
        args: {},
        async execute(_args, context) {
          lead(context)
          const records = await existingStore(options.workspace)
          const plan = records ? await readPlan(records) : null
          const objections = records ? (await listObjections(records, { listed: true })).map((item) => ({ id: item.id, member: item.member, severity: item.severity,
            text: item.text, evidence: item.evidence, status: item.status, response: item.response ?? null })) : []
          if (!plan) return JSON.stringify({ plan: null, state: planState(null), objections })
          return JSON.stringify({ plan: plan.head, state: planState(plan.head, await ledger()),
            revisions: plan.history.map((item) => ({ version: item.number, kind: item.kind, at: new Date(item.at).toISOString(),
              ...item.change ? { change: item.change, reason: item.reason, trigger: item.trigger } : {} })), objections })
        } }),
      workflow_plan_complete: tool({ description: "Declare the signed-off plan complete once every milestone is done or dropped, with a summary of what was delivered. Use it only after the work is merged and verified.",
        args: { expected_version: z.number().int().min(0), summary: z.string() },
        async execute(args, context) {
          const by = lead(context)
          const records = await store()
          const before = await head(records)
          return JSON.stringify(await shown(await completePlan(records, { by, expected: args.expected_version, summary: args.summary, ledger: await ledger() }), before))
        } }),
      ...objections ? { workflow_objection_resolve: tool({ description: "Answer a council objection: fixed (say what changed) or overruled (say why it does not apply). Overruled objections stay visible to the user; one you overruled can still be marked fixed later.",
        args: { id: z.string(), action: z.enum(["fixed", "overruled"]), reason: z.string() },
        async execute(args, context) {
          const by = lead(context)
          return JSON.stringify(await resolveObjection(await store(), args.id, { action: args.action, reason: args.reason, by }))
        } }) } : {},
    },
    admit: async (turn, message) => {
      if (!leads.includes(turn.agent) || message.role !== "user") return
      // A store that cannot be read must not pass for an empty one; the digest never blocks main's message.
      const text = await digest(options.workspace, turn.sessionID).catch(() => UNAVAILABLE)
      // Only a changed digest is attached again; main keeps the last one in its history. A section
      // that could not be read is said every time.
      if (text && !text.includes("unavailable") && digests.get(turn.sessionID) === text) return
      digests.delete(turn.sessionID)
      digests.set(turn.sessionID, text)
      if (digests.size > 64) digests.delete(digests.keys().next().value)
      if (text) message.addText(text)
    },
  })
}

// Each section degrades on its own: an unreadable goal ledger or a damaged record leaves a short
// note in its place instead of dropping the whole digest. The note names a fixed category only,
// because an error's message or cause can quote the stored bytes it failed on.
async function digest(workspace, sessionID) {
  const store = await existingStore(workspace)
  if (!store) return ""
  // A council member forked from main runs as main's agent; its turns are not main's.
  if (await store.isCouncil(sessionID)) return ""
  const sections = await Promise.all([
    readPlan(store, { history: 1 }).then(async (plan) => {
      if (!plan) return ""
      const ledger = await loadGoal(workspace).catch(() => undefined)
      return ledger ? planDigest(plan.head, planState(plan.head, ledger)) : "[Plan unavailable: goal ledger unreadable]"
    }).catch((error) => `[Plan unavailable: ${failure(error, "plan")}]`),
    listObjections(store, { listed: true }).then((listed) => {
      const open = listed.filter((item) => item.status === "open")
      return open.length ? `Open objections (${open.length}): ${open.slice(0, 3).map(objectionLine).join(" · ")}${open.length > 3 ? ` (+${open.length - 3} more)` : ""}. Fix or overrule each with workflow_objection_resolve.` : ""
    }).catch((error) => `[Objections unavailable: ${failure(error, "objection")}]`),
    listConsultations(store).then((records) => {
      // Side questions are the user's own and never reach main.
      const mine = records.filter((record) => checkedConsultation(record).owner === sessionID && record.kind !== "btw")
      const lines = [...mine.filter((record) => ["reported", "failed"].includes(record.phase) && record.read !== true).map(endedLine),
        ...mine.filter((record) => Object.hasOwn(ACTIVE, record.phase)).map((record) => `Council ${record.id} ${ACTIVE[record.phase]}, ${record.members.length} member${record.members.length === 1 ? "" : "s"}`)]
      return lines.length <= 3 ? lines.join("\n") : [...lines.slice(0, 2), `${lines[2]} (+${lines.length - 3} more)`].join("\n")
    }).catch((error) => `[Council unavailable: ${failure(error, "council")}]`),
  ])
  const text = sections.filter(Boolean).join("\n")
  const truncated = "… (truncated; workflow_plan_status lists the plan and every objection)"
  return text.length <= 1200 ? text : `${text.slice(0, 1200 - truncated.length)}${truncated}`
}

function endedLine(record) {
  const what = `${record.origin === "completion" ? "Completion check" : "Council"} ${record.id}`
  if (record.phase === "failed") return `${what} could not run — workflow_council_result ${record.id}`
  const counts = VERDICTS.filter((verdict) => record.result.agreement[verdict]).map((verdict) => `${record.result.agreement[verdict]} ${verdict}`).join(", ")
  return `${what} reported: ${counts || "no verdicts"} — workflow_council_result ${record.id}`
}

// Only checked fields reach the digest (the id, a known phase, counts), never free text a
// damaged record could hold.
function checkedConsultation(record) {
  const agreement = record.result?.agreement
  if (!/^(council|btw)-[a-f0-9]{8}$/.test(record.id) || typeof record.owner !== "string" || !PHASES.includes(record.phase) || !Array.isArray(record.members)
    || record.phase === "reported" && (!agreement || typeof agreement !== "object" || VERDICTS.some((verdict) => agreement[verdict] !== undefined && !Number.isSafeInteger(agreement[verdict]))))
    throw new Error("Damaged council record in the digest")
  return record
}

function failure(error, kind) {
  if (/^(Damaged \w+|Corrupt JSON team|Invalid team) record /.test(String(error?.message))) return `damaged ${kind} record`
  if (typeof error?.syscall === "string") return `${kind} records unreadable`
  return "unknown failure"
}

// Reads only: a workspace that never used plans or the council has no team state to create. Only a
// missing manifest means that; any other failure to reach it is a broken store, not an empty one.
async function existingStore(workspace) {
  const missing = await access(path.join(workspace, ".nurel", "team", "manifest.json"))
    .then(() => false, (error) => { if (error.code === "ENOENT") return true; throw error })
  return missing ? null : teamStore(workspace, { initialize: false })
}
