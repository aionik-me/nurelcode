import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { listMessages, post, readMessage } from "../src/bridge.js"
import { withLock } from "../src/lock.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

async function exchange(t) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-collab-"))
  removeLast(t, root)
  await mkdir(path.join(root, "bin"))
  await mkdir(path.join(root, "messages"))
  await mkdir(path.join(root, "state"))
  // The same assertions can run against a retained, byte-identical legacy CLI.
  // Normal tests exercise the migration shim emitted by the shipped entrypoint.
  const shim = process.env.NUREL_COLLAB_SHIM
    ? await readFile(process.env.NUREL_COLLAB_SHIM, "utf8")
    : (await execute(process.execPath, [new URL("../bin/collab.mjs", import.meta.url).pathname, "--shim"])).stdout
  await writeFile(path.join(root, "bin", "collab.mjs"), shim)
  return root
}

function cli(root, args, body = "") {
  const child = execute(process.execPath, [path.join(root, "bin", "collab.mjs"), ...args], { timeout: 25000 })
  child.child.stdin.end(body)
  return child
}

test("legacy-compatible readers and writers follow IDs beyond 9999", async (t) => {
  const root = await exchange(t)
  const settings = { exchange: root, as: "nurel", peers: ["claude"] }
  await writeFile(path.join(root, "messages", "9999-nurel-to-claude.md"), "from: nurel\nto: claude\nsubject: History\n\nAlready read\n")
  await writeFile(path.join(root, "state", "claude.json"), '{"last":9999}\n')
  assert.equal(await post(settings, { to: "claude", subject: "New request", kind: "note", body: "Complete request at 10000" }), 10000)
  const unread = await cli(root, ["unread", "claude"])
  assert.match(unread.stdout, /===== #10000 =====\nfrom: nurel[\s\S]*Complete request at 10000/)
  assert.equal(JSON.parse(await readFile(path.join(root, "state", "claude.json"), "utf8")).last, 10000)
  assert.equal((await cli(root, ["unread", "claude"])).stdout, "no unread messages\n")
  assert.equal((await cli(root, ["post", "--from", "claude", "--to", "nurel", "--subject", "Answer", "--refs", "#10000"], "Complete answer")).stdout, "posted #10001\n")
  assert.match((await cli(root, ["log", "--last", "1"])).stdout, /^===== #10001 =====\nfrom: claude[\s\S]*refs: #10000\n\nComplete answer/)
})

test("CLI producers honor the bridge's exchange lock before publication", { timeout: 30000 }, async (t) => {
  const root = await exchange(t)
  await withLock(path.join(root, ".nurel-bridge-post.lock"), async () => {
    // Hold the lock through the producer's own deadline. A pre-lock temporary
    // file alone cannot establish that publication really waited for the lock.
    await assert.rejects(cli(root, ["post", "--from", "claude", "--to", "nurel", "--subject", "Locked"], "Complete body"),
      (error) => error.code === 1 && /NUREL_LOCK_TIMEOUT/.test(error.stderr))
    assert.deepEqual(await readdir(path.join(root, "messages")), [], "a blocked producer publishes nothing and removes its temporary file")
  })
  assert.equal((await cli(root, ["post", "--from", "claude", "--to", "nurel", "--subject", "After release"], "Complete body")).stdout, "posted #1\n")
  assert.deepEqual((await listMessages({ exchange: root })).map((item) => item.number), [1])
})

test("mixed CLI and API processes publish distinct complete messages across 10000", { timeout: 30000 }, async (t) => {
  const root = await exchange(t)
  const settings = { exchange: root, as: "nurel", peers: ["claude"] }
  await writeFile(path.join(root, "messages", "9999-nurel-to-claude.md"), "from: nurel\nto: claude\nsubject: History\n\nAlready read\n")
  const script = `import { post } from ${JSON.stringify(new URL("../src/bridge.js", import.meta.url).href)}; console.log(await post(JSON.parse(process.argv[1]), JSON.parse(process.argv[2])))`
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => index % 2
    ? cli(root, ["post", "--from", "claude", "--to", "nurel", "--subject", `Message ${index}`], `Complete body ${index}.`.repeat(2000))
    : execute(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(settings), JSON.stringify({ to: "claude", subject: `Message ${index}`, kind: "note", body: `Complete body ${index}.`.repeat(2000) })], { timeout: 15000 })))
  const numbers = results.map((result) => Number(result.stdout.trim().replace(/^posted #/, "")))
  assert.deepEqual(numbers.toSorted((a, b) => a - b), Array.from({ length: 12 }, (_, index) => 10000 + index))
  const items = (await listMessages(settings)).filter((item) => item.number > 9999)
  assert.equal(items.length, 12)
  const messages = await Promise.all(items.map((item) => readMessage(settings, item)))
  assert.ok(messages.every((message) => message.body === `Complete body ${message.subject.slice(8)}.`.repeat(2000)))
  assert.equal((await readdir(path.join(root, "messages"))).some((file) => file.endsWith(".tmp")), false)
})

test("wait and unread preserve the legacy cursor and route delimiter-containing names", { timeout: 20000 }, async (t) => {
  const root = await exchange(t)
  const waiting = cli(root, ["wait", "reader-to-bot", "--timeout", "5"])
  await post({ exchange: root, as: "writer-to-bot", peers: ["reader-to-bot"] }, {
    to: "reader-to-bot", subject: "Follow-up", kind: "note", body: "Wake the actual reader process",
  })
  assert.match((await waiting).stdout, /^===== #1 =====\nfrom: writer-to-bot\nto: reader-to-bot[\s\S]*Wake the actual reader process/)
  assert.equal((await cli(root, ["unread", "reader-to-bot"])).stdout, "no unread messages\n")
  await assert.rejects(cli(root, ["wait", "reader-to-bot", "--timeout", "0"]), (error) => error.code === 2 && error.stdout === "timed out with no new messages\n")
})

for (const invalid of [
  { name: "sender", args: ["--to", "nurel", "--subject", "Missing sender"], error: /lowercase sender and recipient/ },
  { name: "recipient", args: ["--from", "claude", "--subject", "Missing recipient"], error: /lowercase sender and recipient/ },
  { name: "subject", args: ["--from", "claude", "--to", "nurel"], error: /needs a subject/ },
]) test(`post rejects an invalid ${invalid.name} before reading stdin`, { timeout: 10000 }, async (t) => {
  const root = await exchange(t)
  // Keep stdin open as a real interactive caller does. Header diagnostics must
  // arrive before EOF; the child deadline detects a CLI waiting for body input.
  const waiting = execute(process.execPath, [path.join(root, "bin", "collab.mjs"), "post", ...invalid.args], { timeout: 3000 })
  t.after(() => waiting.child.stdin.destroy())
  await assert.rejects(waiting, (error) => error.code === 1 && invalid.error.test(error.stderr))
  assert.deepEqual(await readdir(path.join(root, "messages")), [])
  assert.equal((await readdir(root)).some((file) => file.startsWith(".nurel-bridge-post.lock")), false)
})

test("a reader gets a late lower number once, a renumbered exchange, and the name of a file it cannot read", { timeout: 30000 }, async (t) => {
  const root = await exchange(t)
  const message = (number, subject) => writeFile(path.join(root, "messages", `${String(number).padStart(4, "0")}-nurel-to-claude.md`), `from: nurel\nto: claude\nsubject: ${subject}\n\nBody ${subject}\n`)
  await message(1, "one")
  // 2 is still downloading when 3 lands.
  await writeFile(path.join(root, "messages", ".0002-nurel-to-claude.md.icloud"), "placeholder")
  await message(3, "three")
  assert.deepEqual([...(await cli(root, ["unread", "claude"])).stdout.matchAll(/===== #(\d+) =====/g)].map((match) => match[1]), ["1", "3"])
  await rm(path.join(root, "messages", ".0002-nurel-to-claude.md.icloud"))
  await message(2, "two")
  assert.match((await cli(root, ["unread", "claude"])).stdout, /^===== #2 =====\nfrom: nurel[\s\S]*Body two/)
  assert.equal((await cli(root, ["unread", "claude"])).stdout, "no unread messages\n")
  // A sync conflict copy is named, never read out or skipped.
  await writeFile(path.join(root, "messages", "0003-nurel-to-claude (conflicted copy).md"), "from: nurel\nto: claude\nsubject: copy\n\nCopy\n")
  assert.equal((await cli(root, ["unread", "claude"])).stdout, "===== a message whose name could not be read: 0003-nurel-to-claude (conflicted copy).md =====\n")
  // Archived: the folder empties and numbering starts again.
  await Promise.all((await readdir(path.join(root, "messages"))).map((name) => rm(path.join(root, "messages", name))))
  assert.equal((await cli(root, ["post", "--from", "nurel", "--to", "claude", "--subject", "Fresh"], "After the archive")).stdout, "posted #1\n")
  assert.match((await cli(root, ["unread", "claude"])).stdout, /^===== #1 =====[\s\S]*After the archive/)
  assert.equal((await cli(root, ["unread", "claude"])).stdout, "no unread messages\n")
})

test("headers end at the first blank line whatever the line endings, and each is read once", async (t) => {
  const root = await exchange(t)
  await writeFile(path.join(root, "messages", "0001-claude-to-nurel.md"), "from: claude\r\nto: nurel\r\nsubject: CRLF\r\n\r\nPlease do X.\r\nto: all\r\n")
  const [item] = await listMessages({ exchange: root })
  const message = await readMessage({ exchange: root }, item)
  assert.deepEqual([message.to, message.subject, message.body], ["nurel", "CRLF", "Please do X.\nto: all"])
})
