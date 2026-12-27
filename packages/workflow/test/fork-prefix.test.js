import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import cacheLayoutPlugin from "../src/cache-layout-plugin.js"
import generationPlugin from "../src/generation-plugin.js"
import { cacheLayoutStore } from "../src/cache-layout-store.js"
import { keptCutoffs, reasoningCutoffs } from "../src/generation-runtime.js"
import { inheritPrefix } from "../src/fork-prefix.js"
import { removeLast } from "./fixtures/remove-last.js"

const environment = (date) => `You are powered by the model named fixture.\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /workspace\n  Workspace root folder: /workspace\n  Is directory a git repo: yes\n  Platform: darwin\n  Today's date: ${date}\n</env>`
const body = (date, messages) => ({ model: "fixture", messages: [{ role: "system", content: `Shared policy\n${environment(date)}\nMore policy` }, ...messages],
  tools: [{ type: "function", function: { name: "read", parameters: {} } }] })

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fork-prefix-"))
  removeLast(t, directory)
  return directory
}

test("a fork keeps main's frozen environment block, so its request starts byte for byte like main's on a later day", async (t) => {
  const directory = await workspace(t)
  const store = await cacheLayoutStore(directory)
  const sent = new Map()
  const input = { directory: "/workspace", worktree: "/workspace", client: { session: { get: async ({ path: target }) => ({ data: { id: target.id, time: { created: store.created + 1 } } }) } } }
  const hooks = await cacheLayoutPlugin(input, { workspace: directory })
  const config = { provider: { fixture: { options: { fetch: async (_url, init) => { sent.set(new Headers(init.headers).get("x-session-affinity"), JSON.parse(init.body)); return new Response("ok") } } } } }
  await hooks.config(config)
  const send = (session, request) => config.provider.fixture.options.fetch("http://fixture.invalid/v1/chat/completions", { headers: { "x-session-affinity": session }, body: JSON.stringify(request) })
  const history = [{ role: "user", content: "Build the game." }, { role: "assistant", content: "Built it." }]
  const question = { role: "user", content: "[Side question · /btw] What does score() return?" }
  // Main first ran yesterday, so its environment block is frozen with yesterday's date.
  await send("ses_main", body("Sun Oct 11 2026", history))
  await inheritPrefix({ workspace: directory, parentID: "ses_main", childID: "ses_fork", messages: async () => [] })
  await send("ses_fork", body("Mon Oct 12 2026", [...history, question]))
  assert.deepEqual(sent.get("ses_fork").messages.slice(0, 3), sent.get("ses_main").messages, "system, first user message and history are main's bytes")
  // Admitted on its own, a fork takes today's block: its first user message no longer matches.
  await send("ses_alone", body("Mon Oct 12 2026", [...history, question]))
  assert.notDeepEqual(sent.get("ses_alone").messages[1], sent.get("ses_main").messages[1])
  assert.equal((await store.load("ses_fork")).block, (await store.load("ses_main")).block)
})

test("a fork takes main's reasoning cutoff, moved to its own copy of that message, so the same reasoning is left out", async (t) => {
  const directory = await workspace(t)
  const model = { providerID: "lan", modelID: "glm" }
  const conversation = (session, ids) => [
    { info: { id: ids[0], sessionID: session, role: "user", model }, parts: [{ type: "text", text: "Goal" }] },
    { info: { id: ids[1], sessionID: session, role: "assistant" }, parts: [{ type: "reasoning", text: "old thinking" }, { type: "text", text: "Answer" }] },
    { info: { id: ids[2], sessionID: session, role: "user", model }, parts: [{ type: "text", text: "Next" }] },
    { info: { id: ids[3], sessionID: session, role: "assistant" }, parts: [{ type: "reasoning", text: "current thinking" }, { type: "text", text: "Working" }] },
  ]
  const main = conversation("ses_main", ["msg_a", "msg_b", "msg_c", "msg_d"])
  // The runtime copies main's messages under new, ascending ids.
  const fork = conversation("ses_fork", ["msg_w", "msg_x", "msg_y", "msg_z"])
  const cutoffs = reasoningCutoffs(directory)
  const prunes = reasoningCutoffs(directory, "prune-cutoffs")
  await cutoffs.write("ses_main", "msg_c")
  await prunes.write("ses_main", "msg_b")
  await inheritPrefix({ workspace: directory, parentID: "ses_main", childID: "ses_fork", messages: async (id) => id === "ses_main" ? main : fork })
  assert.equal(await cutoffs.read("ses_fork"), "msg_y")
  assert.equal(await prunes.read("ses_fork"), "msg_x", "the prune cutoff moves to the fork's copy of its message too")
  const plugin = await generationPlugin({}, { models: { "lan/glm": { reasoningRetention: "all", context: 32768 } }, providers: [], workspace: directory })
  const rendered = async (messages) => {
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    return output.messages.map((message) => message.parts)
  }
  const side = { info: { id: "msg_zz", sessionID: "ses_fork", role: "user", model }, parts: [{ type: "text", text: "[Side question · /btw] Why?", metadata: { nurelSide: true } }] }
  assert.deepEqual((await rendered([...fork, side])).slice(0, -1), await rendered(main))
  assert.deepEqual((await rendered(main))[1].map((part) => part.type), ["text"], "main leaves out the reasoning before its cutoff")
  await inheritPrefix({ workspace: directory, parentID: "ses_none", childID: "ses_other", messages: async () => { throw new Error("main has no cutoff, so nothing is listed") } })
  assert.equal(await cutoffs.read("ses_other"), undefined)
})

// The generation plugin kept every session's cutoffs in memory for as long as its Instance ran.
test("the cutoffs a process keeps in memory are those of the sessions it used last; another is read from the store again", async (t) => {
  const directory = await workspace(t)
  const store = reasoningCutoffs(directory)
  const reads = []
  const kept = keptCutoffs({ read: (sessionID) => { reads.push(sessionID); return store.read(sessionID) }, write: store.write }, 2)
  await kept.write("ses_a", "msg_a")
  await kept.write("ses_b", "msg_b")
  assert.equal(await kept.read("ses_a"), "msg_a")
  await kept.write("ses_c", "msg_c")
  assert.deepEqual(reads, [], "kept while among the most recent")
  assert.deepEqual([await kept.read("ses_a"), await kept.read("ses_c"), await kept.read("ses_b")], ["msg_a", "msg_c", "msg_b"])
  assert.deepEqual(reads, ["ses_b"], "the least recent went, and its value comes back from the store")
})
