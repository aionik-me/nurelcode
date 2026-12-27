import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdtemp, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { anchorOf, possibleOwners, withLock } from "../src/lock.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const kind of ["old-unreadable", "damaged"]) test(`physical acquisition bounds ${kind} live-owner metadata without entering`,
  { skip: process.getuid?.() === 0 && kind === "old-unreadable", timeout: 60000 }, async (t) => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lock-state-")))
    removeLast(t, directory)
    const file = path.join(directory, "store.lock")
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      const { withLock } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)})
      await withLock(${JSON.stringify(file)}, async () => {
        const release = new Promise((resolve) => process.stdin.once("data", resolve))
        process.stdout.write("held\\n")
        await release
      })`], { stdio: ["pipe", "pipe", "pipe"] })
    const errors = []
    writer.stderr.on("data", (data) => errors.push(data))
    const exited = once(writer, "exit")
    assert.equal(await Promise.race([once(writer.stdout, "data").then(() => true), exited.then(() => false)]), true, Buffer.concat(errors).toString())
    const generation = `${file}.1`
    const original = await readFile(generation, "utf8")
    try {
      if (kind === "old-unreadable") {
        await chmod(generation, 0)
        await utimes(generation, new Date(Date.now() - 40000), new Date(Date.now() - 40000))
      }
      if (kind === "damaged") await writeFile(generation, "{}")
      // An acquisition at its deadline finishes the look for the record's holders it is in (lsof, which
      // takes seconds on a loaded machine) to name them: one such look, timed here and now, is its due.
      const looked = performance.now()
      await possibleOwners({ anchor: anchorOf(file), record: generation, holds: "which has the lock open" })
      const lookMs = performance.now() - looked
      const started = performance.now()
      await assert.rejects(withLock(file, () => assert.fail("entered beside a live owner with unknown metadata"), { timeoutMs: 60 }),
        // The live owner holds the lock's anchor open: the lock is held, by it.
        { code: "NUREL_LOCK_TIMEOUT", heldBy: `process ${writer.pid}, which has the lock open` })
      const answeredMs = performance.now() - started
      assert.ok(answeredMs < 1500 + 2 * lookMs, `the acquisition answers at its deadline: ${Math.round(answeredMs)} ms, one look for holders taking ${Math.round(lookMs)} ms`)
      await chmod(generation, 0o600)
      if (kind === "damaged") await writeFile(generation, original)
      writer.stdin.end("release\n")
      assert.equal((await exited)[0], 0, Buffer.concat(errors).toString())
      assert.equal(await withLock(file, () => "after release"), "after release")
    } finally {
      await chmod(generation, 0o600)
      if (kind === "damaged") await writeFile(generation, original)
      if (!writer.stdin.writableEnded) writer.stdin.end("release\n")
      await exited
    }
  })
