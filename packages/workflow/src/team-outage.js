import { alive } from "./lock.js"
import { waitingText } from "./gateway-outage.js"

// Report the running turn's frozen route. A roster edit affects new work and
// cannot tell main which model a submitted candidate is still waiting on.
export async function taskOutage(store, task) {
  const reviewID = ["waiting-review", "reviewing"].includes(task.state) && task.reviewID
  if (!reviewID && (task.phase !== "executing" || !["running", "fixing"].includes(task.state))) return null
  const record = await store.records("outages").read(`${reviewID || task.id}.json`)
  if (!record || (reviewID ? record.reviewID !== reviewID : record.taskID !== task.id) || !alive(record.pid, record.host)) return null
  const clip = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)
  const name = clip(record.name ?? record.model, 120)
  return { model: clip(record.model, 300), name, since: record.since, tries: record.tries, next: record.next, code: record.code ?? null,
    ...(record.kind === "unanswered" ? { kind: record.kind } : {}),
    text: waitingText(reviewID ? `reviewer · ${name}` : name, record.since, { kind: record.kind, code: record.code ?? undefined, engine: record.engine }) }
}
