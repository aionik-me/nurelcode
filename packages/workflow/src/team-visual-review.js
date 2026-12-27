import { PROJECT_FILE } from "./plugins/godot/index.js"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { recordDigest } from "./record-digest.js"
import { listShots } from "./screenshots.js"
import { citedShots } from "./ui/image-model.js"
import { fileHash } from "./video-use.js"
import { checkTarget, visualTargets } from "./visual-targets.js"

// Match only the exact review checkout. Library examples, references, previous
// rounds and renders of an earlier version of the asset are not candidate checks.
async function subjects(store, review, records, references, target) {
  const links = records.flatMap((record) => record.shots.filter((item) =>
    references.includes(record.id) || references.includes(item.id)).map((item) => ({ id: item.id, hash: record.hash })))
  const shots = links.length ? await listShots(store.workspace, { only: new Set(links.map((link) => link.id)) }) : []
  const targets = new Set()
  const matched = new Map()
  let preview = false
  for (const shot of shots) {
    if (shot.source === "review" && shot.review?.id === review.id && shot.candidate?.commit === review.candidate.commit &&
      shot.candidate.tree === review.candidate.tree) {
      const url = new URL(shot.requested ?? shot.url)
      targets.add(recordDigest([url.pathname, url.search, url.hash, shot.viewport, shot.region, shot.actions, shot.hidden, shot.overlays]))
    } else if (shot.kind === "render" && shot.task?.id === review.taskID && shot.model?.sha256 && shot.model.file) {
      const file = path.resolve(review.directory, shot.model.file)
      if (!file.startsWith(review.directory + path.sep) || await realpath(file).catch(() => null) !== file ||
        await fileHash(file) !== shot.model.sha256) continue
      // A draft or motion preview cannot clear a defect found on a full material inspection.
      if (shot.views?.some((view) => /^(draft-|pose-)/.test(view))) preview = true
      targets.add(recordDigest([shot.model.file, shot.model.sha256]))
    } else continue
    matched.set(shot.id, shot)
  }
  if (target) await checkTarget(target, references.map((reference) => matched.get(reference)), records)
  if (!targets.size) return
  // A previous revision in the same request cannot supply fresh candidate pixels.
  const images = [...new Set(links.filter((link) => matched.has(link.id)).map((link) => link.hash))]
  return { targets: [...targets].sort(), images, preview }
}

async function ledger(store, review) {
  const folder = store.records("review-visual")
  const name = review.id + ".json"
  const data = await folder.read(name) ?? { identity: review.identityHash, commit: review.candidate.commit, checks: {} }
  if (data.identity !== review.identityHash || data.commit !== review.candidate.commit || !data.checks)
    throw new Error("Visual evidence does not match the exact candidate")
  return { checks: data.checks, save: () => folder.write(name, data) }
}

// Reserve before waiting on inference. A parallel verdict cannot pass a
// pending check. A failed or interrupted call may retry the same check.
export async function inspectCandidate({ store, review }, { records, references, criteria, key, target }, inspect) {
  const subject = await subjects(store, review, records, references, target)
  if (!subject) return inspect()
  const scope = recordDigest([subject.targets, criteria])
  const id = recordDigest([scope, key, ...subject.preview ? ["preview"] : []]).slice(0, 24)
  const ticket = randomUUID()
  const cached = await store.withStoreLock(async () => {
    if (await store.records("review-verdicts").read(review.id + ".json")) throw new Error("Review already ended")
    const { checks, save } = await ledger(store, review)
    const prior = checks[id]
    if (prior?.verdict) return prior
    if (prior?.pending && Date.now() - prior.started < 180000) throw new Error("Visual inspection in progress. Wait for its evidence.")
    checks[id] = { scope, criteriaHash: recordDigest(criteria), key, ticket, started: Date.now(), images: subject.images, preview: subject.preview, pending: true,
      ...target ? { target: recordDigest(target), views: references } : {} }
    await save()
  })
  if (cached) return { ...cached.result, cached: true, checkID: id, views: cached.views }
  const result = await inspect().catch(async (error) => {
    await store.withStoreLock(async () => {
      const { checks, save } = await ledger(store, review)
      if (checks[id]?.ticket !== ticket) return
      checks[id].started = 0
      await save()
    })
    throw error
  })
  await store.withStoreLock(async () => {
    const { checks, save } = await ledger(store, review)
    const prior = checks[id]
    if (!prior.pending || prior.ticket !== ticket) throw new Error("Another check has already recorded this evidence")
    checks[id] = { ...prior, pending: false, verdict: result.verdict, blocking: result.blocking, result: { ...result, answer: result.answer.slice(0, 8000) } }
    await save()
  })
  return { ...result, checkID: id, views: target && references }
}

// A standalone model can be reviewed before the game exists. Once a Godot task
// changes both the model and its scene, require a view of that exact checkout.
export async function requireGameView(workspace, review, findings) {
  const files = review.candidate.files ?? []
  // Only inspect shared ancestors of changed files, without scanning the checkout.
  const ancestors = (pattern) => {
    const folders = new Set()
    for (const file of files.filter((name) => pattern.test(name))) {
      for (let folder = path.posix.dirname(file); !folders.has(folder); folder = path.posix.dirname(folder)) folders.add(folder)
    }
    return folders
  }
  const models = ancestors(/\.(glb|gltf)$/i)
  if (!models.size) return
  const projects = []
  for (const folder of ancestors(/\.(gd|tscn|scn)$/i)) {
    if (!models.has(folder)) continue
    const file = path.resolve(review.directory, folder, PROJECT_FILE)
    if (file.startsWith(review.directory + path.sep) && await realpath(file).catch(() => null) === file) projects.push(folder)
  }
  if (!projects.length) return
  const cited = new Set(citedShots(findings))
  const pending = new Set(projects)
  // A checkout may also serve an unrelated web app. Only Godot exports
  // carry the project identity and a successful engine startup measurement.
  for (const shot of cited.size ? await listShots(workspace, { only: cited }) : []) {
    if (!cited.has(shot.id) || shot.source !== "review" || shot.review?.id !== review.id ||
      shot.candidate?.commit !== review.candidate.commit || shot.candidate?.tree !== review.candidate.tree ||
      shot.checkout || shot.diagnostic || shot.ready?.failed || shot.ready?.timedOut || !Number.isFinite(shot.ready?.ms) ||
      shot.pageErrors?.length || shot.visualFailure || shot.failedRequests?.some((line) => line.includes("expected an asset but received HTML"))) continue
    pending.delete(shot.godot?.project)
  }
  if (pending.size) throw new Error(`Use workflow_review_view with godot_project for each missing game (${[...pending].join(", ")}). Frame the asset in the running game and cite each screens ID in findings. If a view fails, return the task with findings.`)
}

// Called under the verdict publication lock. A contrary finding survives a
// subsequent pass until the reviewer explicitly reconciles the two in writing.
export async function visualResolutions(store, review, findings, task) {
  const { checks } = await ledger(store, review)
  const resolved = []
  for (const [id, check] of Object.entries(checks)) {
    if (check.pending) throw new Error(`Visual check ${id} is incomplete. Retry the inspection or return the task with findings.`)
    if (!check.blocking) continue
    const resolution = findings.split("\n").map((line) => /^Resolve ([a-f0-9]{24}) with ([a-f0-9]{24}): (.+)$/i.exec(line.trim()))
      .find((match) => match?.[1] === id)
    const evidence = resolution && checks[resolution[2]]
    const mismatch = (item) => {
      if (!item || item.pending || item.verdict !== "matches" || item.blocking) return "A completed passing check is required."
      if (item.scope !== check.scope) {
        if (item.criteriaHash && check.criteriaHash && item.criteriaHash !== check.criteriaHash)
          return "The criteria changed. Use the original requirements verbatim."
        return "Match the original subject and criteria. For browser captures keep URL, viewport, region, actions, hidden elements and overlays identical."
      }
      if (item.preview && !check.preview) return "A preview cannot clear a full inspection."
      if (!item.images.some((hash) => !check.images.includes(hash))) return "The candidate pixels are unchanged."
    }
    const reason = mismatch(evidence)
    if (reason || !resolution[3].trim()) {
      const eligible = Object.keys(checks).find((key) => !mismatch(checks[key]))
      const next = eligible ? "Inspect the matching evidence before citing it." : "Return the defect to Main or recheck distinct pixels under identical conditions."
      throw new Error(`Unresolved visual check ${id} on ${review.candidate.commit}. ${reason ?? "Explain the discrepancy."} ${next} If resolved, use a separate line in findings: Resolve ${id} with ${eligible ?? "<check id>"}: <evidence and reason>`)
    }
    resolved.push({ check: id, evidence: resolution[2], reason: resolution[3].trim() })
  }
  for (const target of visualTargets(task, review)) {
    const digest = recordDigest(target)
    const passes = Object.values(checks).filter((check) => check.target === digest && check.verdict === "matches" && !check.blocking)
    if (!passes.length) throw new Error(`${target.id} requires ${target.evidence}. Use workflow_image_check with shot IDs and expect "${target.id}" or return the task with findings.`)
    const cited = new Set(citedShots(findings))
    if (!passes.some((check) => check.views.every((id) => cited.has(id))))
      throw new Error(`Cite the passing ${target.id} evidence in findings, for example screens: ${passes[0].views.join(", ")}`)
  }
  return resolved
}
