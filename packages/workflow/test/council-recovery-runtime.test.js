import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { teamStore } from "../src/team-store.js"
import { listConsultations, listTurns, listPosts, readConsultation } from "../src/council-store.js"
import { readLane } from "../src/team-transport.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { councilGateway, councilUntil } from "./fixtures/council-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const mode of ["restart", "manual", "unreachable", "slow", "post-wait", "contention", "driver", "abort", "abort-post"]) test(`installed runtime: council ${mode} recovery and reasons`, { skip: !executable, timeout: 120000 }, async (t) => {
  await withRuntimeFixture({ name: `council-${mode}`, timeout: 110000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "tmp"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    await writeFile(path.join(project, "fixture.txt"), "Private fixture remains unchanged.\n")
    for (const args of [["init", "-q", "-b", "main"], ["add", "fixture.txt"], ["-c", "user.name=Council fixture", "-c", "user.email=fixture@invalid.example", "-c", "commit.gpgsign=false", "commit", "-qm", "Private fixture base"]])
      execFileSync("git", args, { cwd: project })
    const original = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" })
    const store = await teamStore(project)
    const gateway = await councilGateway(store, mode)
    t.after(() => gateway.close())
    const model = (id) => ({ id, tools: true, context: 65536, contextMode: "manual" })
    const registry = { version: 1, main: "fixture/main", providers: {
      fixture: { kind: "openai-compatible", baseURL: `${gateway.main}/v1`, models: { main: model("main"), coder: model("coder") } },
      member: { kind: "openai-compatible", baseURL: `${gateway.member}/v1`, ...(["restart", "abort", "abort-post"].includes(mode) ? { contextSource: "llama.cpp", parallelSlots: 2 } : {}),
        models: { second: { ...model("second"), ...["restart", "abort", "abort-post"].includes(mode) ? { slot: 0 } : {} }, coder: model("coder") } },
    }, specialists: { coder: { kind: "agent", role: "coder", enabled: true, model: mode === "contention" ? "member/coder" : "fixture/coder", description: "Private coder", profile: "Private fixture" } },
    team: { concurrency: { [gateway.main]: 3, [gateway.member]: mode === "contention" ? 1 : 2 } },
    council: { members: { first: { enabled: true, model: "fixture/main", description: "Private first member", forkContext: true },
      second: { enabled: true, model: "member/second", description: "Private cold member" } }, settings: { postsPerMember: 1 } } }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const saved = await readFile(filename, "utf8")
    const config = buildConfig(registry, filename, project)
    config.plugin.push([new URL("./fixtures/request-fetch-plugin.js", import.meta.url).href, {}])
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache", TMPDIR: "tmp" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file",
      SHELL: "/bin/sh", ENV: "/dev/null", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
    const owned = []
    const serve = async () => {
      const port = await freePort()
      const stop = new AbortController()
      const server = { base: `http://127.0.0.1:${port}`, stop, result: null, error: null }
      server.running = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: `serve-${owned.length}`, timeout: 95000, stop: stop.signal })
        .then((result) => { server.result = result }, (error) => { server.error = error })
      owned.push(server)
      await councilUntil(async () => {
        if (server.error) throw server.error
        return fetch(`${server.base}/session`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false)
      })
      return server
    }
    const api = async (server, method, route, body) => {
      const response = await fetch(`${server.base}${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) })
      const text = await response.text()
      assert.ok(response.ok, `${method} ${route}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    }
    const checkpoints = []
    const turns = async (id) => (await listTurns(store, id)).filter((turn) => turn.member === "second")
    let server
    try {
      server = await serve()
      const main = await api(server, "POST", "/session", {})
      await api(server, "POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Run the bounded private council." }] })
      const consultation = (await listConsultations(store))[0]
      assert.ok(consultation)
      if (["restart", "manual"].includes(mode)) {
        await councilUntil(() => gateway.state.held?.request.turn?.kind === "discussion")
        const interrupted = gateway.state.held.request.turn
        checkpoints.push(await readConsultation(store, consultation.id))
        server.stop.abort()
        await server.running
        server = await serve()
        await api(server, "POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Observe the restarted private council." }] })
        await councilUntil(async () => (await readConsultation(store, consultation.id)).finishedAt)
        const resumed = await turns(consultation.id)
        assert.equal(resumed.find((turn) => turn.n === interrupted.n).status, "interrupted")
        assert.equal(gateway.state.requests.filter((entry) => entry.turn?.messageID === interrupted.messageID).length, 1, "the interrupted input is never resent")
        assert.equal(resumed.find((turn) => turn.kind === "closing").status, mode === "manual" ? "failed" : "posted")
        if (mode === "manual") assert.match(resumed.find((turn) => turn.kind === "closing").reason, /server reconciliation is required/)
      }
      if (["abort", "abort-post"].includes(mode)) {
        await councilUntil(() => gateway.state.held?.request.turn?.kind === "discussion")
        const interrupted = gateway.state.held.request.turn
        checkpoints.push(await readConsultation(store, consultation.id))
        await api(server, "POST", `/session/${gateway.state.held.request.actor.sessionID}/abort`)
        await councilUntil(async () => (await readConsultation(store, consultation.id)).finishedAt)
        const resumed = await turns(consultation.id)
        assert.equal(resumed.find((turn) => turn.n === interrupted.n).status, mode === "abort-post" ? "posted" : "interrupted")
        assert.equal(gateway.state.requests.filter((entry) => entry.turn?.messageID === interrupted.messageID).length, mode === "abort-post" ? 2 : 1, "the interrupted input is never resent")
        assert.equal(resumed.find((turn) => turn.kind === "closing").status, "posted")
      }
      if (["slow", "post-wait", "driver"].includes(mode)) {
        await councilUntil(() => gateway.state.held?.request.turn?.kind === "discussion")
        await councilUntil(async () => (await turns(consultation.id)).some((turn) => turn.kind === "discussion" && new RegExp(mode === "post-wait" ? "post was received" : "request is running").test(turn.reason)))
        checkpoints.push(await readConsultation(store, consultation.id))
        if (mode === "post-wait") assert.ok((await listPosts(store, consultation.id)).some((post) => post.turn === gateway.state.held.request.turn.n))
        if (mode === "driver") {
          const held = await readConsultation(store, consultation.id)
          const other = await serve()
          await api(other, "POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Observe the other live council driver." }] })
          const unchanged = await readConsultation(store, consultation.id)
          assert.deepEqual(unchanged.driver, held.driver, "another live runtime cannot steal the driver even when its own status map is idle")
          assert.equal(gateway.state.requests.filter((entry) => entry.turn?.messageID === gateway.state.held.request.turn.messageID).length, 1)
        }
        gateway.release()
      }
      if (mode === "contention") {
        await councilUntil(async () => (await listTurns(store, consultation.id)).some((turn) => /queued, waiting for server capacity/.test(turn.reason ?? "")))
        checkpoints.push(await readConsultation(store, consultation.id))
        assert.equal(gateway.state.held.request.actor.role, "coder", "a real Native coder owns the server opening")
        gateway.release()
      }
      await councilUntil(async () => (await readConsultation(store, consultation.id)).finishedAt, 30000)
      const done = await readConsultation(store, consultation.id)
      const completed = await listTurns(store, consultation.id)
      if (mode === "unreachable") {
        const failed = completed.find((turn) => turn.member === "second" && turn.kind === "discussion")
        assert.equal(failed.status, "failed")
        assert.match(failed.reason, /failed after 3 attempts/)
        assert.doesNotMatch(failed.error, /active or queued generation/)
        assert.equal(completed.some((turn) => turn.member === "second" && turn.kind === "closing"), false)
      } else if (mode !== "manual") assert.ok(done.result.members.every((member) => member.reported), JSON.stringify(done.result))
      assert.ok(completed.every((turn) => typeof turn.reason === "string" && turn.reason.length > 0))
      assert.deepEqual(gateway.state.errors, [])
      if (mode === "contention") {
        const task = (await store.tasks())[0]
        if (!["cancelled", "failed", "timed-out"].includes(task.state)) {
          gateway.state.cancel = task.id
          await api(server, "POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "End the private lane occupant." }] })
        }
        assert.ok(["cancelled", "failed", "timed-out"].includes((await store.task(task.id)).state))
      }
      const lane = await store.withStoreLock((transaction) => readLane(transaction, `${new URL(gateway.member).host}${["restart", "abort", "abort-post"].includes(mode) ? "#0" : ""}`))
      assert.equal(lane?.leases.length ?? 0, mode === "manual" ? 1 : 0, "only unverified manual work remains quarantined")
      if (mode === "manual") assert.equal(lane.leases[0].state, "unknown")
      assert.equal(lane?.queue.length ?? 0, 0)
      assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }), original)
      assert.equal(await readFile(path.join(project, "fixture.txt"), "utf8"), "Private fixture remains unchanged.\n")
      assert.equal(await readFile(filename, "utf8"), saved)
      await writeFile(path.join(directory, "council-evidence.json"), JSON.stringify({ mode, done, turns: completed, checkpoints, requests: gateway.state.requests.map((entry) => ({ sessionID: entry.actor.sessionID, role: entry.actor.role, member: entry.actor.member, turn: entry.turn?.n, kind: entry.turn?.kind, step: entry.step })) }, null, 2) + "\n")
      t.diagnostic(`Private ${mode} evidence: ${directory}`)
    } finally {
      await gateway.close()
      for (const child of owned) { child.stop.abort(); await child.running; if (child.error) throw child.error }
    }
  })
})
