import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { saveRegistry } from "../src/registry.js"
import { teamRoster } from "../src/team-config.js"
import { recordRoster, rosterAdmission } from "../src/team-roster.js"
import rosterPlugin from "../src/roster-plugin.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-roster-"))
  removeLast(t, directory)
  return directory
}

const message = (sessionID, messageID) => ({ hook: { agent: "nurel", sessionID, messageID }, output: { message: { id: messageID, role: "user" }, parts: [{ type: "text", text: "go" }] } })

// The native store: admitted messages that OpenCode actually persisted, with their parts.
function nativeClient(stored = new Map(), failing = false) {
  return { stored, session: { async message(request) {
    if (failing) return { error: { name: "UnknownError", data: { message: "socket closed" } } }
    const parts = stored.get(`${request.path.id}/${request.path.messageID}`)
    return parts ? { data: { info: { id: request.path.messageID }, parts } } : { error: { name: "NotFoundError" } }
  } } }
}

async function admit(options, client, sessionID, messageID, persist = (parts) => parts) {
  const item = message(sessionID, messageID)
  await rosterAdmission({ client }, options, item.hook, item.output)
  client.stored.set(`${sessionID}/${messageID}`, persist(item.output.parts))
  return item.output.parts.length > 1 ? item.output.parts.at(-1) : undefined
}

test("roster versions are immutable files: the same roster keeps its version, a change appends, none are dropped", async (t) => {
  const directory = await workspace(t)
  const first = teamRoster(teamRegistry())
  assert.equal((await recordRoster(directory, first)).version, 1)
  assert.equal((await recordRoster(directory, first)).version, 1)
  const changed = teamRegistry()
  changed.specialists["glm-coder"].profile = "Frontend"
  assert.equal((await recordRoster(directory, teamRoster(changed))).version, 2)
  assert.equal((await recordRoster(directory, first)).version, 3, "returning to an older roster is a new version")
  assert.equal((await recordRoster(directory, teamRoster(changed), { existing: true })).version, 2, "a known roster keeps its version when asked")
  for (let index = 0; index < 105; index++) {
    const many = teamRegistry()
    many.specialists["glm-coder"].profile = `Profile ${index}`
    await recordRoster(directory, teamRoster(many))
  }
  const folder = path.join(directory, ".nurel", "team", "roster", "versions")
  assert.equal((await readdir(folder)).filter((name) => name.endsWith(".json")).length, 108, "every version is kept")
  assert.equal(JSON.parse(await readFile(path.join(folder, "2.json"), "utf8")).roster[1].profile, "Frontend")
})

test("each coordinator message keeps its own frozen roster note; a retry after later changes still gets it", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  const client = nativeClient()
  assert.equal(await admit(options, client, "ses_a", "msg_1"), undefined, "no note while the roster matches launch")
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const second = await admit(options, client, "ses_a", "msg_2")
  assert.equal(second.synthetic, true)
  assert.match(second.text, /^\[Team roster v2: changed glm-coder \(profile\) to coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 · Frontend React; applies for new tasks/)
  assert.equal(await admit(options, client, "ses_a", "msg_3"), undefined, "the same change is announced once per session")
  registry.specialists["glm-coder"].profile = "Mobile"
  await saveRegistry(filename, registry)
  const fourth = await admit(options, client, "ses_a", "msg_4")
  assert.match(fourth.text, /^\[Team roster v3: changed glm-coder \(profile\) to .* · Mobile;/)
  const retry = message("ses_a", "msg_2")
  await rosterAdmission({ client }, options, retry.hook, retry.output)
  assert.equal(retry.output.parts.at(-1).text, second.text, "an exact retry keeps its own frozen note, not the latest")
  const other = await admit(options, client, "ses_b", "msg_9")
  assert.match(other.text, /^\[Team roster v3: changed glm-coder \(profile\) to .* · Mobile;/, "another session compares with its launch roster")
  const reviewer = { hook: { agent: "code-review", sessionID: "ses_c", messageID: "msg_x" }, output: { message: { id: "msg_x", role: "user" }, parts: [] } }
  await rosterAdmission({ client }, options, reviewer.hook, reviewer.output)
  assert.equal(reviewer.output.parts.length, 0)
})

test("a note whose message was never stored is not counted as delivered, so the change is announced again", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const client = nativeClient()
  const lost = message("ses_a", "msg_1")
  await rosterAdmission({ client }, options, lost.hook, lost.output)
  assert.match(lost.output.parts.at(-1).text, /Frontend React/)
  // The process crashed before OpenCode stored msg_1: the next message still learns the change.
  const next = await admit(options, client, "ses_a", "msg_2")
  assert.match(next.text, /^\[Team roster v2: changed glm-coder \(profile\) to .* · Frontend React/)
  assert.equal(await admit(options, client, "ses_a", "msg_3"), undefined, "once stored, it is not repeated")
})

test("a crash after publishing a version but before updating the index is recovered, never jams or overwrites", async (t) => {
  const directory = await workspace(t)
  const a = teamRoster(teamRegistry())
  await recordRoster(directory, a)
  const b = teamRegistry()
  b.specialists["glm-coder"].profile = "B"
  const c = teamRegistry()
  c.specialists["glm-coder"].profile = "C"
  // Simulate the crash: version 2 (roster B) is published, the index still says 1.
  const { rosterDigest } = await import("../src/team-config.js")
  const versions = path.join(directory, ".nurel", "team", "roster", "versions")
  await writeFile(path.join(versions, "2.json"), `${JSON.stringify({ version: 2, digest: rosterDigest(teamRoster(b)), at: new Date().toISOString(), roster: teamRoster(b) })}\n`)
  assert.equal((await recordRoster(directory, teamRoster(c))).version, 3, "the next roster gets the next free version")
  assert.equal(JSON.parse(await readFile(path.join(versions, "2.json"), "utf8")).roster[1].profile, "B", "the published version is kept")
  assert.equal((await recordRoster(directory, teamRoster(b), { existing: true })).version, 2, "its provenance stays findable")
})

test("a stored message counts as delivered only if its frozen note is among its stored parts; lookup errors stay unknown", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const client = nativeClient()
  // OpenCode stored msg_1 but not the note part (a crash between).
  assert.match((await admit(options, client, "ses_a", "msg_1", (parts) => parts.filter((part) => !part.synthetic))).text, /Frontend React/)
  assert.match((await admit(options, client, "ses_a", "msg_2")).text, /Frontend React/, "a stored message without the note does not consume the change")
  const failing = nativeClient(client.stored, true)
  const third = message("ses_a", "msg_3")
  await rosterAdmission({ client: failing }, options, third.hook, third.output)
  assert.match(third.output.parts.at(-1).text, /Frontend React/, "an unknown lookup never confirms delivery")
  failing.stored.set("ses_a/msg_3", third.output.parts)
  assert.equal(await admit(options, client, "ses_a", "msg_4"), undefined, "a stored note is confirmed and not repeated")
})

test("a crash after freezing a note but before marking it pending does not announce the change twice", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const client = nativeClient()
  const first = message("ses_a", "msg_1")
  await rosterAdmission({ client }, options, first.hook, first.output)
  // The crash: the note was frozen, but the cursor never recorded it as pending.
  await rm(path.join(directory, ".nurel", "team", "roster", "sessions", "ses_a", "cursor.json"))
  const retry = await admit(options, client, "ses_a", "msg_1")
  assert.equal(retry.text, first.output.parts.at(-1).text)
  assert.equal(await admit(options, client, "ses_a", "msg_2"), undefined, "the retried, stored note counts as delivered")
})

test("a message admitted without a note keeps no note on an exact retry after the roster changes", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  const client = nativeClient()
  assert.equal(await admit(options, client, "ses_a", "msg_1"), undefined)
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const retry = message("ses_a", "msg_1")
  await rosterAdmission({ client }, options, retry.hook, retry.output)
  assert.equal(retry.output.parts.length, 1, "the earlier message keeps its original parts")
  assert.match((await admit(options, client, "ses_a", "msg_2")).text, /Frontend React/, "the change goes to the next fresh message")
})

test("concurrent exact retries of one message share one immutable note", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  registry.specialists["glm-coder"].profile = "Frontend React"
  await saveRegistry(filename, registry)
  const client = nativeClient()
  const copies = [message("ses_a", "msg_1"), message("ses_a", "msg_1"), message("ses_a", "msg_1")]
  await Promise.all(copies.map((item) => rosterAdmission({ client }, options, item.hook, item.output)))
  const texts = copies.map((item) => item.output.parts.at(-1).text)
  assert.ok(texts.every((text) => text === texts[0] && /Frontend React/.test(text)))
})

test("roster state never creates a directory through a symlinked component that leaves the workspace", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  await mkdir(path.join(directory, ".nurel", "team", "roster"), { recursive: true })
  await symlink(outside, path.join(directory, ".nurel", "team", "roster", "sessions"))
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const item = message("ses_probe", "msg_1")
  await assert.rejects(rosterAdmission({ client: nativeClient() }, { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }, item.hook, item.output), /outside the workspace/)
  assert.deepEqual(await readdir(outside), [], "nothing is created outside")
})

test("a session's roster state replaced by a link out of the workspace after its first message is refused, not written through", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  const filename = path.join(directory, "workflow.json")
  const registry = teamRegistry()
  await saveRegistry(filename, registry)
  const options = { registry: filename, workspace: directory, coordinator: "nurel", launch: teamRoster(registry) }
  const first = message("ses_probe", "msg_1")
  await rosterAdmission({ client: nativeClient() }, options, first.hook, first.output)
  const session = path.join(directory, ".nurel", "team", "roster", "sessions", "ses_probe")
  await rm(session, { recursive: true })
  await symlink(outside, session)
  const second = message("ses_probe", "msg_2")
  await assert.rejects(rosterAdmission({ client: nativeClient() }, options, second.hook, second.output), /outside the workspace/)
  assert.deepEqual(await readdir(outside), [], "nothing is written outside")
})

test("roster state never writes through a .nurel symlink that leaves the workspace", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  await symlink(outside, path.join(directory, ".nurel"))
  await assert.rejects(recordRoster(directory, teamRoster(teamRegistry())), /outside the workspace/)
  assert.deepEqual(await readdir(outside), [])
})

test("the roster plugin records the launch roster and never lets a failure block admission", async (t) => {
  const directory = await workspace(t)
  const registry = teamRegistry()
  const hooks = await rosterPlugin({ client: nativeClient() }, { registry: path.join(directory, "missing.json"), workspace: directory, coordinator: "nurel", launch: teamRoster(registry) })
  const broken = message("ses_a", "msg_1")
  await hooks["chat.message"](broken.hook, broken.output)
  assert.equal(broken.output.parts.length, 1)
  const first = path.join(directory, ".nurel", "team", "roster", "versions", "1.json")
  for (let attempt = 0; attempt < 100 && !await readFile(first, "utf8").then(() => true, () => false); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(JSON.parse(await readFile(first, "utf8")).version, 1)
})
