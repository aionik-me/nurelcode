import { listShots, readShotMotion } from "./screenshots.js"
import { MOTION_SPEC_BYTES, motionPointer, readMotionSpec, SETTINGS_FILE } from "./test-tiers.js"

// What a reviewer reads about motion (design/motion-evidence.md §5.1, §12, §14): the motion shots of
// the task under review, each checked on read, so a broken record shows as unknown, never as a pass;
// and the motion spec's acceptance changes from the base, each side's spec being the one its own
// .nurel/testing.json motion names, so moving that pointer or turning motion off shows too.
// The note comes only with a review that has either, so it costs other reviews nothing.

const SHOTS = 4
// Changes that accept more than the base did, or change what a verdict means.
const ACCEPTANCE = ["removed", "weakened", "changed"]
const GUIDE = "Judge motion from the verdicts, which rest on the whole recorded trace, and from frames, which show what numbers cannot. An unknown verdict is no pass, and a malformed motion record is unknown. A spec change that removes or weakens an expectation needs a reason from the task's criteria; without one it is a finding."

/**
 * The motion note for the reviewer of `review`: its task's motion shots (newest first, each with
 * readShotMotion's verdicts or its malformed line) and the motion spec's acceptance changes from the
 * base to the candidate (src/motion.js specChanges). Each side's spec is the one that side's
 * .nurel/testing.json motion names, so a candidate that moves the pointer or turns motion off shows
 * that as an acceptance change too. Undefined when the review has neither.
 */
export async function reviewMotion(workspace, review) {
  if (!review?.taskID) return
  const shots = (await listShots(workspace).catch(() => [])).filter((shot) => shot.task?.id === review.taskID && shot.trace !== undefined).slice(0, SHOTS)
  const lines = await Promise.all(shots.map(async (shot) => shotLine(shot, await readShotMotion(workspace, shot))))
  const spec = await specNote(workspace, review)
  if (!lines.length && !spec) return
  return [...lines.length ? ["Motion shots of this task, the newest first, checked when read; cite one a finding rests on as screens: <id>.", ...lines] : [], ...spec ?? [], GUIDE].join("\n")
}

function shotLine(shot, read) {
  if (!read.ok) return `- screens: ${shot.id}: ${read.line}`
  const verdicts = read.verdicts.slice(0, 16).map((verdict) => `${verdict.id} ${verdict.result}${verdict.reason ? ` (${verdict.reason})` : ""}`).join(", ")
  return `- screens: ${shot.id}: motion ${read.overall}${read.rejudged ? ", re-judged from its raw trace" : ""}${verdicts ? `: ${verdicts}` : ""}`
}

// The spec each side's pointer names, at that side's commit, each validated, and what the candidate
// changes: where the pointer moved, and the changes between the two specs it resolves to.
async function specNote(workspace, review) {
  const base = review.base?.commit
  const head = review.candidate?.commit
  if (typeof base !== "string" || typeof head !== "string") return
  const { specChanges } = await import("./motion.js")
  // Each side's own testing.json names its spec; one that holds none uses the workspace's (src/test-tiers.js motionPointer).
  const pointerAt = (commit) => motionPointer(workspace, { workspace, commit })
  // Each side's spec at its commit, through the one reader (src/test-tiers.js readMotionSpec).
  const read = (commit, pointer) => pointer === null ? Promise.resolve({ absent: true }) : readMotionSpec(pointer, { workspace, commit }).then(forReview)
  const pointers = await Promise.all([pointerAt(base), pointerAt(head)])
  if (pointers[1].error) return [`The candidate's ${SETTINGS_FILE} is invalid, so the motion spec it names cannot be read: ${pointers[1].error}`]
  const was = pointers[0].error ? null : pointers[0].pointer
  const now = pointers[1].pointer
  if (was === null && now === null) return
  const before = await read(base, was)
  const after = await read(head, now)
  const moved = was === now ? [] : [was === null ? `The candidate names a motion spec in ${SETTINGS_FILE} (motion: ${now}), where the base named none.`
    : now === null ? `The candidate turns the motion check off: ${SETTINGS_FILE} motion named ${was} at the base and names none now. That is an acceptance change and needs a reason from the task's criteria.`
      : `The candidate moves the motion spec (${SETTINGS_FILE} motion) from ${was} to ${now}: an acceptance change. The spec it now names is compared with the base's.`]
  const compared = specLines({ before, after, was, now, specChanges })
  return moved.length || compared ? [...moved, ...compared ?? []] : undefined
}

// A spec read at a commit, as review compares it: { spec }, { absent } or { error }.
function forReview(read) {
  if (read.status === "ok") return { spec: read.spec }
  if (read.status === "absent") return { absent: true }
  if (read.status === "too-large") return { error: `it is over ${MOTION_SPEC_BYTES / 1024} KB` }
  if (read.status === "not-json") return { error: `it is not valid JSON: ${read.detail.slice(0, 200)}` }
  if (read.status === "invalid") return { error: read.errors.slice(0, 5).join("; ") }
  return { error: `it is not a file (${read.status})` }
}

function specLines({ before, after, was, now, specChanges }) {
  const ids = (spec) => spec.expectations.map((expectation) => expectation.id).join(", ") || "none"
  const removed = before.spec && `every expectation is removed (${ids(before.spec)}). Acceptance changes like this need a reason from the task's criteria.`
  if (after.error) return [`The candidate's motion spec ${now} is invalid, so no motion check can run on it: ${after.error}`]
  if (after.absent && now === null) return removed ? [`With the motion check off, ${removed}`] : undefined
  if (after.absent) return removed ? [`${was === now ? `The candidate deletes the motion spec ${now}` : `The candidate holds no motion spec at ${now}`}: ${removed}`] : undefined
  if (!before.spec) return [`The candidate ${before.error ? "replaces an invalid" : "adds"} motion spec ${now} with ${after.spec.expectations.length} expectations (${ids(after.spec)}): check that each is written from the task's criteria, not from what the code happens to do.`]
  const changes = specChanges(before.spec, after.spec)
  if (!changes.length) return
  const acceptance = changes.filter((change) => ACCEPTANCE.includes(change.change))
  const other = changes.filter((change) => !ACCEPTANCE.includes(change.change))
  return [`Acceptance changes in the motion spec${was === now ? ` ${now}, base to candidate` : `, ${was} at the base to ${now} at the candidate`}${acceptance.length ? "" : ": none removed or weakened"}:`,
    ...acceptance.slice(0, 24).map((change) => `- ${described(change)}`),
    ...acceptance.length > 24 ? [`- and ${acceptance.length - 24} more`] : [],
    ...other.length ? [`Also ${other.slice(0, 12).map(described).join("; ")}${other.length > 12 ? `; and ${other.length - 12} more` : ""}.`] : []]
}

function described(change) {
  const shown = (value) => value === undefined ? "unset" : JSON.stringify(value).slice(0, 80)
  return `${change.path}${change.field ? ` ${change.field}: ${shown(change.before)} → ${shown(change.after)}` : ""} (${change.change})`
}
