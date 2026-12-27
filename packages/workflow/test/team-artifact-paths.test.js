import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import assert from "node:assert/strict"
import { access, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate } from "node:timers/promises"
import { promisify } from "node:util"
import { HOST } from "../src/lock.js"
import { isGodotImportSidecar, verifyArtifactPaths } from "../src/team-artifacts.js"
import { cleanupTask } from "../src/team-cleanup.js"
import { clearTestOutput, verifyReviewWorktree } from "../src/team-review-worktree.js"
import { runGit } from "../src/team-worktree.js"
import { glb, png } from "./fixtures/glb.js"
import { reviewTask } from "./fixtures/review-task.js"
import { removeLast } from "./fixtures/remove-last.js"

async function checkout(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-artifact-paths-")))
  removeLast(t, root)
  const directory = path.join(root, "checkout")
  await mkdir(path.join(directory, "node_modules"), { recursive: true })
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/app.js"), "export const app = 1\n")
  return { root, directory, tracked: ["src/app.js"] }
}

test("artifact hardlinks cannot alias files outside the checkout", async (t) => {
  const { root, directory } = await checkout(t)
  const outside = path.join(root, "config")
  await writeFile(outside, "private configuration\n")
  await link(outside, path.join(directory, "node_modules/config"))
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"]), /hardlink|multiply linked/)
})

test("workspace links may resolve to tracked source but cannot hide untracked targets or metadata", async (t) => {
  const { directory, tracked } = await checkout(t)
  await symlink("../src", path.join(directory, "node_modules/workspace"))
  await verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { tracked })
  await writeFile(path.join(directory, "src/untracked.js"), "untracked\n")
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { tracked }), /declared allowance/)
  await rm(path.join(directory, "src/untracked.js"))
  await mkdir(path.join(directory, "src/.git"))
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { tracked }), /reserved path/)
})

test("artifact traversal stops at its entry bound instead of scanning an unlimited tree", async (t) => {
  const { directory } = await checkout(t)
  for (const name of ["one", "two", "three"]) await writeFile(path.join(directory, "node_modules", name), name)
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { maxEntries: 2 }), /entry limit/)
})

test("root-level tracked files count toward the derived target-index entry bound", async (t) => {
  const { directory } = await checkout(t)
  await mkdir(path.join(directory, "src/deep"))
  await writeFile(path.join(directory, "src/deep/app.js"), "tracked nested file\n")
  await writeFile(path.join(directory, "root.js"), "tracked root file\n")
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { tracked: ["src/deep/app.js", "root.js"], maxEntries: 3 }), /entry limit/)
})

test("expired or canceled artifact verification cannot approve a checkout", async (t) => {
  const { directory } = await checkout(t)
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { deadlineAt: Date.now() - 1 }), /deadline/)
  const signal = AbortSignal.abort(new Error("Review canceled"))
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { signal }), /Review canceled/)
})

test("a large tracked-target index yields so cancellation stops before all paths are processed", async (t) => {
  const { directory } = await checkout(t)
  const tracked = Array(100000).fill(`${"deep/".repeat(22)}app.js`)
  let visited = 0
  tracked[Symbol.iterator] = function* () {
    for (let index = 0; index < this.length; index++) { visited++; yield this[index] }
  }
  const controller = new AbortController()
  const cancel = setImmediate().then(() => controller.abort(new Error("Canceled while indexing")))
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"], { tracked, signal: controller.signal }), /Canceled while indexing/)
  await cancel
  assert.ok(visited < tracked.length, `index processed all ${visited} entries before cancellation was observed`)
})

test("hard links whose every name lies inside the artifacts are accepted (esbuild's installed binary)", async (t) => {
  const { root, directory } = await checkout(t)
  await mkdir(path.join(directory, "node_modules/@esbuild/darwin-arm64/bin"), { recursive: true })
  await mkdir(path.join(directory, "node_modules/esbuild/bin"), { recursive: true })
  const binary = path.join(directory, "node_modules/@esbuild/darwin-arm64/bin/esbuild")
  await writeFile(binary, "binary\n")
  await link(binary, path.join(directory, "node_modules/esbuild/bin/esbuild"))
  await verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"])
  // A third name outside the checkout makes the same file unsafe again.
  await link(binary, path.join(root, "escaped"))
  await assert.rejects(verifyArtifactPaths(directory, ["node_modules/"], ["node_modules"]), /multiply linked to a file outside its artifacts/)
})

// The walk once spread a folder's entries into one push(), which overflows the stack past about
// 125,000 entries: creating, walking and removing that many files took a minute on a loaded
// machine. A process with a smaller stack overflows at a tenth of that, so the walk runs in one,
// which first shows that spreading this folder's entries there overflows.
test("a flat folder too large to spread into one call is walked, not refused for its size", async (t) => {
  const { directory } = await checkout(t)
  for (let index = 0; index < 16000; index += 2000)
    await Promise.all(Array.from({ length: 2000 }, (_, offset) => writeFile(path.join(directory, "node_modules", `entry-${index + offset}`), "")))
  const walk = `
    import { writeSync } from "node:fs"
    const { verifyArtifactPaths } = await import(process.argv[2])
    const spread = await Promise.resolve().then(() => [].push(...Array(16000).fill(""))).then(() => "fits", (error) => error.name)
    await verifyArtifactPaths(process.argv[1], ["node_modules/"], ["node_modules"], { deadlineAt: Date.now() + 100000 })
    // Initializing console on Node 24 can itself exhaust this intentionally tiny stack.
    writeSync(1, JSON.stringify({ spread, walked: true }))
  `
  const child = await promisify(execFile)(process.execPath, ["--stack-size=100", "--input-type=module", "-e", walk, directory, new URL("../src/team-artifacts.js", import.meta.url).href],
    { timeout: 110000, maxBuffer: 1024 * 1024 })
  assert.deepEqual(JSON.parse(child.stdout), { spread: "RangeError", walked: true })
})

test("L53 + S167 + S168 + S177 + S178: Godot review runs clear generated .import sidecars beside tracked assets without accepting lingering/tampered sidecars, symlinks, orphans, Godot-off, or dropping coder commits", async (t) => {
  const on = await reviewTask(t, {
    godot: true,
    baseFiles: {
      "models/pedestrian.glb": "glTF-ped",
      "models/car.glb": "glTF-car",
      "models/car.glb.import": "[remap]\nimporter=\"scene\"\n",
    },
    candidateFiles: {
      "prop.glb": "glTF-prop",
      "prop.glb.import": "[remap]\nimporter=\"scene\"\n",
    },
  })
  // S168: coder commits deliberate .import sidecars normally (never held out as a setup artifact).
  const candidateFiles = (await runGit(on.workspace, ["ls-tree", "-r", "--name-only", on.task.candidate.commit])).toString("utf8").split("\n")
  assert.ok(candidateFiles.includes("src/api/prop.glb.import"), "coder's deliberate .import sidecar must be committed in the candidate")

  // 1. Preexisting tracked models/car.glb.import passes with no tracked-overlap error, and clearTestOutput({ godot: true }) removes only newly generated untracked regular sidecars beside tracked peers.
  const pedImport = path.join(on.review.directory, "models/pedestrian.glb.import")
  await writeFile(pedImport, "[remap]\nimporter=\"scene\"\n")
  const cleared = await clearTestOutput(on.review, { godot: true })
  assert.deepEqual(cleared, ["models/pedestrian.glb.import"])
  await assert.rejects(access(pedImport), { code: "ENOENT" })
  await verifyReviewWorktree(on.workspace, on.review)

  // 2. S178: a lingering or tampered untracked sidecar left at rest in the review checkout fails verifyReviewWorktree and cannot reuse an earlier passing receipt.
  await writeFile(pedImport, "[remap]\nscale=2.0\n")
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /untracked models\/pedestrian\.glb\.import/)
  await rm(pedImport)

  // 3. Modifying a tracked sidecar is untouched by clearTestOutput and fails verification.
  const carImport = path.join(on.review.directory, "models/car.glb.import")
  await writeFile(carImport, "[remap]\nimporter=\"modified\"\n")
  assert.deepEqual(await clearTestOutput(on.review, { godot: true }), [])
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /Review checkout changed or contains hidden files/)
  await writeFile(carImport, "[remap]\nimporter=\"scene\"\n")
  await verifyReviewWorktree(on.workspace, on.review)

  // 4. Orphan sidecar (no tracked models/orphan.glb) is left untouched by clearTestOutput and refused by verification.
  const orphanImport = path.join(on.review.directory, "models/orphan.glb.import")
  await writeFile(orphanImport, "[remap]\n")
  assert.deepEqual(await clearTestOutput(on.review, { godot: true }), [])
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /untracked models\/orphan\.glb\.import/)
  await rm(orphanImport)

  // 5. Symlinked sidecar, directory sidecar, and externally hardlinked sidecar are NEVER removed by clearTestOutput and are refused by verification.
  await symlink("pedestrian.glb", pedImport)
  assert.deepEqual(await clearTestOutput(on.review, { godot: true }), [])
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /untracked models\/pedestrian\.glb\.import/)
  await rm(pedImport)
  await mkdir(pedImport)
  await assert.rejects(verifyArtifactPaths(on.review.directory, ["models/pedestrian.glb.import"], [], { tracked: ["models/pedestrian.glb"], allowExtra: (name) => isGodotImportSidecar(name, new Set(["models/pedestrian.glb"])) }), /regular files or directories/)
  await writeFile(path.join(pedImport, "evil.txt"), "x\n")
  assert.deepEqual(await clearTestOutput(on.review, { godot: true }), [])
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /untracked models\/pedestrian\.glb\.import\/evil\.txt/)
  await rm(pedImport, { recursive: true })
  const outside = path.join(on.workspace, ".nurel", "outside-sidecar.tmp")
  await writeFile(outside, "[remap]\n")
  await link(outside, pedImport)
  assert.deepEqual(await clearTestOutput(on.review, { godot: true }), [])
  await assert.rejects(verifyReviewWorktree(on.workspace, on.review), /untracked models\/pedestrian\.glb\.import/)
  await rm(pedImport)
  await rm(outside)

  // 6. S177: cleanup disposes crash-leftover generated Godot sidecars in detached review checkouts, while retaining handwritten untracked sidecars in writer checkouts.
  await writeFile(pedImport, "[remap]\nimporter=\"scene\"\n")
  const now = Date.now()
  await on.store.records("runners").write(`${on.task.id}.json`, {
    version: 1, taskID: on.task.id, snapshotDigest: on.task.snapshotDigest, status: "idle", token: randomUUID(),
    pid: process.pid, host: HOST, claimedAt: now, setupDeadlineAt: now + 60000, nextSequence: 1, activeAdmissionID: null,
    sessionIntent: null, nativeStop: { status: "confirmed", detail: "stopped", at: now + 10 },
  })
  await on.state("cancelled")
  const reviewPlan = await cleanupTask(on.store, on.task.id, { dryRun: true })
  assert.ok(reviewPlan.worktrees.find((item) => item.directory === on.review.directory)?.artifacts?.includes("models/pedestrian.glb.import"))
  const writerSidecar = path.join(on.task.worktree, "models/pedestrian.glb.import")
  await writeFile(writerSidecar, "[remap]\nauthor=\"handwritten\"\n")
  await assert.rejects(cleanupTask(on.store, on.task.id, { dryRun: true }), /untracked models\/pedestrian\.glb\.import/)
  await rm(writerSidecar)

  // 7. With Godot plugin disabled, clearTestOutput({ godot: false }) leaves untracked models/pedestrian.glb.import and verification refuses it.
  const off = await reviewTask(t, {
    godot: false,
    baseFiles: { "models/pedestrian.glb": "glTF-ped" },
  })
  await writeFile(path.join(off.review.directory, "models/pedestrian.glb.import"), "[remap]\n")
  assert.deepEqual(await clearTestOutput(off.review, { godot: false }), [])
  await assert.rejects(verifyReviewWorktree(off.workspace, off.review), /untracked models\/pedestrian\.glb\.import/)
})

test("Godot gate clears exact extracted GLB image pairs only in detached reviews", async (t) => {
  const bytes = png(8, 8)
  const model = glb({ asset: { version: "2.0" }, buffers: [{ byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteLength: bytes.length }], images: [{ bufferView: 0, mimeType: "image/png", name: "base color" }] }, bytes)
  const setup = await reviewTask(t, { godot: true, baseFiles: { "models/bot.glb": model, "models/bot.glb.import": "[remap]\n" } })
  const name = "models/bot_base color.png"
  const image = path.join(setup.review.directory, name)
  const sidecar = `${image}.import`
  const metadata = '[remap]\nimporter="texture"\ngenerator_parameters={\n"md5": "abc"\n}\n'
  const clear = () => clearTestOutput(setup.review, { godot: true })
  await writeFile(image, png(9, 8))
  await writeFile(sidecar, metadata)
  assert.deepEqual(await clear(), [])
  await assert.rejects(verifyReviewWorktree(setup.workspace, setup.review), /untracked models/)
  await writeFile(image, bytes)
  await writeFile(sidecar, "manual")
  assert.deepEqual(await clear(), [])
  await rm(sidecar)
  await symlink("bot.glb", sidecar)
  assert.deepEqual(await clear(), [])
  await rm(sidecar)
  await writeFile(sidecar, metadata)
  assert.deepEqual(await clearTestOutput(setup.review), [])
  assert.deepEqual(await clear(), [name, `${name}.import`])
  await verifyReviewWorktree(setup.workspace, setup.review)
})

test("only generated video UIDs next to tracked videos are cleared by the Godot gate", async (t) => {
  const { review } = await reviewTask(t, { godot: true, baseFiles: {
    "videos/intro.ogv": "video", "videos/other.ogv": "video", "videos/other.ogv.uid": "uid://tracked",
    "videos/script.gd": "extends Node",
  } })
  const file = (name) => path.join(review.directory, "videos", name)
  const clear = () => clearTestOutput(review, { godot: true })
  const uid = file("intro.ogv.uid")
  for (const name of ["intro.ogv.uid", "other.ogv.uid", "missing.ogv.uid", "script.gd.uid"]) await writeFile(file(name), "uid://codv1lis00yjx\n")
  assert.deepEqual(await clearTestOutput(review), [])
  assert.deepEqual(await clear(), ["videos/intro.ogv.uid"])
  await assert.rejects(access(uid), { code: "ENOENT" })
  await symlink("intro.ogv", uid)
  assert.deepEqual(await clear(), [])
  await rm(uid)
  await link(file("other.ogv.uid"), uid)
  assert.deepEqual(await clear(), [])
  await rm(uid)
  await writeFile(uid, "uid://abc\nmanual")
  assert.deepEqual(await clear(), [])
})
