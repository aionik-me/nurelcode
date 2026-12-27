import { recordDigest } from "./record-digest.js"
import path from "node:path"
import { DEPENDENCY_FOLDERS } from "./team-artifacts.js"
import { SECRET } from "./git-init.js"
import { commitIdentity } from "./git-identity.js"
import { sendMail } from "./team-mail.js"
import { runGit } from "./team-worktree.js"
import { checkoutOperation, localOverlap } from "./team-integrate.js"
import { RUNTIME } from "./engine/index.js"

// The main checkout as it holds up merges. A merge leaves the checkout's uncommitted work alone
// unless it touches the task's own paths (src/team-integrate.js); then only that task waits
// (outcome "dirty"), and nothing used to say so but its lastError: a one-line package.json edit
// kept approved work from merging for hours while main kept dispatching more. These helpers name
// the files, tell main once per blocked task, and give main a narrow way to commit its own change.

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const names = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
const RESERVED = new Set([".git", ".nurel", RUNTIME.projectFolder])
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"])
// Added lines that look like credentials: a private key, a cloud or service token, or a quoted
// secret assigned to a key, token or password field.
export const CREDENTIAL = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/, /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/, /\bgh[pousr]_[0-9A-Za-z]{30,}/,
  /\bxox[abprs]-[0-9A-Za-z-]{10,}/, /(?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i]

// Tracked changes against HEAD, staged or not, and the branch checked out. Untracked files never
// block a merge, so they are not listed. fingerprint names this exact state (branch, HEAD, paths
// and line counts): a notice is sent once per state, and a refused merge runs again once it changes.
export async function checkoutChanges(workspace) {
  // Main's edit and bash results ask this after every call, so the three reads run at once.
  const [branch, head, status] = await Promise.all([runGit(workspace, ["symbolic-ref", "-q", "--short", "HEAD"]).then(text, () => null),
    runGit(workspace, ["rev-parse", "--verify", "-q", "HEAD"]).then(text, () => null),
    // Never the index lock: a concurrent integration's read-tree would fail on it.
    runGit(workspace, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"])])
  const files = names(status).map((entry) => ({ code: entry.slice(0, 2), path: entry.slice(3) }))
  const diff = (args) => head && files.length ? runGit(workspace, ["--no-optional-locks", "diff", "HEAD", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", ...args]) : Buffer.alloc(0)
  const counts = await diff(["--numstat", "-z"])
  const stat = text(await diff(["--stat=100"])).split("\n").slice(-21).join("\n")
  return { branch, head, files, stat,
    fingerprint: recordDigest([branch, head, status.toString("utf8"), counts.toString("utf8")]) }
}

// The files, as a sentence can name them.
export function changedFiles(paths) {
  return paths.length <= 3 ? paths.join(", ") : `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more`
}

// Why a refused merge waits, as its queue record keeps it: kind "overlap" (uncommitted changes on
// the task's paths), "untracked" (a path the task adds is taken) or "other" (hidden index flags,
// unresolved conflicts, a stat-hidden edit), with the files and the checkout's state then.
export async function blockedBy(workspace, candidate) {
  const local = await localOverlap(workspace, candidate)
  const kind = local.overlap.length ? "overlap" : local.untracked.length ? "untracked" : "other"
  const files = kind === "overlap" ? local.overlap : local.untracked
  return { kind, files: files.slice(0, 20), count: files.length, fingerprint: (await checkoutChanges(workspace)).fingerprint }
}

// One urgent notice to main per blocked task and set of files, sent as the root's notice about
// that task. Its body depends only on its key, so a repeated refusal finds the receipt.
export async function notifyBlockedMerge(store, request) {
  const blocked = request.checkout
  if (!["overlap", "untracked"].includes(blocked?.kind) || !blocked.files?.length) return
  const task = await store.task(request.taskID)
  const files = changedFiles(blocked.files)
  const one = blocked.count === 1
  const key = recordDigest(["blocked-merge", task.coordinator.sessionID, task.id, request.candidate.commit, blocked.kind, blocked.files])
  // A path in the way may be one Git tracks under another spelling, on a disk that folds case: that
  // file is never main's to move or delete.
  const fold = (name) => name.normalize("NFC").toLowerCase()
  const tracked = blocked.kind === "untracked" ? new Map(names(await runGit(store.workspace, ["ls-files", "-z"])).map((name) => [fold(name), name])) : new Map()
  const spelled = blocked.files.filter((file) => tracked.has(fold(file)))
  if (spelled.length) {
    const body = `Automatic team notice: ${task.agent}'s task "${task.title}" (${task.id}) waits: it adds ${spelled[0]}, which this disk cannot tell apart from ${tracked.get(fold(spelled[0]))}, a file Git tracks: never move or delete it. Other tasks keep merging. The task cannot merge as it stands: ask for a fix round that keeps one spelling of that path, or cancel the task.`
    return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body }, { noticeTask: task.id, deliveryKey: key })
  }
  const body = blocked.kind === "overlap"
    ? `Automatic team notice: ${task.agent}'s task "${task.title}" (${task.id}) waits: ${files} ${one ? "has" : "have"} an uncommitted change in the main checkout, and the task changes ${one ? "it" : "them"} too. Other tasks keep merging. If you made the change, commit it with workflow_commit_main (files ${JSON.stringify(blocked.files)} and a message); the task is then rebased onto your commit, and its coder resolves any conflict. If the user made it, ask the user to commit, stash or revert it; never discard it yourself. The task merges by itself once ${one ? "the file no longer differs" : "the files no longer differ"}.`
    : `Automatic team notice: ${task.agent}'s task "${task.title}" (${task.id}) waits: it adds ${files}, which ${one ? "exists" : "exist"} untracked in the main checkout, and merging would overwrite ${one ? "it" : "them"}. Other tasks keep merging. If you created ${one ? "it" : "them"}, move or delete ${one ? "it" : "them"}; if the user did, ask the user. The task merges by itself once the ${one ? "path is" : "paths are"} free.`
  return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body }, { noticeTask: task.id, deliveryKey: key })
}

// What a main tool's result says when it left the main checkout dirty: right when main made the
// change is when it can still commit it in the same step.
export function uncommittedNote(checkout) {
  return `[Team] The main checkout now has uncommitted changes to ${changedFiles(checkout.files.map((file) => file.path))}. A task that changes the same files cannot merge while they stay. If you made them, commit them now with workflow_commit_main (files and a message), or revert them; if the user made them, ask the user. Larger changes belong in a coder's task.`
}

// Main's commit of its own change in the main checkout: only tracked files that differ from HEAD,
// named one by one, on the team's target branch, with their content as it is now (git commit
// --only leaves everything else staged or not as it was). Never a reserved or dependency path, a
// file that may hold credentials, a checkout mid-merge or mid-rebase, or a force of any kind.
// preview returns the diff instead. adding names new files NurelCode itself wrote there for main
// (workflow_asset_plan's manifest, src/assets.js): once every check of the checkout passes they are
// marked intent-to-add, so they commit like a tracked change; main's own new files never are.
export async function commitMain(workspace, { files, message, target, preview = false, adding = [] }) {
  if (typeof message !== "string" || !message.trim() || message.includes("\0")) throw new Error("Give the commit a message that says what the change is")
  if (!Array.isArray(files) || !files.length || files.length > 100) throw new Error("Name the files to commit (1 to 100 paths)")
  const checkout = await checkoutChanges(workspace)
  if (!checkout.branch) throw new Error("The main checkout is on a detached HEAD; nothing was committed. Check out the branch tasks merge into first")
  if (target && checkout.branch !== target) throw new Error(`The main checkout is on ${checkout.branch}, not the team's target branch ${target}; nothing was committed`)
  const operation = await checkoutOperation(workspace)
  if (operation) throw new Error(`A ${operation} is in progress in the main checkout; the user finishes or aborts it first. Nothing was committed`)
  if (checkout.files.some((file) => UNMERGED.has(file.code))) throw new Error("The main checkout has unresolved conflicts; the user resolves them first. Nothing was committed")
  if (adding.length) await runGit(workspace, ["--literal-pathspecs", "add", "--intent-to-add", "--", ...adding])
  const changed = new Set((adding.length ? await checkoutChanges(workspace) : checkout).files.map((file) => file.path))
  const wanted = [...new Set(files.map((file) => String(file).replaceAll("\\", "/").replace(/^\.\//, "")))]
  const unknown = wanted.filter((file) => !changed.has(file))
  if (unknown.length) {
    const planExample = JSON.stringify({ action: "add", text: `Commit the requested file ${unknown[0]}`, reason: `The user requested ${unknown[0]}.` })
    throw new Error(`Not a tracked file with uncommitted changes: ${unknown.join(", ")}. Changed tracked files: ${[...changed].join(", ") || "none"}. A new file reaches the project through a coder's task: do not retry workflow_commit_main for it; if the goal is met and the user asked for this file, first add it as a criterion with workflow_goal_plan (for example: ${planExample}), then start a coder task serving that criterion. Nothing was committed`)
  }
  const kept = wanted.filter((file) => RESERVED.has(file.split("/")[0].normalize("NFC").toLowerCase()) || file.split("/").some((part) => DEPENDENCY_FOLDERS.includes(part)))
  if (kept.length) throw new Error(`${kept.join(", ")} is runtime state or a dependency folder, which never goes into a commit. Nothing was committed`)
  const secrets = wanted.filter((file) => SECRET.test(path.posix.basename(file)))
  if (secrets.length) throw new Error(`${secrets.join(", ")} may hold credentials; the user commits it knowingly, if at all. Nothing was committed`)
  const diff = (await runGit(workspace, ["--literal-pathspecs", "diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--", ...wanted])).toString("utf8")
  // The file whose added line looks like a credential; the line itself is never repeated.
  const leaked = diff.split("\n").reduce((found, line) => found.hit ? found : line.startsWith("+++ b/") ? { file: line.slice(6) }
    : line.startsWith("+") && !line.startsWith("+++") && CREDENTIAL.some((pattern) => pattern.test(line)) ? { ...found, hit: true } : found, {})
  if (leaked.hit) throw new Error(`The change to ${leaked.file} adds what looks like a credential; the user decides whether it may be committed. Nothing was committed`)
  if (preview) return { preview: true, branch: checkout.branch, files: wanted, diff: diff.length > 12000 ? `${diff.slice(0, 12000)}\n… (${diff.length - 12000} more characters)` : diff }
  await runGit(workspace, [...await commitIdentity(workspace), "--literal-pathspecs", "commit", "-q", "--only", "-m", message.trim(), "--", ...wanted]).catch((error) => {
    throw new Error(`git commit refused, so nothing was committed: ${String(error.stderr ?? error.message).trim().slice(0, 800)}`)
  })
  const after = await checkoutChanges(workspace)
  return { committed: after.head, branch: checkout.branch, files: wanted, remaining: after.files.map((file) => file.path) }
}
