import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises"
import path from "node:path"
import { controlSocketPath } from "../src/socket-path.js"
import { removeLast } from "./fixtures/remove-last.js"

// ssh first binds "<ControlPath>.<16 random characters>"; %C is 40 hexadecimal digits.
const bound = (file) => Buffer.byteLength(file.replaceAll("%C", "f".repeat(40))) + 17

// A short base for the fallback, as /tmp is: the system's temporary folder on macOS is long itself.
async function fixture(t) {
  const base = await mkdtemp("/tmp/nurel-sock-")
  removeLast(t, base)
  return base
}

// ~/.ssh/nurel-ssh-%C is HOME plus 56 bytes once ssh adds its temporary name: any HOME over 30 bytes
// passed macOS's 104, and ssh went on without sharing the connection (a sign-in per rsync stream).
test("a ControlPath under a 60-byte home folder moves to a short folder of the user's own, 0700", async (t) => {
  const base = await fixture(t)
  const home = path.join(base, "h".repeat(60 - base.length - 1))
  assert.equal(Buffer.byteLength(home), 60)
  await mkdir(path.join(home, ".ssh"), { recursive: true })
  for (const platform of ["darwin", "linux"]) {
    const file = await controlSocketPath("nurel-ssh-%C", { folder: path.join(home, ".ssh"), platform, base })
    assert.equal(path.dirname(file), path.join(base, `nurel-${process.getuid()}`))
    assert.ok(bound(file) <= (platform === "darwin" ? 103 : 107), `${file} fits on ${platform}`)
  }
  assert.equal((await stat(path.join(base, `nurel-${process.getuid()}`))).mode & 0o777, 0o700)
})

test("a ControlPath stays in ~/.ssh when it fits there, and leaves a missing ~/.ssh", async (t) => {
  const base = await fixture(t)
  await mkdir(path.join(base, "h", ".ssh"), { recursive: true })
  assert.equal(await controlSocketPath("nurel-ssh-%C", { folder: path.join(base, "h", ".ssh"), base }), path.join(base, "h", ".ssh", "nurel-ssh-%C"))
  assert.equal(await controlSocketPath("nurel-ssh-%C", { folder: path.join(base, "none", ".ssh"), base }), path.join(base, `nurel-${process.getuid()}`, "nurel-ssh-%C"))
})

test("the fallback folder is refused unless it is a real folder only this user can open", async (t) => {
  const base = await fixture(t)
  const own = path.join(base, `nurel-${process.getuid()}`)
  const long = path.join(base, "h".repeat(80), ".ssh")
  await mkdir(own, { mode: 0o755 })
  await chmod(own, 0o755)
  await assert.rejects(controlSocketPath("nurel-ssh-%C", { folder: long, base }), /is not a folder of this user's own that only they can open/)
  await rm(own, { recursive: true })
  await mkdir(path.join(base, "elsewhere"), { mode: 0o700 })
  await symlink(path.join(base, "elsewhere"), own)
  await assert.rejects(controlSocketPath("nurel-ssh-%C", { folder: long, base }), /is not a folder of this user's own/)
})
