import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { CAPABILITIES, EVENTS, RUNTIME, runtimeProfile, useRuntime } from "../src/engine/index.js"
import { capabilityProfile, eventsAndDisposal, findPluginModules } from "../src/runtime-verify.js"
import { createSessionWatchProbe } from "../src/runtime-probe/session-watch.js"
import { sessionEvents } from "./fixtures/session-events.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-verify-contract-"))
  removeLast(t, directory)
  return directory
}

async function manifest(directory, version) {
  await mkdir(path.join(directory, RUNTIME.pluginPackage), { recursive: true })
  await writeFile(path.join(directory, RUNTIME.pluginPackage, "package.json"), JSON.stringify({ version }))
}

test("candidate verification refuses an explicit plugin API of a different version", async t => {
  const directory = await folder(t)
  await manifest(directory, "1.4.3")
  await assert.rejects(findPluginModules(path.join(directory, "runtime"), directory, "1.19.3"), /1\.19\.3.*1\.4\.3|1\.4\.3.*1\.19\.3/)
})

test("candidate verification skips a nearby mismatched API and finds its own version", async t => {
  const directory = await folder(t)
  await manifest(path.join(directory, "bin/node_modules"), "1.4.3")
  await manifest(path.join(directory, "node_modules"), "1.19.3")
  assert.deepEqual(await findPluginModules(path.join(directory, "bin/runtime"), undefined, "1.19.3"),
    { directory: path.join(directory, "node_modules"), version: "1.19.3" })
})

test("candidate verification accepts an explicit matching plugin API", async t => {
  const directory = await folder(t)
  await manifest(directory, RUNTIME.version)
  assert.deepEqual(await findPluginModules(path.join(directory, "runtime"), directory, RUNTIME.version), { directory, version: RUNTIME.version })
})

// C0 holds only when the candidate's version has a profile of its own and the plugins inside the
// runtime chose that profile, both when told the version and when asking the runtime.
test("C0 passes a known version whose plugins chose its profile, and names every way it can be wrong", async () => {
  const report = (version) => ({ version, profile: runtimeProfile(version) })
  const probed = (told, asked) => ({ probe: [{ type: "init", told, asked }] })
  const right = { profile: "1.19", version: "1.19.3" }
  const measured = { profile: "1.19", version: RUNTIME.version }
  assert.deepEqual(await capabilityProfile(probed(measured, measured), report(RUNTIME.version)), { ok: true, detail: `${RUNTIME.version} runs as runtime 1.19, in the plugins too (told and asked)` })
  // Another patch has the profile, not the measurement of the runtime strings NurelCode reads.
  assert.deepEqual(await capabilityProfile(probed(right, right), report("1.19.3")), { ok: false,
    detail: "1.19.3 was not measured: it runs as runtime 1.19, but the strings NurelCode reads in its output were measured on other versions; run test/runtime-canary.test.js on it (NURELCODE_TEST_OPENCODE) and add it to the measured versions" })
  const newer = { profile: "1.19", version: "1.27.0" }
  const unknown = await capabilityProfile(probed(newer, newer), report("1.27.0"))
  assert.equal(unknown.ok, false)
  assert.match(unknown.detail, /^no profile for 1\.27\.0: newer than every profile, checked as runtime 1\.19/)
  const pinned = { profile: "1.4", version: undefined }
  assert.equal((await capabilityProfile(probed(pinned, measured), report(RUNTIME.version))).detail, `told ${RUNTIME.version}, the plugins chose runtime 1.4 for undefined`)
  assert.match((await capabilityProfile(probed(measured, pinned), report(RUNTIME.version))).detail, /^asking the runtime, the plugins chose runtime 1\.4/)
  assert.deepEqual(await capabilityProfile({ probe: [] }, report(RUNTIME.version)), { ok: false, detail: "the probe plugin never loaded" })
})

function trace(project, entries = []) {
  const probe = [{ type: "event", sessionID: "ses_main", directory: project }, { type: "request", directory: project, at: 100 },
    ...entries, { type: "dispose", directory: project, at: 101 }]
  return { main: "ses_main", probe, trace: [...probe, { type: "boundary", via: CAPABILITIES.disposedEvent ? "event" : "hook", directory: project }], exited: 102 }
}

test("C9 refuses main-directory lifecycle evidence without a selected foreign session", async () => {
  const result = await eventsAndDisposal(trace("/private/probe"), { project: "/private/probe" })
  assert.equal(result.ok, false)
  assert.match(result.detail, /second.directory|watch/i)
})

test("C9 refuses a foreign target without its own watcher completion and disposal", async () => {
  const target = { sessionID: "ses_foreign", directory: "/private/probe/watch-probe" }
  for (const entries of [
    [{ type: "watch-target", target, scope: CAPABILITIES.eventScope }],
    [{ type: "watch-target", target, scope: CAPABILITIES.eventScope }, { type: "watch-event", sessionID: "ses_other", kind: EVENTS.idle }, { type: "watch-disposed", target, error: null }],
    [{ type: "watch-target", target, scope: CAPABILITIES.eventScope }, { type: "watch-event", sessionID: target.sessionID, kind: EVENTS.idle }],
  ]) assert.equal((await eventsAndDisposal(trace("/private/probe", entries.map(entry => ({ ...entry, directory: "/private/probe" }))), { project: "/private/probe" })).ok, false)
})

;["1.4.3", "1.19.3"].forEach(version => test(`the production watcher probe supplies C9 evidence for ${version}`, { timeout: 3000 }, async t => {
  const previous = CAPABILITIES.version ?? RUNTIME.version
  useRuntime(version)
  t.after(() => useRuntime(previous))
  const directory = await folder(t)
  const records = []
  const target = { id: "ses_foreign", directory: path.join(directory, "watch-probe") }
  const events = sessionEvents(directory)
  const client = { ...events.client, session: {
    create: async args => { assert.equal(args.query.directory, target.directory); return { data: target } },
    prompt: async args => {
      assert.equal(args.path.id, target.id)
      assert.equal(args.query.directory, target.directory)
      await events.emit("session.idle", { sessionID: "ses_other" }, target.directory)
      await events.emit("session.status", { sessionID: target.id, status: { type: "idle" } }, target.directory)
      return { data: {} }
    },
  } }
  const probe = createSessionWatchProbe({ directory, client }, async entry => records.push({ ...entry, directory }))
  t.after(() => probe.dispose())
  await events.emit("server.connected")
  await probe.run({ agent: "probe-child", prompt: "Private injected prompt" })
  await probe.dispose()
  await probe.dispose()
  assert.deepEqual(records.map(entry => entry.type), ["watch-target", "watch-event", "watch-disposed"])
  assert.equal(records[1].sessionID, target.id)
  assert.equal((await eventsAndDisposal(trace(directory, records), { project: directory })).ok, true)
}))

test("the watcher probe refuses a session returned from the main directory", async t => {
  const directory = await folder(t)
  const probe = createSessionWatchProbe({ directory, client: { session: { create: async () => ({ data: { id: "ses_wrong", directory } }),
    prompt: async () => assert.fail("An unbound session must never receive a prompt") } } }, async () => {}, { eventScope: "global" })
  t.after(() => probe.dispose())
  await assert.rejects(probe.run({ agent: "probe-child", prompt: "Unused" }), /second directory/)
})

test("the watcher probe waits for the real injected stream and aborts it on disposal", { timeout: 2000 }, async t => {
  const directory = await folder(t)
  const state = { emit: undefined, finished: undefined, signal: undefined }
  const emit = new Promise(resolve => { state.emit = resolve })
  const finished = new Promise(resolve => { state.finished = resolve })
  const target = { id: "ses_stream", directory: path.join(directory, "watch-probe") }
  const records = []
  const probe = createSessionWatchProbe({ directory, client: {
    global: { event: async args => { state.signal = args.signal; return { stream: { async *[Symbol.asyncIterator]() {
      try {
        yield { directory, payload: { type: "server.connected", properties: {} } }
        await emit
        yield { directory: target.directory, payload: { type: "session.idle", properties: { sessionID: target.id } } }
        await new Promise(resolve => state.signal.aborted ? resolve() : state.signal.addEventListener("abort", resolve, { once: true }))
      } finally { state.finished() }
    } } } } },
    session: { create: async () => { assert.ok(state.signal); return { data: target } }, prompt: async () => { state.emit(); return { data: {} } } },
  } }, async entry => records.push(entry), { eventScope: "directory" })
  t.after(() => probe.dispose())
  await probe.run({ agent: "probe-child", prompt: "Private stream" })
  await probe.dispose()
  await finished
  assert.equal(state.signal.aborted, true)
  assert.equal(records.find(entry => entry.type === "watch-event").eventDirectory, target.directory)
})
