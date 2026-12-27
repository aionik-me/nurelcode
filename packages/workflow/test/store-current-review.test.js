import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, readdir, realpath, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const kind of ["healthy", "directory", "record", "old-record", "damaged"]) test(`generation review: ${kind} metadata cannot admit a torn read while its writer lives`, { skip: process.getuid?.() === 0 && ["directory", "record", "old-record"].includes(kind), timeout: 6000 }, async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-generation-review-")))
  removeLast(t, directory)
  const writer = await teamStore(directory)
  const reader = await teamStore(directory)
  await writer.records("probe").write("left.json", { epoch: 0 })
  await writer.records("probe").write("right.json", { epoch: 0 })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const writing = writer.withStoreLock(async (transaction) => {
    await transaction.writeRecord("probe/left.json", { epoch: 1 })
    entered.resolve()
    await release.promise
    await transaction.writeRecord("probe/right.json", { epoch: 1 })
  })
  await entered.promise
  const locks = path.join(writer.directory, "locks")
  const newest = Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length))))
  const changed = kind === "directory" ? locks : path.join(locks, `store.lock.${newest}`)
  const mode = kind === "directory" ? 0o700 : 0o600
  const original = kind === "damaged" ? await readFile(changed, "utf8") : undefined
  const state = { observation: undefined, final: undefined }
  try {
    if (kind !== "healthy" && kind !== "damaged") await chmod(changed, kind === "directory" ? 0o300 : 0)
    if (kind === "damaged") await writeFile(changed, "{}")
    if (kind === "old-record") await utimes(changed, new Date(Date.now() - 40000), new Date(Date.now() - 40000))
    const reading = reader.withStoreLock(async (transaction) => [(await transaction.readRecord("probe/left.json")).epoch, (await transaction.readRecord("probe/right.json")).epoch],
      { readOnly: true, operation: "metadata error review" }).then((value) => ({ value }), (error) => ({ error: error.code ?? error.message }))
    state.observation = await Promise.race([reading, setTimeout(150, { waiting: true })])
    if (kind !== "healthy") await chmod(changed, mode)
    if (original) await writeFile(changed, original)
    release.resolve()
    await writing
    state.final = await reading
  } finally {
    if (kind !== "healthy") await chmod(changed, mode)
    if (original) await writeFile(changed, original)
    release.resolve()
    await writing
  }
  t.diagnostic(JSON.stringify({ kind, ...state, actualInference: false }))
  assert.ok(state.observation.waiting || ["EACCES", "NUREL_LOCK_STATE_UNKNOWN"].includes(state.observation.error), "unknown lock metadata must wait or refuse, never certify a partial writer")
  if (!state.final.error) assert.deepEqual(state.final.value, [1, 1])
})
