import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import { newRegistry, addEndpoint, serverProvider } from "../src/endpoint-setup.js"
import { setUpGateway } from "../src/connect-command.js"
import { updateTeam } from "../src/team-config.js"
import { KEY, changed, fakeGateway, folder, gatewayRegistry, vacantURL } from "./fixtures/nurel-gateway.js"

// connect's steps as the UI's /connect runs them (src/ui/connect-dialog.jsx): every decision through
// io, keys read from and saved to the env and store given, never this machine's.

// A key store in memory, and io answering connect's questions from lists.
const memoryStore = () => {
  const values = new Map()
  return { where: "the test store", values, get: async (name) => values.get(name), set: async (name, value) => { values.set(name, value) } }
}
const answering = ({ keys = [], answers = {}, env = {}, store = memoryStore() } = {}) => {
  const seen = { keys: [], asked: [], written: [] }
  return {
    seen, env, store, retry: true,
    key: async (provider, refused) => {
      seen.keys.push({ name: provider.apiKeyEnv, refused })
      return keys.shift() ?? ""
    },
    ask: async (question, choice) => {
      seen.asked.push({ question, choice })
      const answer = Object.entries(answers).find(([pattern]) => new RegExp(pattern).test(question))?.[1]
      if (answer instanceof Error) throw answer
      return answer ?? ""
    },
    write: (text) => { seen.written.push(text) },
  }
}

// A registry whose main runs on a server of its own, not the gateway.
async function localRegistry(filename) {
  const added = addEndpoint(await newRegistry(), { provider: serverProvider({ url: "http://127.0.0.1:9/v1" }), models: [{ id: "local-model", context: 32768 }], main: "local-model" })
  await saveRegistry(filename, added.registry)
  return added.registry
}

test("connect's shared steps take every decision from io: a refused key asked again, @main, the team's counts and the council, the registry backed up", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  await localRegistry(filename)
  const io = answering({ keys: ["nk-wrong", KEY], answers: { "^Make @main": "y", "coders": "3", "code reviewers": "1", "council members": "2" } })
  const done = await setUpGateway(gateway.url, {}, filename, directory, io)
  // The first key is refused: the gateway's word comes back with the second ask, and the accepted
  // key goes to the store and env given.
  assert.deepEqual(io.seen.keys.map((entry) => entry.name), ["NUREL_CONNECT_KEY", "NUREL_CONNECT_KEY"])
  assert.equal(io.seen.keys[0].refused, undefined)
  assert.match(io.seen.keys[1].refused, /refused the key in NUREL_CONNECT_KEY \(unauthorized/)
  assert.equal(io.store.values.get("NUREL_CONNECT_KEY"), KEY)
  assert.equal(io.env.NUREL_CONNECT_KEY, KEY)
  assert.ok(io.seen.written.includes("Saved NUREL_CONNECT_KEY in the test store.\n"))
  // The questions, with what a list needs to offer them.
  assert.deepEqual(io.seen.asked.map((entry) => entry.question.replace(/\s*\[.*$/, "")), [
    "Make @main (pennyroyal, 524,288 tokens, 12 parallel) the main model instead of local/local-model?", "How many coders?", "How many code reviewers?", "How many council members?"])
  assert.deepEqual(io.seen.asked.map((entry) => entry.choice), [{ confirm: true }, { suggested: 4, max: 16 }, { suggested: 1, max: 16 },
    { suggested: 3, max: 3, skip: true, labels: ["skeptic on local-model", "pragmatist on pr-262k", "inventor on pr-524k"] }])
  // Saved as the answers said, the previous registry backed up first. @main is this project's main;
  // the default, every other project's, stays.
  const saved = await loadRegistry(filename, directory)
  assert.deepEqual([done.main, done.created, done.providerID, saved.main, (await loadRegistry(filename)).main], [true, false, "nurel", "nurel/main", "local/local-model"])
  assert.deepEqual(Object.keys(saved.specialists).filter((name) => /^coder-/.test(name) && saved.specialists[name].enabled), ["coder-1", "coder-2", "coder-3"])
  assert.equal(saved.specialists["code-review"].enabled, true)
  assert.deepEqual(Object.entries(saved.council.members).filter(([, member]) => member.enabled).map(([name]) => name), ["skeptic", "pragmatist"])
  assert.match(done.backup, /workflow-before-connect-/)
  assert.ok((await readdir(path.dirname(done.backup))).some((name) => name === path.basename(done.backup)))
  assert.equal((await loadRegistry(done.backup)).main, "local/local-model", "the backup is the registry as it was")
  for (const text of [await readFile(filename, "utf8"), io.seen.written.join(""), JSON.stringify(io.seen.asked)]) assert.doesNotMatch(text, new RegExp(KEY))
  // Again, the key comes from env without a word, main stays on the gateway unasked, Enter keeps
  // the suggested count (the coders there now), and a council set up already is not asked about.
  const again = answering({ env: io.env, store: io.store })
  const second = await setUpGateway(gateway.url, {}, filename, directory, again)
  assert.deepEqual(again.seen.keys, [])
  assert.deepEqual(again.seen.asked.map((entry) => entry.choice), [{ suggested: 3, max: 16 }, { suggested: 1, max: 16 }])
  assert.deepEqual([second.main, second.registry.main], [false, "nurel/main"])
  assert.match(second.backup, /workflow-before-connect-/)
})

test("a key whose check the user cancelled is neither saved nor asked for again", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  await localRegistry(filename)
  const before = await readFile(filename, "utf8")
  // Esc while the gateway checks the key: the dialog is gone when the answer comes.
  const state = { cancelled: false }
  const right = { ...answering({ keys: [KEY] }), cancelled: () => state.cancelled }
  const key = right.key
  right.key = async (provider, refused) => { const typed = await key(provider, refused); state.cancelled = true; return typed }
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, right), (error) => error.cancelled === true)
  assert.equal(right.store.values.size, 0, "a key accepted after the user cancelled is not saved")
  state.cancelled = false
  const wrong = { ...answering({ keys: ["nk-wrong", KEY] }), cancelled: () => state.cancelled }
  const first = wrong.key
  wrong.key = async (provider, refused) => { const typed = await first(provider, refused); state.cancelled = true; return typed }
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, wrong), (error) => error.cancelled === true)
  assert.equal(wrong.seen.keys.length, 1, "a refused key does not reopen the dialog the user cancelled")
  assert.equal(await readFile(filename, "utf8"), before)
})

test("connect's shared steps keep main when asked to, save nothing when a question is cancelled, and stop after three refused keys", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  await localRegistry(filename)
  const before = await readFile(filename, "utf8")
  const cancelled = answering({ keys: [KEY], answers: { "^Make @main": "y", "coders": Object.assign(new Error("Cancelled; nothing was saved"), { cancelled: true }) } })
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, cancelled), (error) => error.cancelled === true)
  assert.equal(await readFile(filename, "utf8"), before, "nothing is saved before the last question")
  const refused = answering({ keys: ["nk-1", "nk-2", "nk-3", KEY] })
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, refused), /refused the key in NUREL_CONNECT_KEY/)
  assert.equal(refused.seen.keys.length, 3)
  assert.equal(refused.store.values.size, 0, "a refused key is never saved")
  const kept = answering({ env: { NUREL_CONNECT_KEY: KEY }, answers: { "^Make @main": "n", "coders": "0", "code reviewers": "0", "council members": "s" } })
  const done = await setUpGateway(gateway.url, {}, filename, directory, kept)
  assert.deepEqual([done.main, done.registry.main], [false, "local/local-model"])
  assert.equal(done.registry.council, undefined, "skip leaves the council to the first launch")
  assert.ok(done.registry.providers.nurel.models.main, "@main is still added for agents")
})

test("a URL where nothing answers names it and the ssh tunnel to a gateway bound to its localhost; one that answers as something else is not a gateway", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const io = answering()
  // A port nothing listens on: one the system gave a server that has closed since.
  const closed = createServer()
  closed.listen(0, "127.0.0.1")
  await once(closed, "listening")
  const port = closed.address().port
  await new Promise((resolve) => closed.close(resolve))
  await assert.rejects(setUpGateway(`http://127.0.0.1:${port}/v1`, {}, filename, directory, io), (error) => {
    assert.equal(error.root, `http://127.0.0.1:${port}`)
    assert.equal(error.unreachable, `Nothing answered at http://127.0.0.1:${port} (connection refused). If the gateway runs on another machine and listens only on its localhost, `
      + `tunnel it first: ssh -N -L ${port}:127.0.0.1:${port} HOST, then connect to http://127.0.0.1:${port}.`)
    assert.ok(error.message.endsWith(error.unreachable))
    return true
  })
  const server = createServer((request, response) => response.writeHead(404).end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  await assert.rejects(setUpGateway(url, {}, filename, directory, io), (error) => {
    assert.deepEqual([error.unreachable, error.notGateway], [undefined, true])
    assert.equal(error.message, `${url} is not a nurel gateway: GET /nurel/v1/hello did not answer as one. For a model server, use nurelcode endpoint add URL.`)
    return true
  })
  assert.deepEqual([io.seen.keys, io.seen.asked], [[], []])
})

// The team on the gateway (main on @main, two coders, a reviewer) as set up at an address it no
// longer answers at, the team's concurrency kept for that address. Nothing is asked: io without ask.
async function movedTeam(filename, old) {
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${old}/v1`
  registry.providers.nurel.apiKeyEnv = "MY_GATEWAY_KEY"
  const saved = updateTeam(validateRegistry(registry), { concurrency: [`${old}=4`] })
  await saveRegistry(filename, saved)
  return saved
}
const quiet = (env = { MY_GATEWAY_KEY: KEY, NUREL_CONNECT_KEY: KEY }) => ({ ...answering({ env }), ask: undefined })

test("the same gateway at a new address moves its provider there, with main, every coder and reviewer, its key and the team's settings; the old address is never needed", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  const old = await vacantURL()
  const before = await movedTeam(filename, old)
  // Any host may answer with a known gateway's id: the move, and the saved key, wait for the user's word,
  // which the question offers as no and a run without one refuses.
  const asked = answering({ env: { MY_GATEWAY_KEY: KEY } })
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, asked), /answers as nurel \(system\), which is set up at .*; nothing was sent to it and nothing changed/)
  assert.deepEqual(asked.seen.asked.map((entry) => entry.choice), [{ move: true }])
  assert.match(asked.seen.asked[0].question, /Did that gateway move here\? Yes sends it your saved key and moves everything on it here\. \[y\/N\] $/)
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, quiet()), /\(--yes without a terminal\)/)
  assert.ok(gateway.seen.every((request) => request.authorization === undefined), "the saved key went nowhere")
  const confirmed = answering({ env: { MY_GATEWAY_KEY: KEY }, answers: { "Did that gateway move here": "y" } })
  const done = await setUpGateway(gateway.url, {}, filename, directory, { ...confirmed, ask: (question, choice) => choice.move ? confirmed.ask(question, choice) : "" })
  const saved = await loadRegistry(filename)
  const host = new URL(gateway.url).host
  assert.equal(done.moved, `nurel (system) moved from ${new URL(old).host} to ${host}: main, 2 coders, 1 reviewer and 3 council members follow.`)
  assert.deepEqual(Object.keys(saved.providers), ["nurel"], "no second provider for the same gateway")
  assert.deepEqual([done.providerID, saved.providers.nurel.baseURL, saved.providers.nurel.apiKeyEnv], ["nurel", `${gateway.url}/v1`, "MY_GATEWAY_KEY"])
  assert.deepEqual(Object.keys(saved.providers.nurel.models), Object.keys(before.providers.nurel.models))
  assert.deepEqual([saved.main, ...["coder-1", "coder-2", "code-review"].map((name) => saved.specialists[name].model)], ["nurel/main", "nurel/coder", "nurel/coder", "nurel/reviewer"])
  assert.deepEqual(saved.team.concurrency, { [gateway.url]: 4 }, "the team's settings follow the gateway")
  assert.doesNotMatch(await readFile(filename, "utf8"), new RegExp(new URL(old).host), "nothing points at the old address")
  assert.equal((await loadRegistry(done.backup)).providers.nurel.baseURL, `${old}/v1`, "the previous registry is backed up")
})

test("a gateway split over two providers by an earlier connect heals: both move to the address it answers at, and main stays where it is", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  const old = await vacantURL()
  // An earlier connect at the new address added nurel-1 there and moved only main to it.
  const split = structuredClone(await movedTeam(filename, old))
  split.providers["nurel-1"] = { ...structuredClone(split.providers.nurel), baseURL: `${gateway.url}/v1` }
  split.main = "nurel-1/main"
  await saveRegistry(filename, validateRegistry(split))
  const done = await setUpGateway(gateway.url, {}, filename, directory, quiet())
  const saved = await loadRegistry(filename)
  assert.equal(done.moved, `nurel (system) moved from ${new URL(old).host} to ${new URL(gateway.url).host}: 2 coders and 1 reviewer follow.`, "main and the council it got are on nurel-1, at the new address already")
  assert.deepEqual(Object.entries(saved.providers).map(([id, provider]) => [id, provider.baseURL]), [["nurel", `${gateway.url}/v1`], ["nurel-1", `${gateway.url}/v1`]])
  assert.deepEqual([done.main, saved.main], [false, "nurel-1/main"], "main on the gateway's other provider is on this gateway already")
  assert.doesNotMatch(await readFile(filename, "utf8"), new RegExp(new URL(old).host), "no agent points at the old address")
})

test("a different gateway at a new address is set up as a provider of its own; a gateway saved without its id is known by its address", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const old = await vacantURL()
  await movedTeam(filename, old)
  const lab = await fakeGateway(t, { gateway: { id: "lab", name: "lab gateway" } })
  const added = await setUpGateway(lab.url, {}, filename, directory, quiet())
  assert.deepEqual([added.providerID, added.moved], ["nurel-1", undefined])
  assert.deepEqual(Object.entries(added.registry.providers).map(([id, provider]) => [id, provider.baseURL, provider.gateway.id]), [["nurel", `${old}/v1`, "nurel-system"], ["nurel-1", `${lab.url}/v1`, "lab"]])
  // Saved before providers kept their gateway's id: the provider at the address is the one, and keeps the id from now on.
  const gateway = await fakeGateway(t)
  const legacy = await gatewayRegistry()
  legacy.providers.nurel.baseURL = `${gateway.url}/v1`
  delete legacy.providers.nurel.gateway
  await saveRegistry(filename, validateRegistry(legacy))
  const known = await setUpGateway(gateway.url, {}, filename, directory, quiet())
  assert.deepEqual([known.providerID, known.moved, Object.keys(known.registry.providers), known.registry.providers.nurel.gateway.id], ["nurel", undefined, ["nurel"], "nurel-system"])
})

test("an unreachable gateway is named so with the fetch of Node and of the runtime the app runs in", async () => {
  const { unreachableHint } = await import("../src/connect-command.js")
  // Node's fetch: a TypeError whose cause names the code; the runtime's: the code on the error itself.
  const node = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:8088"), { code: "ECONNREFUSED" }) })
  const runtime = Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" })
  for (const error of [node, runtime])
    assert.equal(unreachableHint("http://10.0.0.9:8088", error), "Nothing answered at http://10.0.0.9:8088 (connection refused). If the gateway runs on another machine and listens only on its localhost, tunnel it first: ssh -N -L 8088:127.0.0.1:8088 10.0.0.9, then connect to http://127.0.0.1:8088.")
  assert.match(unreachableHint("http://10.0.0.9:8088", Object.assign(new Error("socket"), { code: "FailedToOpenSocket" })), /could not open a connection/)
  assert.equal(unreachableHint("http://10.0.0.9:8088", new Error("HTTP 404")), undefined, "an answer that is not a gateway is not unreachable")
})

test("reconnecting an existing gateway adds Creative without replacing the coding team", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const doc = structuredClone(changed())
  const gateway = await fakeGateway(t, { doc: () => doc })
  const first = answering({ keys: [KEY], answers: { "^How many coders": "2", "council members": "0" } })
  await setUpGateway(gateway.url, {}, filename, directory, first)
  doc.roles.creative = [...doc.roles.coder]
  doc.rev++
  const again = answering({ env: first.env, answers: { "creative coders": "1" } })
  const done = await setUpGateway(gateway.url, {}, filename, directory, again)
  assert.ok(again.seen.asked.some((item) => item.question.includes("creative coders")))
  assert.deepEqual(done.changes.creatives.added, ["creative"])
  const saved = await loadRegistry(filename, directory)
  assert.equal(saved.specialists.creative.model, "nurel/creative")
  assert.equal(saved.specialists.creative.role, "coder")
  assert.equal(saved.specialists["coder-2"].enabled, true)
  assert.equal(saved.specialists["code-review"].enabled, true)
})

test("a disabled gateway cannot be silently reconnected using its saved key", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const gateway = await fakeGateway(t)
  const registry = await localRegistry(filename)
  registry.disabledProviders = { prior: { ...(await gatewayRegistry()).providers.nurel, baseURL: gateway.url + "/v1" } }
  await saveRegistry(filename, registry)
  const io = answering({ env: { NUREL_CONNECT_KEY: KEY } })
  await assert.rejects(setUpGateway(gateway.url, {}, filename, directory, io), /Enable prior in \/providers/)
  assert.equal(gateway.seen.some((item) => item.url.includes("/connect")), false)
  assert.equal(io.seen.keys.length, 0)
})
