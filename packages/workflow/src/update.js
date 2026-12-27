import { spawn } from "node:child_process"
import { access, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"
import { runtimeText } from "./engine/index.js"
import { gitBinary } from "./git-binary.js"
import { withLock } from "./lock.js"

// NurelCode's in-place update, `nurelcode update` and /update in the UI. It works on the checkout
// NurelCode runs from (the repository holding bin/nurelcode and packages/workflow, never the user's
// project): refused with a reason and a next step unless that is a git checkout of its own, on main,
// without local changes and not diverged from origin/main; then a fetch of origin/main and its
// release tags, a fast-forward to the newest release (a nurelcode-v* tag) on origin/main, never to
// its untagged commits past it (`to` names another release), and the new version's own setup steps
// (its runtime pin and its launcher), run by the new code in a process of its own. A failed
// fast-forward changes nothing; a failed setup step moves the checkout back to the commit it was on
// (pinRuntime keeps the old runtime by itself).
//
// The contract between releases: an older release runs the new one's setup steps as
// `node packages/workflow/src/cli.js update --apply --json` in the checkout, which writes one JSON
// event per line (progress events, then { type: "result", ok, changes, error }) and exits 0 only
// when every step succeeded. Every later release keeps it.

// Commit subjects a summary lists before "and N more".
const SUMMARY = 10
// Local changes a refusal lists before "and N more".
const LISTED = 20
const DAY = 24 * 60 * 60 * 1000
const RELEASE_TAG = /^refs\/tags\/nurelcode-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const RELEASE_PREFIX = "nurelcode-v"
// The public source snapshot has no private parents. Never merge the two histories.
export const publicBase = "262765910b5293f7f08d8d05f1111e7e17ec5321"

// The checkout this NurelCode runs from. NURELCODE_UPDATE_CHECKOUT names another, which checks use
// for a scratch clone; it must still be a NurelCode checkout of its own.
export function updateRoot(env = process.env) {
  return path.resolve(env.NURELCODE_UPDATE_CHECKOUT || fileURLToPath(new URL("../../../", import.meta.url)))
}

/**
 * Updates the NurelCode checkout at `root` in place to the newest release on origin/main, or to the
 * release `to` names (nurelcode-vX.Y.Z or X.Y.Z), or with `check` only says whether an update
 * exists. `report(event)` hears { type: "plan", from, to, commits, more } before the fast-forward and
 * { type: "progress", text } while it works. Resolves to the result: { state, from, to, commits,
 * more, changes, ahead, past, unreleased, reason, next, files }, state being "current", "available", "updated",
 * "refused" (nothing was tried: reason and next say why and what to do) or "failed" (a step failed
 * and the checkout is as it was). from and to are { version, commit }, to also { tag }; past, for a
 * checkout already beyond the release, { tag, commits }. `interactive`: a person is at this terminal,
 * so git may ask them (an ssh passphrase); otherwise a fetch that would ask fails.
 */
export async function updateNurelCode({ root = updateRoot(), check = false, to, report = () => {}, interactive = false, fetchTimeoutMs = 60000 } = {}) {
  const foreign = await ownCheckout(root)
  if (foreign) return foreign
  await mkdir(path.join(root, ".nurel"), { recursive: true })
  return withLock(path.join(root, ".nurel", "update.lock"), () => updateLocked(root, { check, to, report, interactive, fetchTimeoutMs }),
    { timeoutMs: 2000, operation: "nurelcode update" })
    .catch((error) => {
      if (error.code !== "NUREL_LOCK_TIMEOUT") throw error
      return refused(`another NurelCode update is running in this checkout${error.heldBy ? ` (its lock is held by ${error.heldBy})` : ""}`, "Wait for it to finish (/update in a running NurelCode shows it), then run nurelcode update again.")
    })
}

async function updateLocked(root, { check, to: wanted, report, interactive, fetchTimeoutMs }) {
  const unready = await readyToUpdate(root)
  if (unready) return unready
  const unfetched = await fetchMain(root, { interactive, timeoutMs: fetchTimeoutMs })
  if (unfetched) return unfetched
  const head = (await git(root, ["rev-parse", "HEAD"])).trim()
  const upstream = await git(root, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"]).then((out) => out.trim(), () => undefined)
  const from = { version: await versionAt(root, head), commit: head }
  if (!upstream) return refused("origin has no main branch to update from", `Check the remote with git -C ${root} remote -v; NurelCode releases are on the main branch.`)
  if (head !== upstream && !await ancestor(root, head, upstream)) {
    if (await ancestor(root, upstream, head)) return { state: "current", from, ahead: await count(root, `${upstream}..${head}`) }
    if (await ancestor(root, publicBase, upstream) && !await ancestor(root, publicBase, head))
      return switchHistory(root, from, upstream, { wanted, check, report })
    return diverged(root, head, upstream)
  }
  const release = await releaseOnMain(root, upstream, wanted)
  if (release.state) return release
  const unreleased = !wanted && upstream !== release.commit ? { unreleased: await count(root, `${release.commit}..${upstream}`) } : {}
  if (head === release.commit) return { state: "current", from, ...unreleased }
  // Untagged commits on main past the release are never a reason to move: the checkout stays.
  if (!await ancestor(root, head, release.commit)) return { state: "current", from, past: { tag: release.tag, commits: await count(root, `${release.commit}..${head}`), named: wanted !== undefined } }
  const to = { version: await versionAt(root, release.commit), commit: release.commit, tag: release.tag }
  const plan = { from, to, ...unreleased, ...await commitsBetween(root, head, release.commit) }
  const node = await nodeProblem(root, release.commit, to.version)
  if (node) return refused(node, `Install a newer Node.js (./install in ${root} offers it through nvm), then run nurelcode update again.`)
  if (check) return { state: "available", ...plan }
  report({ type: "plan", ...plan })
  report({ type: "progress", text: `Fast-forwarding the checkout to ${to.version}…` })
  // The release's commit, not a ref: a fetch meanwhile cannot slip in commits nobody was shown. The
  // checkout's own git hooks (core.hooksPath, a post-merge hook) do not run: the update is NurelCode's.
  const merged = await git(root, ["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", "--quiet", release.commit]).then(() => undefined, (error) => error)
  if (merged) return failed(plan, `git could not fast-forward the checkout:\n${gitMessage(merged)}`,
    `The checkout is as it was. Fix what git says (files it names that are not part of NurelCode can be moved out of ${root}), then run nurelcode update again.`)
  const applied = await applyNewVersion(root, report)
  if (applied.ok) return { state: "updated", ...plan, changes: applied.changes ?? [], restart: await stillRunning(from) }
  // Only this update's own fast-forward is undone: --keep refuses to touch any local change.
  const back = await git(root, ["reset", "--quiet", "--keep", head]).then(() => undefined, (error) => error)
  if (back) return failed(plan, `${applied.error}; the checkout could not be moved back to ${from.version}: ${gitMessage(back)}`,
    `Move it back with git -C ${root} reset --keep ${head.slice(0, 12)}, or fix the cause and run ./setup.sh to finish the update.`)
  return failed(plan, `${applied.error}. NurelCode stays at ${from.version}, with the runtime it had.`, "Fix that, then run nurelcode update again.")
}

/**
 * The new version's setup steps, run by its own code (`nurelcode update --apply`, after the
 * fast-forward): each launcher of this checkout's NurelCode is rewritten when what setup writes has
 * changed, then the private runtime is brought to the version this code pins (pinRuntime, which
 * keeps the old one when that fails). A failed runtime step puts the launchers back and rejects.
 * Last, the runtime's own state and config folders are readied as a launch readies them
 * (src/runtime-folders.js): an update from a release before them brings the UI settings and themes
 * along there; one that cannot is left to the next launch, never failing the update. Nothing asks a
 * question: model servers and the like stay as setup left them. Resolves to { changes }, a line for
 * each thing changed.
 */
export async function applyUpdate({ root = updateRoot(), report = () => {}, npm, home, searchPath } = {}) {
  const { pinRuntime, privateBinary, readRuntimeVersion } = await import("./runtime.js")
  const { findLaunchers, refreshedLauncher, writeLauncher } = await import("./shortcut.js")
  const folder = path.join(root, ".nurel", "runtime")
  const own = (file) => path.resolve(file).startsWith(`${folder}${path.sep}`)
  const launchers = await findLaunchers(path.join(root, "packages", "workflow", "src", "entry.js"), { home, searchPath })
  const rewrites = (await Promise.all(launchers.map(async (launcher) => ({ launcher,
    content: await refreshedLauncher(launcher, { runtime: (named) => own(named) ? privateBinary(folder) : named }) }))))
    .filter((rewrite) => rewrite.content !== rewrite.launcher.text)
  const written = []
  const restore = () => Promise.all(written.map((launcher) => writeFile(launcher.file, launcher.text, { mode: 0o755 }).catch(() => {})))
  for (const rewrite of rewrites) {
    const wrote = await writeLauncher(rewrite.launcher.file, rewrite.content).then(() => undefined, (error) => error)
    if (wrote) {
      await restore()
      throw new Error(`the launcher ${rewrite.launcher.file} could not be rewritten: ${wrote.message}`)
    }
    written.push(rewrite.launcher)
  }
  const before = await readRuntimeVersion(privateBinary(folder)).catch(() => undefined)
  const folders = async (modules) => {
    const { describeBrought, prepareRuntimeFolders } = await import("./runtime-folders.js")
    const brought = await prepareRuntimeFolders(home ? { ...process.env, HOME: home } : process.env, modules).catch(() => ({ settings: 0, themes: 0 }))
    return [describeBrought(brought)].filter(Boolean)
  }
  // A launcher naming a runtime of the user's own (setup --runtime) keeps it, as setup does.
  const theirs = launchers.find((launcher) => !own(launcher.runtime))
  if (before === undefined && theirs) return { changes: [...written.map((launcher) => `Launcher ${launcher.file} rewritten`), `Runtime ${theirs.runtime} is your own and stays as it is`, ...await folders(undefined)] }
  const pinned = await pinRuntime({ folder, npm, log: (text) => report({ type: "progress", text }) }).then(() => undefined, (error) => error)
  if (pinned) {
    await restore()
    throw new Error(`the runtime could not be brought to the version this release pins (${pinned.message})`)
  }
  const after = await readRuntimeVersion(privateBinary(folder)).catch(() => undefined)
  const { pluginModules } = await import("./engine/index.js")
  return { changes: [...written.map((launcher) => `Launcher ${launcher.file} rewritten`),
    ...before === after ? [] : [before ? `Runtime ${before} → ${after}` : `Runtime ${after} installed`],
    ...await folders(await pluginModules([path.join(folder, "node_modules")], after).catch(() => undefined))] }
}

/**
 * The newest NurelCode release newer than the checkout's own version, { version, label } (label:
 * "beta.90" beside 0.7.0-beta.89), or undefined. origin's release tags are read at most once a day
 * with `git ls-remote` (never a fetch: nothing in the checkout changes) under a short time limit, and
 * the answer is kept in .nurel/update-check.json. Offline, or anything else that fails, leaves the
 * last answer and tells nothing.
 */
export async function availableRelease({ root = updateRoot(), now = Date.now(), timeoutMs = 15000 } = {}) {
  if (await ownCheckout(root)) return undefined
  const current = await readFile(path.join(root, "package.json"), "utf8").then((text) => JSON.parse(text).version).catch(() => undefined)
  const file = path.join(root, ".nurel", "update-check.json")
  const cached = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  const fresh = Number.isFinite(cached?.checkedAt) && Math.abs(now - cached.checkedAt) < DAY
  // A look that failed (offline) is not one done: the last answer stands, and the next look asks again.
  const looked = fresh ? undefined : await latestRelease(root, timeoutMs).then((found) => ({ latest: found }), () => undefined)
  const latest = looked ? looked.latest : cached?.latest
  if (looked) {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(`${file}.${process.pid}`, `${JSON.stringify({ checkedAt: now, latest: latest ?? null })}\n`).then(() => rename(`${file}.${process.pid}`, file)).catch(() => {})
  }
  if (typeof latest !== "string" || !current || compareVersions(latest, current) <= 0) return undefined
  return { version: latest, label: releaseLabel(latest, current) }
}

/**
 * This NurelCode's build: { version, commit }, the commit undefined outside a git checkout. A host
 * records it so a later attach can load the matching terminal UI (src/host.js attachHost).
 */
export async function nurelcodeBuild(root = fileURLToPath(new URL("../../../", import.meta.url))) {
  const [manifest, commit] = await Promise.all([readFile(path.join(root, "packages", "workflow", "package.json"), "utf8").then(JSON.parse),
    git(root, ["rev-parse", "HEAD"], { timeoutMs: 5000 }).then((out) => out.trim(), () => undefined)])
  return { version: manifest.version, ...commit ? { commit } : {} }
}

// Restore only a tagged ancestor of this installation. The host record selects no path,
// repository or arbitrary revision. Each UI owns its copy until its last lazy import.
// A private index and work tree leave even a concurrent update's index and files alone.
export async function hostReleasePlugin(build, directory, root = updateRoot({})) {
  const ref = `refs/tags/${RELEASE_PREFIX}${build.version}`
  if (!RELEASE_TAG.test(ref) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(build.commit)) throw new Error("Missing release identity")
  if (await ownCheckout(root)) throw new Error("No installed NurelCode checkout")
  const source = path.join(directory, "release")
  const options = { index: path.join(directory, "release.index"), timeoutMs: 10000 }
  const local = (args) => git(root, ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], options)
  if ((await local(["rev-parse", "--verify", `${ref}^{commit}`])).trim() !== build.commit) throw new Error("Release tag does not match the host")
  await local(["merge-base", "--is-ancestor", build.commit, "HEAD"])
  await mkdir(source, { mode: 0o700 })
  await local([`--work-tree=${source}`, "restore", `--source=${build.commit}`, "--worktree", "--",
    "package.json", "bin/nurelcode", "packages/workflow", ":(exclude)packages/workflow/test"])
  const workflow = path.join(source, "packages", "workflow")
  const plugin = path.join(workflow, "src/tui.jsx")
  if (JSON.parse(await readFile(path.join(workflow, "package.json"), "utf8")).version !== build.version) throw new Error("Release version does not match the host")
  await access(plugin)
  return pathToFileURL(plugin).href
}

/**
 * What still runs the code from before an update (`from`, its build), one line each with how to
 * restart it: a process keeps the modules it loaded but loads any other from the new files, and a
 * host's UIs would attach to its old server plugins. This home's (`env`'s) running hosts, and the
 * Mac companion listening on its fixed socket (nurelcode companion install restarts its LaunchAgent).
 */
export async function stillRunning(from, env = process.env) {
  const [{ runningHosts }, { rendezvousFolder }, net] = await Promise.all([import("./host.js"), import("./folders.js"), import("node:net")])
  const hosts = await runningHosts(env).catch(() => [])
  const companion = await new Promise((resolve) => {
    const probe = net.connect(path.join(rendezvousFolder(env), "mac-companion", "companion.sock"))
    const done = (listens) => {
      probe.destroy()
      resolve(listens)
    }
    probe.once("connect", () => done(true))
    probe.once("error", () => done(false))
    probe.setTimeout(1000, () => done(false))
  })
  return [...hosts.map((record) => `NurelCode's host for ${record.workspace} still runs NurelCode ${record.nurelcode?.version ?? `from before ${from.version}`}. Reconnect normally to keep working. Use /restart after the agents finish to switch this host to the new version`),
    ...companion ? [`Your Mac's companion still runs NurelCode from before this update: nurelcode companion install restarts it`] : []]
}

/**
 * What a result says, line by line, for the terminal and the UI: the versions, what changed or why
 * nothing did, and the next step; for an update's plan ({ state: "updating", ...plan }), what it
 * brings. `summary`: list the commits too (an update shows them before it starts, so its report
 * need not repeat them).
 */
export function updateLines(result, { summary = true } = {}) {
  const versions = result.to ? `${version(result.from)} → ${version(result.to)}` : ""
  const commits = summary && result.commits?.length ? [...result.commits.map((subject) => `  ${subject}`), ...result.more ? [`  and ${result.more} more`] : []] : []
  const pending = result.unreleased ? [`origin/main has ${result.unreleased} unreleased commit${result.unreleased === 1 ? "" : "s"} beyond this release. Updates install tagged releases only.`] : []
  if (result.state === "current") return [`NurelCode ${version(result.from)} is already up to date${result.unreleased ? " with the latest release" : ""}.`, ...pending,
    ...result.ahead ? [`Its main also has ${result.ahead} commit${result.ahead === 1 ? "" : "s"} of its own that origin/main does not have.`] : [],
    ...result.past ? [`It is ${result.past.commits} commit${result.past.commits === 1 ? "" : "s"} past ${result.past.tag}, ${result.past.named ? "the release asked for" : "the newest release on origin/main"}; an update never moves it back.`] : []]
  if (result.state === "updating") return [`Updating NurelCode ${versions}:`, ...commits]
  if (result.state === "available") return [`NurelCode ${versions} is available:`, ...commits, ...pending, "Run nurelcode update, or /update in NurelCode, to update."]
  if (result.state === "updated") return [`Updated NurelCode ${versions}.`, ...commits, ...result.changes.map((change) => `${change}.`), ...pending, ...(result.restart ?? []).map((line) => `${line}.`)]
  if (result.state === "refused") return [`NurelCode cannot update: ${result.reason}.`, ...result.files?.length ? [...result.files.slice(0, LISTED).map((file) => `  ${file}`),
    ...result.files.length > LISTED ? [`  and ${result.files.length - LISTED} more`] : []] : [], result.next]
  return [result.to ? `The update to ${version(result.to)} failed: ${result.reason}` : `NurelCode did not update: ${result.reason}`, result.next]
}

// Semantic version order, prerelease included: 0.7.0-beta.89 < 0.7.0-beta.90 < 0.7.0 < 0.7.1.
export function compareVersions(a, b) {
  const parse = (value) => {
    const [core, pre] = value.replace(/^v/, "").split(/-(.*)/s)
    return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] }
  }
  const [left, right] = [parse(a), parse(b)]
  const cores = Array.from({ length: Math.max(left.core.length, right.core.length) }, (_, index) => (left.core[index] ?? 0) - (right.core[index] ?? 0))
  const core = cores.find((difference) => difference !== 0)
  if (core) return Math.sign(core)
  // A release ranks above its prereleases.
  if (!left.pre.length || !right.pre.length) return Math.sign(right.pre.length - left.pre.length)
  const identifier = (x, y) => /^\d+$/.test(x) && /^\d+$/.test(y) ? Math.sign(Number(x) - Number(y)) : /^\d+$/.test(x) !== /^\d+$/.test(y) ? (/^\d+$/.test(x) ? -1 : 1) : x < y ? -1 : x > y ? 1 : 0
  const pre = Array.from({ length: Math.min(left.pre.length, right.pre.length) }, (_, index) => identifier(left.pre[index], right.pre[index])).find((difference) => difference !== 0)
  return pre ?? Math.sign(left.pre.length - right.pre.length)
}

// A release as the UI names it beside the running one: its prerelease alone when only that differs.
function releaseLabel(latest, current) {
  const [core, pre] = latest.split(/-(.*)/s)
  return pre && current.split("-")[0] === core ? pre : latest
}

// A version as a result shows it, with its commit: a checkout between releases shows the version of the last.
function version(side) {
  return `${side.version} (${side.commit.slice(0, 7)})`
}

// A refusal unless `root` is a NurelCode checkout and a git repository of its own: one inside
// another repository (a copy in a user's project) is never touched.
async function ownCheckout(root) {
  const marks = await Promise.all(["bin/nurelcode", "package.json", "packages/workflow/package.json"].map((file) => access(path.join(root, file)).then(() => true, () => false)))
  if (!marks.every(Boolean)) return refused(`${root} is not a NurelCode checkout (bin/nurelcode and packages/workflow are not there)`,
    "Run nurelcode update with the nurelcode command setup installed, or bin/nurelcode in your NurelCode clone.")
  const top = await git(root, ["rev-parse", "--show-toplevel"]).then((out) => out.trim(), (error) => error)
  const reinstall = `Clone the NurelCode repository with git, copy ${path.join(root, ".nurel", "workflow.json")} into the clone's .nurel folder, and run ./install there; nurelcode update then keeps it current.`
  if (top instanceof Error && top.code === "ENOENT") return refused("git is not installed", "Install git (on macOS: xcode-select --install), then run nurelcode update again.")
  if (top instanceof Error && /not a git repository/i.test(gitMessage(top))) return refused(`NurelCode at ${root} is not a git checkout, so it cannot update itself`, reinstall)
  if (top instanceof Error) return refused(`git cannot read the checkout at ${root}: ${gitMessage(top)}`, "Fix what git says, then run nurelcode update again.")
  if (await realpath(top) !== await realpath(root)) return refused(`NurelCode at ${root} is not a git checkout of its own: it lies inside ${top}, which an update never touches`, reinstall)
}

// A refusal unless the checkout is on main without local changes and has origin to update from.
async function readyToUpdate(root) {
  const branch = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then((out) => out.trim(), () => undefined)
  if (branch !== "main") return refused(branch ? `the checkout is on the branch ${branch}, not main` : "the checkout is not on a branch (a detached HEAD), not on main",
    `Switch it back with git -C ${root} switch main, then run nurelcode update again.`)
  // Untracked files stay out of it: a fast-forward keeps them, and refuses before touching one it would overwrite.
  const files = (await git(root, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"])).split("\n").filter(Boolean)
  if (files.length) return { ...refused(`the checkout has ${files.length === 1 ? "a local change" : `${files.length} local changes`}, which an update never stashes, resets or discards`,
    `Keep them elsewhere yourself (git -C ${root} stash, or commit them on a branch of your own and switch back to main), then run nurelcode update again.`), files }
  const origin = await git(root, ["remote", "get-url", "origin"]).then(() => true, () => false)
  if (!origin) return refused("the checkout has no remote named origin to update from", `Add NurelCode's repository with git -C ${root} remote add origin URL, then run nurelcode update again.`)
}

async function fetchMain(root, { interactive, timeoutMs }) {
  const fetched = await git(root, ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", `+refs/tags/${RELEASE_PREFIX}*:refs/tags/${RELEASE_PREFIX}*`], { interactive, timeoutMs }).then(() => undefined, (error) => error)
  if (!fetched) return undefined
  return failed(undefined, fetched.timedOut ? `origin did not answer within ${Math.round(timeoutMs / 1000)} s` : `git could not fetch from origin:\n${gitMessage(fetched)}`,
    `Nothing changed. Check that this machine reaches NurelCode's repository (git -C ${root} fetch origin), then run nurelcode update again.`)
}

// The release an update moves to: { tag, commit } of the release `wanted` names, else of the newest
// one, among the release tags on origin/main (`upstream`); a refusal when there is none.
export async function releaseOnMain(root, upstream, wanted) {
  const tags = (await git(root, ["tag", "--merged", upstream, "--list", `${RELEASE_PREFIX}*`])).split("\n").map((tag) => tag.trim()).filter((tag) => RELEASE_TAG.test(`refs/tags/${tag}`))
  const tag = wanted === undefined ? tags.toSorted((a, b) => compareVersions(a.slice(RELEASE_PREFIX.length), b.slice(RELEASE_PREFIX.length))).at(-1)
    : tags.find((each) => each === (wanted.startsWith(RELEASE_PREFIX) ? wanted : `${RELEASE_PREFIX}${wanted}`))
  if (!tag && wanted !== undefined) return refused(`${wanted} is not a NurelCode release on origin/main`, `Name one of its release tags (git -C ${root} tag --merged origin/main --list '${RELEASE_PREFIX}*'), or run nurelcode update for the newest.`)
  if (!tag) return refused("origin/main has no NurelCode release yet (no nurelcode-v* tag)", "Wait for a release, then run nurelcode update again.")
  return { tag, commit: (await git(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])).trim() }
}

async function switchHistory(root, from, upstream, { wanted, check, report }) {
  const { installRelease, previousBase } = await import("./installation.js")
  const source = (await git(root, ["config", "--get", "remote.origin.url"])).trim()
  const tag = `refs/tags/${RELEASE_PREFIX}${from.version}`
  const original = RELEASE_TAG.test(tag) && await git(root, ["rev-parse", "--verify", `${tag}^{commit}`]).then((out) => out.trim(), () => undefined)
  const manual = "Keep this checkout. Install from a fresh clone of https://github.com/aionik-me/nurelcode with ./install."
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)aionik-me\/nurelcode(?:\.git)?\/?$/.test(source)
    || original !== from.commit || !await ancestor(root, previousBase, from.commit))
    return refused("only a tagged NurelCode installation from the official repository can switch release histories automatically", manual)
  const release = await releaseOnMain(root, upstream)
  if (release.state) return release
  const to = { ...release, version: await versionAt(root, release.commit) }
  if (wanted && wanted !== to.tag && wanted !== to.version)
    return refused("switching release histories requires the latest release", "Run nurelcode update without --to.")
  if (to.tag !== RELEASE_PREFIX + to.version || compareVersions(to.version, from.version) <= 0 || !await ancestor(root, publicBase, to.commit))
    return refused("no newer verified release on the public history", "Check again when a new release is tagged.")
  const node = await nodeProblem(root, to.commit, to.version)
  if (node) return refused(node, "Install a newer Node.js and run nurelcode update again.")
  const { findLaunchers } = await import("./shortcut.js")
  const launchers = await findLaunchers(path.join(root, "packages/workflow/src/entry.js"))
  if (!launchers.length) return refused("no managed launchers for this checkout", manual)
  const plan = { from, to, migration: true, more: 0, commits: [
    "Install the public release separately and keep the old checkout and settings.",
    ...launchers.map((item) => `Switch ${item.file}`),
  ] }
  if (check) return { state: "available", ...plan }
  report({ type: "plan", ...plan })
  report({ type: "progress", text: "Checking the new installation before switching launchers…" })
  return installRelease({ root, source, ancestor: publicBase, launchers, expected: to }).then(
    ({ target }) => ({ state: "updated", ...plan, changes: [`Switched launchers to ${target}`, "Finish active work, exit and reopen with nurelcode"] }),
    (error) => failed(plan, error.message, "Keep the previous checkout and retry nurelcode update after resolving the error."))
}

async function diverged(root, head, upstream) {
  const [own, theirs] = await Promise.all([count(root, `${upstream}..${head}`), count(root, `${head}..${upstream}`)])
  return refused(`main has diverged from origin/main: it has ${own} commit${own === 1 ? "" : "s"} of its own, and origin/main ${theirs} new one${theirs === 1 ? "" : "s"}`,
    `Replay your commits on the new main with git -C ${root} pull --rebase origin main, or keep them on a branch of their own and put main back to origin/main; then run nurelcode update again.`)
}

// The commits an update brings, newest first, merges left out: up to SUMMARY subjects and how many more.
async function commitsBetween(root, head, upstream) {
  const [total, log] = await Promise.all([count(root, `${head}..${upstream}`, "--no-merges"), git(root, ["log", "--no-merges", "--format=%s", `-n${SUMMARY}`, `${head}..${upstream}`])])
  const commits = log.split("\n").filter(Boolean)
  return { commits, more: Math.max(0, total - commits.length) }
}

// Why this Node.js cannot run the release at `commit`, from its packages' engines (">=22"); undefined when it can.
async function nodeProblem(root, commit, release) {
  const ranges = await Promise.all(["package.json", "packages/workflow/package.json"].map((file) => git(root, ["show", `${commit}:${file}`])
    .then((text) => JSON.parse(text).engines?.node).catch(() => undefined)))
  const needed = ranges.map((range) => typeof range === "string" ? range.match(/^>=\s*v?(\d+(?:\.\d+){0,2})$/)?.[1] : undefined).filter(Boolean)
  const missing = needed.find((minimum) => compareVersions(process.versions.node, minimum) < 0)
  return missing && `NurelCode ${release} needs Node.js ${missing} or newer, and this is Node.js ${process.versions.node}`
}

/**
 * Runs the new version's setup steps with its own code (the contract at the top of this module) and
 * resolves to its result, { ok, changes } or { ok: false, error }; its progress goes to `report`.
 */
function applyNewVersion(root, report) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "packages", "workflow", "src", "cli.js"), "update", "--apply", "--json"],
      { cwd: root, env: { ...process.env, NURELCODE_UPDATE_CHECKOUT: root }, stdio: ["ignore", "pipe", "pipe"] })
    const seen = { result: undefined, errors: [] }
    readEvents(child.stdout, (event) => {
      if (event.type === "progress" && typeof event.text === "string") report({ type: "progress", text: event.text })
      if (event.type === "result") seen.result = event
    })
    child.stderr.on("data", (chunk) => seen.errors.push(chunk))
    child.once("error", (error) => resolve({ ok: false, error: `the new version's setup did not start (${error.message})` }))
    child.once("close", (code, signal) => {
      if (code === 0 && seen.result?.ok === true) return resolve({ ok: true, changes: Array.isArray(seen.result.changes) ? seen.result.changes : [] })
      // Its last line of error output, which may come from the runtime, in NurelCode's words.
      const said = runtimeText(Buffer.concat(seen.errors).toString().trim().split("\n").at(-1))
      resolve({ ok: false, error: seen.result?.error ?? `the new version's setup ${signal ? `was stopped (${signal})` : `exited ${code}`}${said ? `: ${said}` : ""}` })
    })
  })
}

// The newest release on origin's main, as an update would move to; undefined when there is none.
// ls-remote names main's tip and each release tag's commit (TAG^{} for an annotated one). A tag main
// does not contain (one on a side branch) is no release; whether it does is known from the commits
// this checkout holds (nurelcode update fetches main and the tags), and one it does not hold yet counts.
async function latestRelease(root, timeoutMs) {
  const listed = await git(root, ["ls-remote", "origin", "refs/heads/main", "refs/tags/nurelcode-v*"], { timeoutMs })
  const refs = new Map(listed.split("\n").map((line) => line.split("\t")).filter((pair) => pair.length === 2).map((pair) => [pair[1], pair[0]]))
  const main = refs.get("refs/heads/main")
  if (!main) return undefined
  const releases = [...refs.keys()].flatMap((ref) => {
    const version = ref.match(RELEASE_TAG)?.[1]
    return version ? [{ version, commit: refs.get(`${ref}^{}`) ?? refs.get(ref) }] : []
  }).toSorted((a, b) => compareVersions(b.version, a.version))
  for (const release of releases) {
    // merge-base exits 1 for a commit main does not contain; another failure (a commit not held here) says nothing.
    if (release.commit === main || await git(root, ["merge-base", "--is-ancestor", release.commit, main]).then(() => true, (error) => error.code !== 1)) return release.version
  }
  return undefined
}

async function versionAt(root, commit) {
  return git(root, ["show", `${commit}:package.json`]).then((text) => JSON.parse(text).version ?? "unknown").catch(() => "unknown")
}

function ancestor(root, older, newer) {
  return git(root, ["merge-base", "--is-ancestor", older, newer]).then(() => true, () => false)
}

// Distances agree with git status. Only the subject list omits merge commits.
async function count(root, range, ...options) {
  return Number((await git(root, ["rev-list", "--count", ...options, range])).trim())
}

/**
 * git in `root`, resolving to its output. It sees no repository but the checkout (GIT_DIR and the
 * like are dropped) and, unless a person is at the terminal, can ask nothing: it runs without a
 * controlling terminal and with prompts off, so a fetch that would ask for a password fails instead
 * of waiting. Past `timeoutMs` it is stopped, with whatever it started (ssh), and rejects with
 * timedOut.
 */
function git(root, args, { timeoutMs = 30000, interactive = false, index } = {}) {
  // Only an update the user runs may ask for credentials: git asks GIT_ASKPASS (an editor's sign-in
  // box, say) even with terminal prompts off, so a background look never hands it on.
  const kept = interactive ? ["GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS"] : ["GIT_SSH", "GIT_SSH_COMMAND"]
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => (!key.startsWith("GIT_") || kept.includes(key)) && (interactive || key !== "SSH_ASKPASS")))
  if (index) Object.assign(env, { GIT_INDEX_FILE: index, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" })
  return new Promise((resolve, reject) => {
    // An empty core.askPass outranks the one configuration names; GCM_INTERACTIVE keeps the Git
    // Credential Manager's own window shut too.
    const child = spawn(gitBinary(), [...interactive ? [] : ["-c", "core.askPass="], "-C", root, ...args],
      { env: interactive ? env : { ...env, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" },
      stdio: ["ignore", "pipe", "pipe"], detached: !interactive })
    const out = []
    const err = []
    const state = { timedOut: false }
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    const timer = setTimeout(() => {
      state.timedOut = true
      // Detached, git leads a process group of its own, which goes with it.
      if (!interactive) return killGroup(child.pid)
      child.kill("SIGKILL")
    }, timeoutMs)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString()
      const stderr = Buffer.concat(err).toString()
      if (code === 0) return resolve(stdout)
      reject(Object.assign(new Error(`git ${args[0]} ${signal ? `was stopped (${signal})` : `exited ${code}`}`), { code, stdout, stderr, timedOut: state.timedOut }))
    })
  })
}

// process.kill throws for a group already gone (ESRCH), which then has nothing left to stop.
function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {}
}

function gitMessage(error) {
  return (error.stderr?.trim() || error.message).split("\n").filter(Boolean).slice(0, 12).join("\n")
}

// Calls onEvent with each event `stream` carries, a JSON object per line (update --json's output);
// any other line (a stray message) is not an event.
export function readEvents(stream, onEvent) {
  createInterface({ input: stream }).on("line", (line) => {
    const event = parseEvent(line)
    if (event && typeof event === "object" && typeof event.type === "string") onEvent(event)
  })
}

function parseEvent(line) {
  if (!line.startsWith("{")) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function refused(reason, next) {
  return { state: "refused", reason, next }
}

function failed(plan, reason, next) {
  return { state: "failed", ...plan, reason, next }
}
