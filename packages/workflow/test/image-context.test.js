import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { budgetImages, imageSlots, keptImages, promptImages } from "../src/image-context.js"
import { addImage, readLibrary, updateImage } from "../src/image-library.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

// A session's messages as the runtime hands them to a plugin: a user's pasted image is a file part,
// an image a tool returned is an attachment of its completed tool part.
const user = (id, ...parts) => ({ info: { id, role: "user", sessionID: "ses" }, parts: parts.map((part, index) => ({ id: `${id}-${index}`, sessionID: "ses", messageID: id, ...part })) })
const assistant = (id, ...parts) => ({ info: { id, role: "assistant", sessionID: "ses" }, parts: parts.map((part, index) => ({ id: `${id}-${index}`, sessionID: "ses", messageID: id, ...part })) })
const pasted = (name) => ({ type: "file", mime: "image/png", filename: name, url: `data:image/png;base64,${Buffer.from(name).toString("base64")}` })
const read = (name) => ({ type: "tool", tool: "read", callID: `call-${name}`, state: { status: "completed", input: { filePath: name }, output: "Image read successfully",
  attachments: [{ type: "file", mime: "image/png", url: `data:image/png;base64,${Buffer.from(name).toString("base64")}` }] } })
const text = (value) => ({ type: "text", text: value })
const keyOf = (slot) => Buffer.from(slot.url.slice(slot.url.indexOf(",") + 1), "base64").toString()
const apply = (messages, live) => budgetImages(messages, { live, keys: imageSlots(messages).map(keyOf), note: (slot, why) => `<${why} ${keyOf(slot)}>` })
const shownIn = (messages) => imageSlots(messages).map(keyOf)

test("past the budget older images go half the budget at a time, so the cached prefix changes every few images", () => {
  assert.deepEqual(Array.from({ length: 10 }, (_, index) => keptImages(index + 1, 4)), [1, 2, 3, 4, 3, 4, 3, 4, 3, 4])
  assert.deepEqual(Array.from({ length: 6 }, (_, index) => keptImages(index + 1, 1)), [1, 1, 1, 1, 1, 1])
  assert.deepEqual(Array.from({ length: 8 }, (_, index) => keptImages(index + 1, 3)), [1, 2, 3, 2, 3, 2, 3, 2])
})

test("the newest images stay in full, older ones and repeats become their notes, and nothing else changes", () => {
  const messages = [
    user("u1", text("look"), pasted("a")),
    assistant("a1", read("b"), read("c")),
    assistant("a2", read("a"), read("d")),
    user("u2", text("and this"), pasted("e")),
    assistant("a3", read("f"), text("done")),
  ]
  const before = structuredClone(messages)
  const budgeted = apply(messages, 4)
  assert.deepEqual(messages, before, "the input is never changed")
  // Six distinct images (a b c d e f; the second a is a repeat): the user's a and e stay, and of the
  // four tools returned keptImages(4, 2) = 2.
  assert.deepEqual(shownIn(budgeted), ["a", "d", "e", "f"])
  assert.equal(budgeted[1].parts[0].state.output, "Image read successfully\n<swapped b>")
  assert.deepEqual(budgeted[1].parts[0].state.attachments, [])
  assert.equal(budgeted[2].parts[0].state.output, "Image read successfully\n<repeat a>")
  // Past the user's share of the budget their oldest image steps out too.
  const swapped = apply([user("u0", pasted("z")), user("u00", pasted("y")), assistant("a0", read("z")), ...messages], 4)
  assert.equal(swapped[0].parts[0].type, "text")
  assert.equal(swapped[0].parts[0].text, "<swapped z>")
  assert.equal(swapped[0].parts[0].id, "u0-0", "a user's image becomes a text part in its place")
  assert.equal(swapped[2].parts[0].state.output, "Image read successfully\n<swapped z>", "a repeat of a swapped image is its note too")
  assert.equal(budgeted[4], messages[4], "a message without changes is the same object")
  assert.deepEqual(apply(messages, 4), budgeted, "the same input gives the same output")
  // Within the budget a repeat of a shown image is a note: later mentions are references.
  const repeated = apply([user("u1", pasted("a")), assistant("a1", read("a"))], 4)
  assert.deepEqual(shownIn(repeated), ["a"])
  assert.equal(repeated[1].parts[0].state.output, "Image read successfully\n<repeat a>")
})

test("a user's newest message keeps all its images as pasted, repeats too, whatever the budget; an earlier copy stays as it was", () => {
  const messages = [assistant("a0", read("x")), assistant("a1", read("a")), user("u1", pasted("a"), pasted("b"), pasted("c"), pasted("a"), pasted("a"))]
  assert.deepEqual(shownIn(apply(messages, 2)), ["a", "a", "b", "c", "a", "a"])
  assert.equal(apply(messages, 2)[0].parts[0].state.output, "Image read successfully\n<swapped x>")
  assert.equal(apply(messages, 2)[1], messages[1], "the earlier copy the last request sent in full is sent the same")
})

// Reproduced: an image pasted again had turn 1's copy made the repeat on the turn it came back, and
// in full again on the next, so a server's prompt cache read the whole session again twice.
test("pasting an image again changes no bytes of the turns before it, on its turn or the next", () => {
  const serialized = (messages, count) => JSON.stringify(apply(messages, 4).slice(0, count))
  const before = [user("u1", text("match this"), pasted("ref")), assistant("a1", read("s1"), text("first try")), user("u2", text("closer")), assistant("a2", read("s2"))]
  const pasting = [...before, user("u3", text("again, this one"), pasted("ref"))]
  const after = [...pasting, assistant("a3", read("s3")), user("u4", text("good"))]
  assert.equal(serialized(pasting, before.length), serialized(before, before.length), "the turn that pastes it again")
  assert.equal(serialized(after, before.length), serialized(before, before.length), "the turn after it")
  assert.equal(serialized(after, pasting.length), serialized(pasting, pasting.length), "and the paste itself stays as it was sent")
  assert.deepEqual(shownIn(apply(pasting, 4)).filter((key) => key === "ref"), ["ref", "ref"], "the latest paste is shown in full")
})

test("the user's images outlast screenshots, renders and reads, which step out first; the newest of those keeps a place", () => {
  // A reference pasted early, then an iteration loop of screenshots: the reference stays in full.
  const loop = [user("u1", text("make it look like this"), pasted("ref")), assistant("a1", read("s1"), read("s2"), read("s3")), user("u2", text("closer")), assistant("a2", read("s4"), read("s5"))]
  const budgeted = apply(loop, 4)
  assert.deepEqual(shownIn(budgeted), ["ref", "s3", "s4", "s5"])
  assert.equal(budgeted[1].parts[0].state.output, "Image read successfully\n<swapped s1>")
  // The user's images step out only for newer ones of the user's beyond the budget, half the budget at a time.
  const pastes = [user("u1", pasted("p1")), user("u2", pasted("p2")), user("u3", pasted("p3")), user("u4", pasted("p4")), user("u5", text("next")), assistant("a1", read("s1"))]
  assert.deepEqual(shownIn(apply(pastes, 4)), ["p3", "p4", "s1"])
  assert.deepEqual(shownIn(apply(pastes.slice(0, 5), 4)), ["p1", "p2", "p3", "p4"], "without tool images the user's take the whole budget")
  assert.deepEqual(shownIn(apply(loop, 1)), ["s5"], "a budget of one shows what the agent looked at last")
})

test("an image the user pastes gets their priority even when a tool introduced its content first", () => {
  const messages = [assistant("a0", read("ref")), user("u1", pasted("ref")),
    assistant("a1", ...["s1", "s2", "s3", "s4", "s5", "s6"].map(read)), user("u2", text("closer"))]
  const budgeted = apply(messages, 4)
  assert.ok(shownIn(budgeted).includes("ref"))
  assert.ok(shownIn(budgeted).includes("s6"))
  assert.ok(new Set(shownIn(budgeted)).size <= 4)
  assert.equal(budgeted[0], messages[0], "the first copy stays in its place for the cached prefix")
  assert.equal(budgeted[1], messages[1], "and the user's copy as it was pasted")
})

test("pasting an older reference again renews its priority without moving its first pixels", () => {
  const messages = [user("u1", pasted("p1")), user("u2", pasted("p2")), user("u3", pasted("p3")), user("u4", pasted("p4")),
    user("u5", pasted("p1")), user("u6", text("use this reference")), assistant("a1", read("s1"))]
  const budgeted = apply(messages, 4)
  assert.deepEqual(shownIn(budgeted), ["p1", "p4", "p1", "s1"])
  assert.equal(budgeted[0], messages[0])
  assert.equal(budgeted[4], messages[4], "the paste stays as it was sent while it was the newest")
})

test("the newest tool image keeps its place when it repeats older tool or user content", () => {
  for (const origin of [assistant("a0", read("ref")), user("u0", pasted("ref"))]) {
    const messages = [origin, assistant("a1", ...["s1", "s2", "s3", "s4", "s5", "s6"].map(read)),
      user("u1", text("view the original again")), assistant("a2", read("ref"))]
    for (const live of [1, 2, 3, 4, 5]) {
      const budgeted = apply(messages, live)
      assert.ok(shownIn(budgeted).includes("ref"), `budget ${live}, original ${origin.info.role}`)
      assert.ok(shownIn(budgeted).length <= live)
      assert.equal(budgeted[0], origin, "an already retained first copy stays in place")
    }
  }
})

test("a prompt's IMG ids and #tags name library images; asking to look at one is seen", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-prompt-images-")))
  removeLast(t, workspace)
  const plane = await addImage(workspace, solidPNG(8, 8, [1, 1, 1]), { source: "render" })
  const hero = await addImage(workspace, solidPNG(8, 8, [2, 2, 2]), { source: "generated" })
  const login = await addImage(workspace, solidPNG(8, 8, [3, 3, 3]), { source: "screenshot" })
  await updateImage(workspace, hero.hash, { tags: ["hero"] })
  await updateImage(workspace, login.hash, { caption: { status: "done", text: "Login", tags: ["login"], model: "m", at: 1 } })
  const library = await readLibrary(workspace)
  const named = promptImages(`Compare ${plane.id.toLowerCase()} with #hero, look at ${login.id}; #123 and color #fff are not tags. IMG-ffffff is unknown. Again ${plane.id}`, library)
  assert.deepEqual(named.images.map((item) => [item.record.id, item.named, item.look]), [[plane.id, plane.id.toLowerCase(), false], [hero.id, "#hero", false], [login.id, login.id, true]])
  assert.deepEqual(named.unknown, ["IMG-ffffff"])
  assert.deepEqual(promptImages("the #login screen", library).images.map((item) => item.record.id), [login.id], "a caption's tag names it when no user tag does")
  assert.deepEqual(promptImages("# Heading\nsee issue #12", library).images, [])
})
