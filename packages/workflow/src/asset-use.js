import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { acquisition, ASSET_HEADERS, BOUNDS, copyBounded, download, fetchText, gapError, localGltf, megabytes, publicFetch, unpack } from "./asset-fetch.js"
import { cacheBundle, cacheFile, cachedPayload, catalogueHome, entryKey, keepInCache, moverNode, rankEntries, readCatalogue, trimCache, updateCatalogue } from "./asset-catalogue.js"
import { findLetter } from "./asset-find.js"
import { checkConfirmationBudget } from "./asset-confirm.js"
import { assetTargetHash, readAssetDecision, recordAssetUsed } from "./asset-find-gate.js"
import { assetVariantCap, VARIANT_SUFFIXES, variantFile, variantFiles } from "./asset-tools.js"
import { indexKit } from "./asset-sync.js"
import { isDeformableCharacter, motionsMatch, requestedMotions } from "./asset-motion.js"
import { glbStats } from "./glb-stats.js"
import { adaptModel } from "./plugins/blender/run.js"
import { shotTask } from "./screenshots.js"

// workflow_asset_use (FINAL §5): one catalogue candidate made into a task's asset. Its payload is
// fetched into the machine's cache, bounded and pinned by SHA-256 (src/asset-fetch.js), and unpacked
// in a scratch folder outside the worktree, where raw bundles would be committed. Its bytes choose the
// path: static (no skins, animations or hierarchy beyond movers) through cleanup.py's normalization
// with movers kept apart and re-pivoted at their declared pivots, or articulated through adapt.py,
// which only adds a normalization Root. Movers map by node name, or by a loose piece the coder names;
// one fused into other geometry is unmet, never guessed. Only the adapted .glb and its provenance
// record (<model>.glb.asset.json, lineage only) are written into the worktree.

const MODEL = /\.(glb|gltf)$/i

export { assetUseTool } from "./asset-tools.js"

/**
 * One workflow_asset_use call: candidate made into target (the asset's frozen Target) at file (its
 * frozen project path) inside directory (the coder's worktree). workspace is the main project (its
 * latest find's letters and its image library). ready() refuses when the task no longer takes edits.
 * bounds are the acquisition's (FINAL's by default). attempts is what the asset has left of its
 * bounded finds and imports (src/asset-attempts.js), shown with the result. Resolves the tool's result as an object.
 */
export async function runAssetUse({ workspace, directory, args, target, file, allowedFiles, attempts, context = {}, registry, machine, agent = context.agent ?? null, native = false, deadline = Infinity,
  ready = async () => {}, env = process.env, transport = publicFetch, home = catalogueHome(env), find, bounds = BOUNDS }) {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".glb")) throw new Error(`The asset ${target.id}'s file must be a .glb path in the manifest, the format this import writes (it is ${file})`)
  const hasVariant = args.variant !== undefined && args.variant !== null && String(args.variant).trim() !== ""
  const targetFile = hasVariant ? variantFile(file, args.variant) : file
  const allowedPaths = Array.isArray(allowedFiles) && allowedFiles.length
    ? allowedFiles.map((item) => item.replaceAll("\\", "/").replace(/^\.\//, ""))
    : variantFiles(file, assetVariantCap(target))
  const cap = allowedPaths.length
  if (hasVariant && !allowedPaths.includes(targetFile.replaceAll("\\", "/").replace(/^\.\//, ""))) {
    if (cap <= 1) fail(`${target.id} is planned as a single model (${file}); ask main to plan variants (workflow_asset_plan) to import extra variant files.`)
    fail(`variant ${JSON.stringify(args.variant)} resolves to ${targetFile}, which is not one of ${target.id}'s ${cap} planned variant paths (${allowedPaths.join(", ")}).`)
  }
  const entry = await chosenEntry(home, workspace, context, target.id, args.candidate.trim())
  const key = entryKey(entry)
  if (entry.payload?.manual) fail(`${entry.title} downloads only by hand (${entry.payload.url}). Send main a workflow_message asking the user to download it into a folder and run \`nurelcode assets sync FOLDER\`, then search again; or use another candidate, or build ${target.id}.`)
  if (!(entry.kind === "kit" && !entry.payload?.member)) {
    const decision = workspace ? await readAssetDecision(workspace, target.id).catch(() => undefined) : undefined
    const normalizedTarget = targetFile.replaceAll("\\", "/").replace(/^\.\//, "")
    if (decision && decision.targetHash === assetTargetHash(target)) {
      const repeatedAt = Object.entries(decision.variants ?? {}).find(([existingPath, item]) => item.candidate === key && existingPath !== normalizedTarget)?.[0]
      if (repeatedAt) fail(`${key} is already used for ${repeatedAt}; choose a different member for ${targetFile} so each variant uses a distinct model.`)
    }
  }
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-asset-"))
  try {
    // One deadline covers the whole acquisition, the fetch through a kit's indexing or the payload's
    // unpacking and reading, until the model is ready for Blender, whose own budget starts only then.
    const bound = acquisition(context.abort, bounds.ms)
    const prepared = await untilAborted(key, bound.signal, () => prepare({ home, entry, target, args, variantCap: cap, scratch, transport, bounds, signal: bound.signal })).finally(bound.clear)
    if (prepared.kit) return { ...prepared.kit, ...attempts ? { attempts } : {} }
    await checkConfirmationBudget({ workspace, target, file: targetFile, method: "use", candidate: key })
    const palette = paletteOf(target.style)
    // Over its ceiling the static path decimates to the target; within it, every triangle stays.
    // Oversized embedded textures are downscaled to fit target.atlas / target.ceiling.decodedMB
    // before the authoritative digest is taken, leaving skins, clips and UVs untouched (L56 / S202).
    const triangles = prepared.before?.triangles ?? entry.stats?.triangles ?? 0
    const options = { ...prepared.binding ? { motion: prepared.binding.options } : {}, size_m: target.size_m, maxTriangles: prepared.route === "static" && triangles > target.ceiling.tris ? target.tris : 0,
      ...target.atlas > 0 && !target.limitsOverride?.decodedMB ? { maxTexture: target.atlas } : {},
      ...target.ceiling?.decodedMB > 0 ? { maxDecodedMB: target.ceiling.decodedMB } : {},
      movers: [...prepared.mapped.met, ...prepared.mapped.pieces].map((mover) => ({ name: mover.name, ...mover.node === undefined ? { piece: mover.piece } : { node: mover.node }, ...mover.joint ? { joint: true } : {}, pivot: mover.pivot, axis: mover.axis })),
      ...palette.length ? { palette } : {}, ...prepared.mapped.unmet.length ? { pieces: true } : {} }
    const output = path.join(directory, targetFile)
    // Before Blender starts, so a wrong session costs nothing; its renders are recorded for the task.
    const owner = await shotTask(workspace, { sessionID: context.sessionID, directory })
    // The model is staged beside its place and goes there only after its record: a crash between them
    // leaves the record naming the model's SHA-256 beside the old model, never a new model without one.
    const staged = `${output}.${randomUUID().slice(0, 8)}.part`
    const existingTargets = parseAssetEnv(env?.NURELCODE_ASSET)
    const adaptEnv = { ...env, NURELCODE_ASSET: JSON.stringify({ ...existingTargets, [file]: target, [targetFile]: target }) }
    const adapted = await adaptModel({ workspace, directory, source: prepared.source, file: staged, at: output, relative: targetFile, route: prepared.route, candidate: key, options, owner, context, registry, machine, agent, native, deadline, env: adaptEnv, ready, ...find ? { find } : {} })
      .catch(async (error) => { await rm(staged, { force: true }); throw error })
    if (adapted.error) fail(`${adapted.error} Nothing was written; the payload stays cached.`)
    const bytes = await readFile(staged)
    const stats = glbStats(bytes)
    const boundMotion = prepared.binding && { ...prepared.binding.record, travel: adapted.report?.travel ?? [] }
    if (boundMotion) {
      const verified = prepared.before?.skinnedMeshes ? stats.skeletalClips : stats.movingClips
      const missing = boundMotion.clips.filter((clip) => !verified?.includes(clip))
      if (missing.length) {
        await rm(staged, { force: true })
        fail(`No moving tracks on the exported model for ${missing.join(", ")}. Check the matching joints or parts. The previous candidate was preserved.`)
      }
    }
    // Record every target mover explicitly: mapped movers to their effective exported node name,
    // and unmet movers as null so the merge gate fails them instead of falling back to frozen names.
    const moverNodes = (target.movers ?? []).length ? Object.fromEntries([
      ...[...prepared.mapped.met, ...prepared.mapped.pieces].map((mover) => {
        const effective = adapted.report?.effectiveMovers?.[mover.name]
          ?? (prepared.route === "articulated" && mover.joint ? mover.node : mover.name)
        return [mover.name, effective]
      }),
      ...prepared.mapped.unmet.map((mover) => [mover.name, null]),
    ]) : undefined
    const record = { version: 1, id: target.id, route: "find", ...boundMotion ? { boundMotion } : {}, source: { provider: entry.provider, id: entry.id, revision: entry.revision, url: entry.payload.url, sha256: prepared.fetched.sha256,
      ...entry.payload.member ? { member: entry.payload.member } : {} }, transforms: transforms(prepared.route, adapted.report, palette), parts: Object.fromEntries(prepared.mapped.met.map((mover) => [mover.name, mover.node])
      .concat(prepared.mapped.pieces.map((mover) => [mover.name, `piece ${mover.piece}`]))), model: { sha256: createHash("sha256").update(bytes).digest("hex") }, tool: `nurelcode/${JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version}`, at: new Date().toISOString() }
    await ready().catch(async (error) => { await rm(staged, { force: true }); throw error })
    await writeAtomic(`${output}.asset.json`, `${JSON.stringify(record, null, 2)}\n`)
    await rename(staged, output)
    await recordAssetUsed({ workspace, target, file, outputFile: targetFile, candidate: key, kit: kitKeyOf(entry), modelSha256: record.model.sha256, moverNodes, context })
    const resizedTextures = textureFitNotes(adapted.report?.textures)
    const clips = stats.animationNames ?? []
    const motion = isDeformableCharacter(target, file) ? requestedMotions(target, "", file) : []
    const moving = stats.skeletalClips ?? []
    const missing = motion.filter((name) => !motionsMatch(moving, [name]))
    const motionNote = missing.length
      ? `No measured joint motion for ${missing.join(", ")}. Check a compatible skeleton and bind or retarget the missing clips before accepting this actor. Preserve the skin and rest pose.`
      : motion.length ? "Preview the requested actions in the running scene. Compare poses across the cycle, identity, contact and sliding at gameplay distance." : ""
    const godotClipNote = (stats.animations > 0 || clips.length > 0) && await isGodotProject(directory, output)
      ? "In Godot, an imported clip does not repeat unless its loop mode is set before it is played."
      : ""
    const unmetTargets = [
      ...prepared.availableJoints.length ? [`joints: ${prepared.availableJoints.join(", ")}`] : [],
      ...prepared.availableNodes.length ? [`nodes: ${prepared.availableNodes.join(", ")}`] : [],
    ].join("; ")
    return { asset: target.id, candidate: key, route: prepared.route, ...boundMotion ? { boundMotion } : {}, payload: { sha256: prepared.fetched.sha256, bytes: prepared.fetched.bytes, cost: costOf(prepared.fetched) }, file: targetFile, record: `${targetFile}.asset.json`,
      againstTarget: againstTarget(stats, target, moverNodes), ...clips.length ? { clips } : {}, ...motion.length ? { motion: { requested: motion, moving, missing } } : {}, movers: { met: Object.keys(record.parts), unmet: prepared.mapped.unmet.map((mover) => `${mover.name}: ${mover.why}`) },
      ...adapted.report?.pieces ? { pieces: adapted.report.pieces.map((piece) => `${piece.piece}: ${piece.triangles} triangles at ${piece.center.join(", ")} m, ${piece.size.join(" × ")} m (${piece.object})`) } : {},
      ...palette.length ? { restyled: adapted.report?.palette ?? [] } : {},
      ...resizedTextures.length ? { texturesResized: resizedTextures } : {},
      blender: adapted.blender, warnings: adapted.warnings ?? [], ...adapted.renders ? { renders: adapted.renders } : {},
      ...adapted.inspectError ? { inspectError: adapted.inspectError } : {},
      note: [...resizedTextures, godotClipNote, motionNote,
        prepared.mapped.unmet.length
          ? `Unmet movers are never guessed, and the merge gate fails this model while a mover is unmet: map each with movers (${unmetTargets ? `available ${unmetTargets}` : "see listed pieces"}${adapted.report?.pieces ? "; loose pieces are listed" : ""}), or build it and attach it.`
          : "",
        "Check the renders and the stats against the target before submitting: the gate measures the final bytes."].filter(Boolean).join(" "), ...attempts ? { attempts } : {} }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// The acquisition up to Blender, under signal (the acquisition's deadline): the payload fetched, then
// a kit indexed ({ kit: the tool's result }), or the model unpacked under scratch and read: { fetched,
// source, mapped, route, before (a .glb's stats) }. Nothing it reads or writes outlives scratch but
// the payload in the cache and what the catalogue records of it.
async function prepare({ home, entry, target, args, variantCap = assetVariantCap(target), scratch, transport, bounds, signal }) {
  const key = entryKey(entry)
  if (args.motion && entry.kind === "kit" && !entry.payload?.member) fail("Choose a model from the kit before binding motion.")
  const fetched = await acquire(home, entry, { transport, signal })
  if (entry.kind === "kit" && !entry.payload?.member) {
    const members = await indexKit(home, entry, cacheFile(home, fetched.sha256), fetched.sha256, fetched.bytes, { bounds, signal })
    if (!members.length) {
      return { kit: { asset: target.id, kit: key, payload: { sha256: fetched.sha256, bytes: fetched.bytes, cost: costOf(fetched) }, models: 0,
        note: `${entry.title} has no supported .glb models (for example, it may be FBX-only). Choose a different candidate from workflow_asset_find or record why none fit with workflow_asset_find({ asset: "${target.id}", none_fit: "<why>" }).`,
        best: [] } }
    }
    const ranked = rankEntries(members, target).slice(0, 8)
    const listed = ranked.length ? ranked : members.slice(0, 8).map((member) => ({ entry: member, gaps: [] }))
    const wanted = Math.min(listed.length, variantCap)
    const extraExample = wanted > 1
      ? ` For extra variants from this kit (no extra import attempts spent), import distinct members with variant: ${listed.slice(1, wanted).map((item, idx) => `workflow_asset_use {asset: "${target.id}", candidate: "${entryKey(item.entry)}", variant: "${VARIANT_SUFFIXES[idx + 1]}"}`).join("; ")}.`
      : ""
    return { kit: { asset: target.id, kit: key, payload: { sha256: fetched.sha256, bytes: fetched.bytes, cost: costOf(fetched) }, models: members.length,
      note: `${entry.title} is a kit of ${members.length} models, now in the catalogue with their own thumbnails and measured stats. Search again (workflow_asset_find, which ranks them now), or use one: workflow_asset_use {asset: "${target.id}", candidate: "${entryKey(listed[0].entry)}"}.${extraExample}`,
      best: listed.map((item) => {
        const rig = item.entry.rig
        const rigText = rig?.skins || rig?.animations
          ? `, ${rig.skins ? `${rig.skins} skin${rig.skins === 1 ? "" : "s"}` : "0 skins"}, ${rig.clips?.length ? `clips: ${rig.clips.slice(0, 6).join(", ")}${rig.clips.length > 6 ? ", …" : ""}` : `${rig.animations ?? 0} clips`}`
          : ""
        return `${entryKey(item.entry)}: ${item.entry.stats?.triangles ?? "?"} triangles${rigText}${item.entry.parts ? `, parts ${item.entry.parts.slice(0, 6).join(", ")}` : ""}${item.gaps.length ? `; gaps: ${item.gaps.join("; ")}` : ""}`
      }) } }
  }
  const source = await unpackPayload(home, entry, fetched, scratch, bounds, signal)
  const document = await gltfDocument(source, signal)
  const nodes = (document.nodes ?? []).map((node, index) => ({ ...node, name: node.name ?? `node ${index}` }))
  const joints = new Set((document.skins ?? []).flatMap((skin) => Array.isArray(skin?.joints) ? skin.joints : []))
  const mapped = mapMovers(target.movers ?? [], nodes, args.movers ?? {}, { joints })
  const route = args.motion || articulated(document, nodes, mapped.met) ? "articulated" : "static"
  const availableJoints = [...new Set(nodes.filter((_, index) => joints.has(index)).map((node) => node.name))].slice(0, 30)
  const availableNodes = [...new Set(nodes.filter((node, index) => !joints.has(index) && (node.mesh !== undefined || node.children?.length)).map((node) => node.name))].slice(0, 30)
  if (route === "articulated" && mapped.pieces.length) fail(`${entry.title} is articulated (skins, animations or a moving hierarchy), whose geometry is never split: map ${mapped.pieces.map((mover) => mover.name).join(", ")} to a node instead (its nodes: ${nodes.slice(0, 30).map((node) => node.name).join(", ")})`)
  const before = source.toLowerCase().endsWith(".glb") ? glbStats(await readFile(source, { signal })) : undefined
  const binding = args.motion && await motionSource(home, args.motion, entry, source, scratch, bounds, transport, signal)
  // A step that does not stop on signal still ends here, before Blender, once the deadline has passed.
  signal.throwIfAborted()
  return { fetched, source, mapped, route, before, availableJoints, availableNodes, binding }
}

// No project paths, companion scripts or secondary network fetch. The bank has its
// own catalogue pin, and follows the same acquisition deadline as the geometry.
async function motionSource(home, motion, entry, source, scratch, bounds, transport, signal) {
  const { clips, travel_node, in_place = [] } = motion
  if (!Array.isArray(clips) || !clips.length || clips.length > 16 || clips.some((name) => typeof name !== "string" || !name.trim() || name.length > 80)
    || new Set(clips).size !== clips.length || !Array.isArray(in_place) || in_place.some((name) => !clips.includes(name)) || (in_place.length && !travel_node))
    fail("Select unique clips and name travel_node for in_place clips.")
  const bank = (await readCatalogue(home)).entries.find((item) => entryKey(item) === motion.source)
  if (!source.toLowerCase().endsWith(".glb") || !bank || bank.provider !== "folder" || bank.kind !== "model" || entryKey(entry) === motion.source
    || !bank.payload?.sha256 || !/^file:.*[.]glb$/i.test(bank.payload.url) || bank.payload.member)
    fail("Motion requires a separate local GLB catalogue key and a GLB model. Sync the animation folder first.")
  const remaining = Math.min(bounds.downloadBytes, bounds.expandedBytes - (await stat(source)).size)
  const fetched = await acquire(home, bank, { transport, signal, maxBytes: remaining })
  const file = path.join(scratch, randomUUID() + ".glb")
  await copyBounded(cacheFile(home, fetched.sha256), file, { bytes: 0, max: remaining }, { signal })
  const record = { source: motion.source, sha256: fetched.sha256, clips, ...in_place.length ? { travel_node, in_place } : {} }
  return { options: { ...record, source: file }, record }
}

const costOf = (fetched) => fetched.cached ? "cached, nothing downloaded" : fetched.downloaded ? `downloaded ${megabytes(fetched.downloaded)}` : "nothing downloaded (a local file)"

// The catalogue entry a candidate names: a catalogue key, or a letter of this actor's own latest
// find of the asset (src/asset-find.js findLetter) whose entry has not changed since that find.
async function chosenEntry(home, workspace, context, asset, candidate) {
  const catalogue = await readCatalogue(home)
  const keyed = (key) => catalogue.entries.find((item) => entryKey(item) === key)
  if (!/^[A-H]$/i.test(candidate)) return keyed(candidate) ?? fail(`The catalogue has no ${candidate}: workflow_asset_find names its candidates`)
  const letter = candidate.toUpperCase()
  const found = await findLetter(workspace, context, asset, letter)
    ?? fail(`Your latest workflow_asset_find for ${asset} has no candidate ${letter} (a find's letters are only the searching session's own): run workflow_asset_find again, or name the candidate's full catalogue key`)
  const entry = keyed(found.key) ?? fail(`Candidate ${letter} of your latest find, ${found.key}, is no longer in the catalogue: run workflow_asset_find again`)
  if (entry.revision !== found.revision) fail(`Candidate ${letter} of your latest find, ${found.key}, changed since that find (revision ${found.revision ?? "unknown"}, now ${entry.revision ?? "unknown"}): run workflow_asset_find again, or name the full key ${found.key}`)
  return entry
}

/**
 * entry's payload in home's cache, fetched when it is not there yet (bounded, signal carrying the
 * acquisition's deadline) and pinned in the catalogue: a pinned payload whose bytes differ is
 * refused. A cached payload is used only once its bytes hash to its pin (src/asset-catalogue.js
 * cachedPayload); a corrupted one is fetched again, or fails naming the corruption. Resolves
 * { sha256, bytes, downloaded, cached?, files? } (files: a Poly Haven bundle's parts).
 * signal is honoured on every branch, the local file's and the cache's included: once it is aborted,
 * before or partway, nothing more is read, written or pinned, and its reason (a deadline that ran
 * out, as the deadline gap) is what rejects.
 */
export async function acquire(home, entry, { transport = publicFetch, signal, maxBytes = BOUNDS.downloadBytes, onChunk } = {}) {
  return untilAborted(entryKey(entry), signal, async () => {
    signal?.throwIfAborted()
    // A folder's .gltf pinned before its buffers and images were pinned with it names bytes no pin covers.
    if (entry.payload.url.startsWith("file:") && /\.gltf$/i.test(entry.payload.url) && !entry.payload.bundle)
      fail(`${entryKey(entry)} was synced before a .gltf's buffers and images were pinned with it: run \`nurelcode assets sync ${entry.root}\` (main may), then search again`)
    const cached = await cachedPayload(home, entry, signal)
    signal?.throwIfAborted()
    if (cached?.sha256) return { ...cached, downloaded: 0, cached: true }
    // A corrupted cache entry was removed: it is fetched again, from its source or its own folder.
    const corrupted = cached ? `cache corrupted: ${entryKey(entry)}'s cached payload ${cached.corrupted}, so it was removed` : ""
    await mkdir(path.join(home, "cache"), { recursive: true })
    const got = await (entry.payload.resolution ? polyHaven(home, entry, transport, signal) : single(home, entry, transport, signal, maxBytes, onChunk)).catch((error) => {
      throw corrupted ? Object.assign(new Error(`${corrupted}, and fetching it again failed: ${error.message}`), error.gap ? { gap: error.gap } : {}) : error
    })
    // What does not match its pin never stays cached; a bundle's parts go with the cache's trimming.
    if (entry.payload.sha256 && got.sha256 !== entry.payload.sha256) await rm(cacheFile(home, got.sha256), { force: true })
    if (entry.payload.sha256 && got.sha256 !== entry.payload.sha256)
      fail(`${corrupted ? `${corrupted}; fetched again, ` : ""}${entryKey(entry)} changed since it was pinned (SHA-256 ${got.sha256}, pinned ${entry.payload.sha256}): run \`nurelcode assets sync ${entry.provider === "folder" ? entry.root : entry.provider}\` (main may), then search again`)
    signal?.throwIfAborted()
    if (entry.kind !== "kit") await updateCatalogue(home, (entries) => entries.map((item) => entryKey(item) === entryKey(entry) ? { ...item, payload: { ...item.payload, sha256: got.sha256, bytes: got.bytes } } : item))
    await trimCache(home, [got.sha256, ...(got.files ?? []).map((file) => file.sha256)])
    return got
  })
}

// work(), its rejection once signal aborted being the abort's own reason, or the deadline gap when
// the acquisition's time limit was that reason.
async function untilAborted(key, signal, work) {
  return work().catch((error) => {
    if (!signal?.aborted || error.gap) throw error
    if (signal.reason?.name === "TimeoutError") throw gapError("deadline", `${key} did not arrive in time`)
    throw signal.reason
  })
}

// The hosts a source's listings and files come from: a listing that changed cannot send a download
// anywhere else.
const HOSTS = { kenney: ["kenney.nl"], polyhaven: ["polyhaven.com", "polyhaven.org"] }

// One file (a Kenney pack through its signed link, a folder's model, any plain URL) into the cache; a
// folder's .gltf as a bundle of itself and every file it names (src/asset-fetch.js localGltf).
async function single(home, entry, transport, signal, maxBytes = BOUNDS.downloadBytes, onChunk) {
  if (entry.payload.url.startsWith("file:")) {
    const original = fileURLToPath(entry.payload.url)
    if (entry.payload.bundle) {
      const parts = await localGltf(original, { signal })
      signal?.throwIfAborted()
      return { ...await cacheBundle(home, parts), downloaded: 0 }
    }
    signal?.throwIfAborted()
    if ((await stat(original)).size > maxBytes) throw gapError("download-bytes", `${original} is over ${megabytes(maxBytes)}`)
    signal?.throwIfAborted()
    const bytes = await readFile(original, { signal })
    signal?.throwIfAborted()
    return { sha256: await keepInCache(home, bytes), bytes: bytes.length, downloaded: 0 }
  }
  // Kenney signs a fresh download link for each request from the pack's own page.
  const headers = entry.payload.link ? { referer: entry.payload.url } : {}
  const hosts = HOSTS[entry.provider]
  const url = entry.payload.link ? JSON.parse(await fetchText(entry.payload.link, { headers, signal, transport, hosts })).url ?? fail(`${entry.payload.link} gave no download link`) : entry.payload.url
  const part = path.join(home, "cache", `download-${randomUUID().slice(0, 8)}`)
  const got = await download(url, part, { headers, signal, transport, hosts, maxBytes, onChunk })
  await rename(part, cacheFile(home, got.sha256))
  return { sha256: got.sha256, bytes: got.bytes, downloaded: got.bytes }
}

// A Poly Haven model at its resolution: its glTF and every file it includes, each checked against
// the MD5 Poly Haven lists and kept by its SHA-256, and a bundle naming them kept by its own.
async function polyHaven(home, entry, transport, signal) {
  const listing = JSON.parse(await fetchText(entry.payload.url, { headers: ASSET_HEADERS, signal, transport, hosts: HOSTS.polyhaven }))
  const gltf = listing.gltf?.[entry.payload.resolution]?.gltf ?? fail(`Poly Haven lists no ${entry.payload.resolution} glTF for ${entry.id}`)
  const parts = [{ path: path.posix.basename(new URL(gltf.url).pathname), url: gltf.url, md5: gltf.md5, size: gltf.size },
    ...Object.entries(gltf.include ?? {}).map(([name, item]) => ({ path: name, url: item.url, md5: item.md5, size: item.size }))]
  if (parts.some((part) => part.path.split("/").includes("..") || path.posix.isAbsolute(part.path))) fail(`Poly Haven names a file outside the model's folder for ${entry.id}`)
  const total = parts.reduce((sum, part) => sum + (part.size ?? 0), 0)
  if (total > BOUNDS.downloadBytes) throw gapError("download-bytes", `${entry.id} at ${entry.payload.resolution} is ${megabytes(total)}, over ${megabytes(BOUNDS.downloadBytes)}`)
  const files = await parts.reduce(async (previous, part) => {
    const done = await previous
    const sofar = done.reduce((sum, item) => sum + item.bytes, 0)
    const temporary = path.join(home, "cache", `download-${randomUUID().slice(0, 8)}`)
    const got = await download(part.url, temporary, { headers: ASSET_HEADERS, signal, transport, maxBytes: BOUNDS.downloadBytes - sofar, hosts: HOSTS.polyhaven })
    if (part.md5 && got.md5 !== part.md5) {
      await rm(temporary, { force: true })
      fail(`${part.path} does not match the MD5 Poly Haven lists for it`)
    }
    await rename(temporary, cacheFile(home, got.sha256))
    return [...done, { path: part.path, sha256: got.sha256, bytes: got.bytes }]
  }, Promise.resolve([]))
  const sha256 = await keepInCache(home, Buffer.from(JSON.stringify({ files })))
  const bytes = files.reduce((sum, item) => sum + item.bytes, 0)
  return { sha256, bytes, downloaded: bytes, files }
}

// The payload unpacked under scratch, from the cache alone (never a folder's live files): a kit's
// model with the files beside it, a bundle's files, or the model itself. Resolves the model's path there.
async function unpackPayload(home, entry, fetched, scratch, bounds, signal) {
  if (entry.payload.member) {
    const folder = path.posix.dirname(entry.payload.member)
    await unpack(cacheFile(home, fetched.sha256), scratch, { only: (name) => name === entry.payload.member || name.startsWith(`${folder}/`) && !MODEL.test(name), bounds, signal })
    return path.join(scratch, entry.payload.member)
  }
  // Everything one payload copies into scratch shares the unpacked size cap, counted as it copies,
  // one file after another so a copy past the cap leaves none still writing.
  const budget = { bytes: 0, max: bounds.expandedBytes }
  if (fetched.files) {
    await fetched.files.reduce(async (previous, item) => {
      await previous
      await copyBounded(cacheFile(home, item.sha256), path.join(scratch, item.path), budget, { signal })
    }, Promise.resolve())
    return path.join(scratch, fetched.files[0].path)
  }
  const name = entry.payload.url.startsWith("file:") ? path.basename(fileURLToPath(entry.payload.url)) : "model.glb"
  const model = path.join(scratch, MODEL.test(name) ? name : "model.glb")
  await copyBounded(cacheFile(home, fetched.sha256), model, budget, { signal })
  return model
}

// A model's glTF JSON: a .glb's JSON chunk, or a .gltf's file, at most 16 MB either way.
async function gltfDocument(file, signal) {
  const bytes = await readFile(file, { signal })
  if (bytes.length >= 20 && bytes.readUInt32LE(0) === 0x46546c67) {
    const length = bytes.readUInt32LE(12)
    if (length > BOUNDS.metadataBytes) throw gapError("metadata-bytes", `${path.basename(file)}'s JSON is over ${megabytes(BOUNDS.metadataBytes)}`)
    return JSON.parse(bytes.toString("utf8", 20, 20 + length))
  }
  if (bytes.length > BOUNDS.metadataBytes) throw gapError("metadata-bytes", `${path.basename(file)} is over ${megabytes(BOUNDS.metadataBytes)}`)
  return JSON.parse(bytes.toString("utf8"))
}

/**
 * Each target mover mapped: by args (a node name, or a loose piece number), else by name among the
 * model's mesh nodes (src/asset-catalogue.js moverNode). { met: [{ ...mover, node }], pieces:
 * [{ ...mover, piece }], unmet: [{ ...mover, why }] }.
 */
export function mapMovers(movers, nodes, given, { joints = new Set() } = {}) {
  const jointNames = new Set(nodes.filter((_, index) => joints.has(index)).map((node) => node.name))
  const candidateNodes = nodes.filter((node, index) => node.mesh !== undefined || node.children?.length || joints.has(index)).map((node) => node.name)
  const unknown = Object.keys(given).filter((name) => !movers.some((mover) => mover.name === name))
  if (unknown.length) fail(`The target has no mover ${unknown.join(", ")}: its movers are ${movers.map((mover) => mover.name).join(", ") || "none"}`)
  const mapped = movers.map((mover) => {
    const named = given[mover.name]
    if (typeof named === "number") return { ...mover, piece: named }
    if (typeof named === "string") return nodes.some((node) => node.name === named)
      ? { ...mover, node: named, ...jointNames.has(named) ? { joint: true } : {} }
      : fail(`${mover.name} names no node ${named}; the model's nodes: ${candidateNodes.slice(0, 30).join(", ")}`)
    const found = moverNode(candidateNodes, mover.name)
    return found.node ? { ...mover, node: found.node, ...jointNames.has(found.node) ? { joint: true } : {} }
      : { ...mover, why: found.candidates.length ? `several nodes match (${found.candidates.slice(0, 6).join(", ")}): name one` : "no node is named for it: map a loose piece by number, or build it (a fused part is never split by guess)" }
  })
  const met = mapped.filter((mover) => mover.node !== undefined)
  const pieces = mapped.filter((mover) => mover.piece !== undefined)
  const seenNodes = new Map()
  met.forEach((mover) => {
    const earlier = seenNodes.get(mover.node)
    if (earlier) fail(`movers ${earlier} and ${mover.name} cannot map to the same node "${mover.node}": map each required mover to a distinct node or joint`)
    seenNodes.set(mover.node, mover.name)
  })
  const seenPieces = new Map()
  pieces.forEach((mover) => {
    const earlier = seenPieces.get(mover.piece)
    if (earlier) fail(`movers ${earlier} and ${mover.name} cannot map to the same piece ${mover.piece}: map each required mover to a distinct piece`)
    seenPieces.set(mover.piece, mover.name)
  })
  return { met, pieces, unmet: mapped.filter((mover) => mover.why) }
}

// Whether a model takes the articulated path: skins, animations, or a mesh node holding another mesh
// below it that is not a mapped mover (a moving hierarchy; plain grouping nodes are no hierarchy).
function articulated(document, nodes, movers) {
  if (document.skins?.length || document.animations?.length) return true
  const moving = new Set(movers.map((mover) => mover.node))
  // A node's children are read once: a file whose children loop back, or name one node twice, would
  // otherwise branch exponentially on the runtime's thread. A node already read held no unmoved mesh
  // below it (else the answer was already yes), whichever mesh it is reached from.
  const seen = new Set()
  const meshBelow = (index, depth = 0) => depth < 64 && !seen.has(index) && (seen.add(index), (nodes[index]?.children ?? [])
    .some((child) => nodes[child]?.mesh !== undefined && !moving.has(nodes[child].name) || meshBelow(child, depth + 1)))
  return nodes.some((node, index) => node.mesh !== undefined && meshBelow(index))
}

// The colors a target's style names (#rrggbb), the palette its materials are restyled to.
function paletteOf(style) {
  return typeof style === "string" ? [...new Set(style.match(/#[0-9a-f]{6}\b/gi) ?? [])].map((code) => code.toLowerCase()) : []
}

// What the adaptation did, for the record.
function transforms(route, report, palette) {
  if (!report) return []
  return [route === "articulated" ? `normalization root ${report.root}: scale ${report.scale}, origin moved by ${report.originMoved.join(", ")} m (glTF axes); hierarchy, skins, animations and pivots untouched`
    : `transforms baked, ${report.merged} doubled vertices merged, scale ${report.scale}, origin moved to the base center by ${report.originMoved.join(", ")}`,
    ...report.joined ? [`${report.joined.parts} static parts joined into ${report.joined.into} by material`] : [],
    ...(report.movers ?? []).map((mover) => `${mover.name} kept apart, its origin at ${mover.pivot.join(", ")} m`),
    ...Object.entries(report.renamed ?? {}).map(([mover, node]) => `${node} renamed ${mover}`),
    ...report.decimated ? [`decimated to ${Math.round(report.decimated * 100)}%`] : [], ...textureFitNotes(report.textures), ...palette.length ? [`restyled to the palette ${palette.join(" ")}`] : []]
}

function textureFitNotes(textures) {
  if (!Array.isArray(textures) || !textures.length) return []
  const dims = (pair) => Array.isArray(pair) && pair.length === 2 ? (pair[0] === pair[1] ? String(pair[0]) : `${pair[0]}×${pair[1]}`) : "?"
  return textures.map((item) => `texture ${dims(item.from)} → ${dims(item.to)} px to fit the target`)
}

// The adapted model's measured facts (src/glb-stats.js) against the target and its ceiling; a measure
// glbStats could not take is unknown, never a pass.
function againstTarget(stats, target, moverNodes) {
  const against = (value, aim, ceiling, unit = "") => value === null ? "unknown" : `${count(value)}${unit} (aim ≤ ${count(aim)}${unit}, ceiling ${count(ceiling)}${unit})${value > ceiling ? " OVER THE CEILING" : ""}`
  const largest = stats.bounds && Math.max(...stats.bounds.size)
  return { triangles: against(stats.triangles, target.tris, target.ceiling.tris), primitives: against(stats.primitives, target.prims, target.ceiling.prims),
    decodedMB: against(stats.decodedMB, target.decodedMB, target.ceiling.decodedMB, " MB"),
    size: largest ? `${largest.toFixed(2)} m on its largest side (target ${target.size_m} m${Math.abs(largest - target.size_m) > target.size_m * 0.1 ? ", more than 10% off" : ""})` : "unknown",
    movers: (target.movers ?? []).map((mover) => {
      if (moverNodes && Object.hasOwn(moverNodes, mover.name) && moverNodes[mover.name] === null) return `${mover.name}: MISSING`
      const effective = typeof moverNodes?.[mover.name] === "string" && moverNodes[mover.name] ? moverNodes[mover.name] : mover.name
      const label = effective === mover.name ? mover.name : `${mover.name} (${effective})`
      return `${label}: ${stats.nodesByName?.[effective] ? "present" : "MISSING"}`
    }), ...stats.unknown.length ? { unknown: stats.unknown } : {} }
}

async function writeAtomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temporary, data)
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

const count = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: value > 0 && value < 0.1 ? 3 : 2 })

function kitKeyOf(entry) {
  if (!entry?.payload?.member || typeof entry.id !== "string") return undefined
  const slash = entry.id.indexOf("/")
  return slash > 0 ? `${entry.provider}/${entry.id.slice(0, slash)}` : undefined
}

async function isGodotProject(root, file) {
  const relative = path.relative(root, path.dirname(file))
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false
  const folders = relative.split(path.sep).filter(Boolean).reduce((all, name) => [...all, path.join(all.at(-1), name)], [root])
  const found = await Promise.all(folders.map((folder) => stat(path.join(folder, `project.godot`)).then(() => true, () => false)))
  return found.some(Boolean)
}

function parseAssetEnv(raw) {
  if (typeof raw !== "string" || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

function fail(message) {
  throw new Error(message)
}
