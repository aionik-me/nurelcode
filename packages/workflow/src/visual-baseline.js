import { PROJECT_FILE } from "./plugins/godot/index.js"
// Approved journey frames belong to the user and the real checkout. A task,
// clone, generated preview or screenshot retention sweep cannot replace them.
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "./folders.js"
import { withLock } from "./lock.js"
import { decodePNG } from "./png.js"
import { recordDigest } from "./record-digest.js"
import { recordShot, saveFrames } from "./screenshots.js"
import { runGit } from "./team-worktree.js"
import { resolveServe } from "./test-tiers.js"

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const folder = (root, env) => path.join(nurelFolders(env).state, "visual-baselines", recordDigest(root))
const read = (dir, name) => readFile(path.join(dir, name), "utf8").then(JSON.parse).catch((error) => {
  if (error.code !== "ENOENT") throw error
})
async function save(dir, name, value) {
  const temporary = path.join(dir, randomUUID())
  await writeFile(temporary, Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600, flag: "wx" })
  await rename(temporary, path.join(dir, name))
}

// Keep the current approved frames and the latest inspectable proposal.
// Gallery retention is independent. Never touch another project's images.
async function prune(dir, approved, proposed) {
  const keep = new Set([...(approved ?? []), ...(proposed ?? [])].map((item) => item.hash + ".png"))
  for (const name of await readdir(dir)) {
    if (/^[a-f0-9]{64}\.png$/.test(name) && !keep.has(name)) await rm(path.join(dir, name), { force: true })
  }
}

export function visualRegion(value, width, height, label) {
  const { keep, region = [0, 0, width, height], tolerance = 0, maxChanged = 0 } = value ?? {}
  if (typeof keep !== "string" || !keep.trim() || keep.length > 300 ||
    !Array.isArray(region) || region.length !== 4 || !region.every(Number.isInteger) ||
    region[0] < 0 || region[1] < 0 || region[2] < 1 || region[3] < 1 ||
    region[0] + region[2] > width || region[1] + region[3] > height ||
    !Number.isInteger(tolerance) || tolerance < 0 || tolerance >= 255 ||
    !Number.isFinite(maxChanged) || maxChanged < 0 || maxChanged >= 1 ||
    Object.keys(value).some((key) => !["keep", "region", "tolerance", "maxChanged"].includes(key)))
    throw new Error(`${label} visual needs keep, an in-viewport region [x,y,width,height], tolerance 0–254 and maxChanged in [0,1).`)
  return { keep, region, tolerance, maxChanged }
}

// Exact bytes avoid even decoding. Otherwise compare the approved region
// only, including local changes too small to affect a whole-screen average.
export function compareRegion(before, after, rule, viewport) {
  const [x, y, w, h] = rule.region
  if (before.equals(after)) return { passed: true, changed: 0, pixels: w * h }
  const [a, b] = [before, after].map((bytes) => decodePNG(bytes, { maxPixels: 1920 * 1200 }))
  if ([a, b].some((frame) => frame.width !== viewport.width || frame.height !== viewport.height))
    throw new Error("Visual checkpoint viewport changed")
  let changed = 0, left = x + w, right = x, top = y + h, bottom = y
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
    const offset = (row * a.width + col) * 4
    if (Math.abs(a.data[offset] - b.data[offset]) <= rule.tolerance &&
      Math.abs(a.data[offset + 1] - b.data[offset + 1]) <= rule.tolerance &&
      Math.abs(a.data[offset + 2] - b.data[offset + 2]) <= rule.tolerance) continue
    changed++
    left = Math.min(left, col)
    right = Math.max(right, col)
    top = Math.min(top, row)
    bottom = Math.max(bottom, row)
  }
  return { passed: changed <= w * h * rule.maxChanged, changed, pixels: w * h,
    ...(changed ? { bounds: [left, top, right - left + 1, bottom - top + 1] } : {}) }
}

async function identity(root, plan, env) {
  const serve = await resolveServe(root, { env })
  if (serve.refusal) throw new Error(serve.refusal)
  const [head, dirty] = await Promise.all([runGit(root, ["rev-parse", "HEAD"]),
    runGit(root, ["status", "--porcelain", "--untracked-files=normal", "--", ".", ":(exclude).nurel"])])
  if (dirty.length) throw new Error("Visual verification needs a clean integrated checkout. Resolve local changes and rerun nurelcode testing play.")
  const commit = head.toString().trim()
  const files = plan.visualInputs ? await visualInputDigest(root, commit, plan.visualInputs) : commit
  const contract = recordDigest([plan.sha256, serve.staticIndex ? serve.source : serve.command, serve.listener])
  return { commit, contract, key: recordDigest([contract, files]) }
}

// Git silently omits unmatched paths. An untracked or misspelled dependency
// must never make two different builds look equivalent.
async function visualInputDigest(root, commit, inputs) {
  const tree = await runGit(root, ["--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", ...inputs, "package.json", "test/journey.json", PROJECT_FILE])
  const missing = new Set(inputs)
  for (const entry of tree.toString().split("\0")) {
    if (!missing.size) break
    const file = entry.slice(entry.indexOf("\t") + 1)
    missing.delete(file)
    for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) missing.delete(file.slice(0, i))
  }
  if (missing.size) throw new Error("No tracked files match visualInputs: " + [...missing].join(", ") + ". Correct the journey before reusing visual evidence.")
  return hash(tree)
}

async function active(dir) {
  const current = await read(dir, "active.json")
  if (current === undefined || current?.disabled === true) return
  if (current?.version !== 1 || !current.approved?.frames?.length || !current.approved.key)
    throw new Error("Damaged visual approval. Inspect the baseline before continuing.")
  return current
}

async function frame(dir, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid baseline image reference")
  const bytes = await readFile(path.join(dir, digest + ".png"))
  if (hash(bytes) !== digest) throw new Error("Approved image changed on disk")
  return bytes
}

export async function baselineStatus(workspace, env = process.env) {
  const root = await realpath(workspace)
  const dir = folder(root, env)
  const state = await active(dir)
  if (!state) return
  const { readJourney } = await import("./play-journey.js")
  const plan = await readJourney(root)
  if (!plan) throw new Error("The approved journey is missing")
  const now = await identity(root, plan, env)
  const check = state.last?.key === now.key ? state.last : undefined
  const passed = check?.passed === true && state.approved.contract === now.contract
  if (passed) for (const item of state.approved.frames) await frame(dir, item.hash)
  return { approved: state.approved.id, approvedCommit: state.approved.commit, commit: now.commit, passed, check,
    frames: state.approved.frames.map((item) => ({ step: item.index + 1, path: path.join(dir, item.hash + ".png") })),
    ...(passed ? {} : { hold: check?.summary ?? "Integrated visuals are unverified. Run nurelcode testing play on the merged checkout." }) }
}

export async function baselineDecision(workspace, id, env = process.env) {
  const root = await realpath(workspace)
  const dir = folder(root, env)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return withLock(path.join(dir, "session"), async () => {
    if (id === "clear") {
      await save(dir, "active.json", { disabled: true })
      await save(dir, "draft.json", null)
      await prune(dir)
      return "Visual baseline disabled."
    }
    const draft = await read(dir, "draft.json")
    if (!draft || !id || draft.id !== id) throw new Error("Choose the latest successful behavioral capture from nurelcode testing play.")
    const { readJourney } = await import("./play-journey.js")
    const plan = await readJourney(root)
    if (!plan || !draft.frames?.length || draft.frames.length !== plan.steps.filter((step) => step.visual).length ||
      (await identity(root, plan, env)).key !== draft.key) throw new Error("Stale capture. Run nurelcode testing play again.")
    for (const item of draft.frames) await frame(dir, item.hash)
    await save(dir, "active.json", { version: 1, approved: draft, last: { id, key: draft.key, passed: true, summary: "Approved by user." } })
    await prune(dir, draft.frames)
    return `Approved ${id} for ${draft.frames.length} visual checkpoints.`
  })
}

// Reuse the existing playthrough, including its input, readiness, asset and
// behavior checks. Serialise only this workspace's visual runs and approvals.
export async function integratedPlay(workspace, { env = process.env, automatic = false, commit, signal, idle } = {}) {
  const root = await realpath(workspace)
  const dir = folder(root, env)
  const state = await active(dir)
  if (automatic && (!state || idle && !await idle())) return
  const { playJourney, readJourney } = await import("./play-journey.js")
  const plan = await readJourney(root)
  if (!plan) throw new Error("No test/journey.json. Define launch and the first interaction before claiming the app works.")
  if (!plan.steps.some((step) => step.visual)) {
    if (state) throw new Error("Approved visual checkpoints are missing. Restore them or retire the baseline.")
    return playJourney({ directory: root, plan, env, signal })
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return withLock(path.join(dir, "session"), async () => {
    const current = await active(dir)
    if (automatic && !current) return
    const before = await identity(root, plan, env)
    if (commit && before.commit !== commit) return
    if (automatic && current.approved.contract !== before.contract)
      throw new Error("The journey or serve configuration changed. Inspect it and run nurelcode testing play.")
    if (automatic && current.last?.key === before.key) {
      if (current.last.passed) for (const item of current.approved.frames) await frame(dir, item.hash)
      return current.last
    }
    const pending = { ...before, passed: false, summary: "Visual check incomplete. Rerun nurelcode testing play." }
    if (current) await save(dir, "active.json", { ...current, last: pending })
    await save(dir, "draft.json", null)
    const captured = []
    const result = await playJourney({ directory: root, plan, env, signal, compare: async (run, id, failure) => {
      const checks = []
      if (!failure) for (const [index, step] of plan.steps.entries()) {
        if (!step.visual) continue
        const bytes = run.frames[index]
        const digest = hash(bytes)
        const elapsedMs = run.steps[index].elapsedMs
        // Reuse only numeric signals the project already chose to measure.
        // A budget is the journey's own range, never a machine-wide target.
        const metrics = Object.fromEntries(Object.keys(step.expect.state ?? {}).flatMap((key) => {
          const value = run.steps[index].observed?.state?.[key]
          return Number.isFinite(value) ? [[key, value]] : []
        }))
        captured.push({ index, hash: digest, elapsedMs, metrics })
        const prior = current?.approved.frames.find((item) => item.index === index)
        if (current && before.contract === current.approved.contract) {
          if (!prior) throw new Error("Missing approved checkpoint")
          const original = await frame(dir, prior.hash)
          const change = compareRegion(original, bytes, step.visual, plan)
          if (!change.passed) {
            const pair = await saveFrames(root, [original, bytes])
            await recordShot(root, pair.id, { source: "agent", title: `Visual difference · ${step.name}`,
              labels: ["Approved", "Integrated"], viewport: { width: plan.width, height: plan.height },
              description: `Approved ${current.approved.id}, then integrated ${id} at ${before.commit}. ${step.visual.keep}`,
              warning: `${change.changed} changed pixels at ${change.bounds.join(",")}.` })
            change.comparison = pair.id
          }
          checks.push({ name: step.name, ...step.visual, elapsedMs, previousMs: prior.elapsedMs,
            ...(Object.keys(metrics).length ? { metrics, previousMetrics: prior.metrics } : {}), ...change })
        }
        if (!automatic) await save(dir, digest + ".png", bytes)
      }
      const regressions = checks.filter((check) => !check.passed)
      const summary = failure ? `${failure.name} failed. ${failure.problem}` : !current ? "Preview only. Inspect the frames before approving this baseline."
        : current.approved.contract !== before.contract ? "Visual contract changed. Inspect the new frames before approval."
          : regressions.length ? regressions.map((check) => `${check.name}: ${check.keep} changed in ${check.changed}/${check.pixels} pixels at ${check.bounds.join(",")}. Compare ${check.comparison} in /screens.`).join(" ")
            : "Integrated visual checkpoints match the approved baseline."
      return { id, ...before, approved: current?.approved.id, summary, checks,
        failed: Boolean(failure || regressions.length || current && current.approved.contract !== before.contract) }
    } })
    const after = await readJourney(root)
    const end = after && await identity(root, after, env)
    if (end?.key !== before.key || end.commit !== before.commit)
      throw new Error("The project changed during visual verification. Rerun nurelcode testing play.")
    if (!automatic && captured.length) await save(dir, "draft.json", { id: result.visual.id, ...before, frames: captured })
    if (current) await save(dir, "active.json", { ...current, last: { ...result.visual, passed: result.passed } })
    if (!automatic) await prune(dir, current?.approved.frames, captured)
    return result
  })
}
