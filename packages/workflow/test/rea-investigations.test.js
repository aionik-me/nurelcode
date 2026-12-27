import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { reaInvestigations } from "../src/rea-investigations.js"
import { applyReaFeature } from "../src/rea-config.js"
import { saveReaSettings } from "../src/rea-settings.js"
import { buildConfig } from "../src/config.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { reaDockerFixture } from "./fixtures/rea-docker-fixture.js"
import reaPlugin from "../src/rea-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

const settings = { version: 1, enabled: true, agent: "code-review", image: "sha256:" + "a".repeat(64), timeoutMs: 10000 }
async function fixture(t, mode) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-rea-jobs-")))
  removeLast(t, workspace)
  const docker = await reaDockerFixture(workspace, mode)
  const options = { workspace, settings, runtime: { docker: docker.executable, uid: 501, gid: 20 } }
  const jobs = reaInvestigations(options)
  t.after(() => jobs.dispose())
  return { workspace, docker, jobs, options }
}

test("optional REA leaves disabled config identical and scopes enabled tools to one existing reviewer", async (t) => {
  const f = await fixture(t)
  const registry = teamRegistry()
  const base = buildConfig(registry, "/tmp/registry.json", f.workspace)
  assert.equal(await applyReaFeature(base, registry, f.workspace), base)
  await saveReaSettings(f.workspace, { version: 1, enabled: false })
  assert.equal(await applyReaFeature(base, registry, f.workspace), base)
  await saveReaSettings(f.workspace, settings)
  const configured = await applyReaFeature(base, registry, f.workspace)
  assert.deepEqual(configured.provider, base.provider)
  assert.deepEqual(configured.mcp, base.mcp)
  assert.equal(configured.permission["workflow_rea_*"], "deny")
  assert.equal(configured.agent["code-review"].permission["workflow_rea_*"], "allow")
  assert.deepEqual(configured.agent.nurel.permission, base.agent.nurel.permission)
  assert.deepEqual(configured.agent["glm-coder"], base.agent["glm-coder"])
  assert.equal(configured.plugin.length, base.plugin.length + 1)
  assert.match(configured.agent["code-review"].prompt, /observed, inferred and unknown/)
  assert.match(configured.agent["code-review"].prompt, /read-only at the same absolute paths/)
  assert.doesNotMatch(JSON.stringify(base), /workflow_rea_/)
  registry.specialists["code-review"].enabled = false
  await assert.rejects(applyReaFeature(base, registry, f.workspace), /unavailable/)
})

test("REA children have isolated ledgers; catalog excludes execution; canonical records are paged and each owned container is verified stopped", async (t) => {
  const f = await fixture(t)
  const [a, b] = await Promise.all([
    f.jobs.call("ses_a", "analyze_javascript_application", { input_path: path.join(f.workspace, "one.js"), large: true }),
    f.jobs.call("ses_b", "analyze_javascript_application", { input_path: path.join(f.workspace, "two.js") }),
  ])
  assert.notEqual(a.investigation, b.investigation)
  assert.equal(b.result.structuredContent.normalized_result.target, path.join(f.workspace, "two.js"))
  assert.equal(a.truncated, true)
  assert.equal(a.excerpt.length, 6000)
  assert.equal(a.evidence_id, "ev_fixture")
  assert.equal(a.bundleExported, false)
  const page = await f.jobs.evidence("ses_a", a.record, a.nextOffset)
  assert.ok(page.excerpt.length > 0)
  assert.ok(page.excerpt.length <= 12000)
  await assert.rejects(f.jobs.evidence("ses_b", a.record), /Unknown/)
  const catalog = await f.jobs.catalog("ses_a")
  assert.deepEqual(catalog.workspace, { host: f.workspace, container: f.workspace, readOnly: true })
  assert.deepEqual(catalog.tools.map((tool) => tool.name), ["analyze_javascript_application", "binary_session"])
  assert.equal((await f.jobs.catalog("ses_a", "analyze_javascript_application")).inputSchema.type, "object")
  for (const input_path of [path.join(f.workspace + "-foreign", "one.js"), "/workspace/one.js"]) {
    const outsideMount = await f.jobs.call("ses_a", "analyze_javascript_application", { input_path })
    assert.equal(outsideMount.result.isError, true, "fixture namespace comes from actual Docker mount arguments")
  }
  await assert.rejects(f.jobs.call("ses_a", "capture_process_scenario", {}), /not admitted/)
  await assert.rejects(f.jobs.call("ses_a", "export_evidence_bundle", { path: "/outside" }), /not admitted/)
  const receipt = await f.jobs.finish("ses_a")
  assert.equal(receipt.exported, true)
  assert.equal(receipt.cleanup.containerStopped, "verified")
  assert.equal(receipt.cleanup.providerCleanup, "acknowledged")
  assert.equal(JSON.parse(await readFile(receipt.bundle, "utf8")).target, path.join(f.workspace, "one.js"))
  assert.deepEqual(await f.jobs.finish("ses_a"), receipt)
  await assert.rejects(f.jobs.call("ses_a", "binary_session", {}), /closed/)
  await f.jobs.finish("ses_b")
  assert.deepEqual(await readdir(f.docker.containers), [])
  const commands = (await readFile(f.docker.log, "utf8")).trim().split("\n").map(JSON.parse)
  assert.equal(commands.filter((args) => args[0] === "run").length, 2)
  assert.equal(commands.filter((args) => args[1] === "rm").length, 2)
})

test("REA prunes closed investigations by age and size as the next is admitted, archives the rest on request, and a closed one leaves the process's open count", async (t) => {
  const f = await fixture(t)
  const rea = path.join(f.workspace, ".nurel", "rea")
  await mkdir(path.join(rea, "state"), { recursive: true })
  // Ended investigations as earlier processes left them: an old one, two recent ones of 3 KB of evidence each, and one still unsettled.
  const ended = async (name, { at, bytes = 10, status = "closed", stopped = "verified" }) => {
    const id = `job-${name.repeat(32)}`
    await mkdir(path.join(rea, id))
    await writeFile(path.join(rea, id, "bundle.json"), "x".repeat(bytes))
    await writeFile(path.join(rea, "state", `${id}.json`), JSON.stringify({ version: 1, sessionID: `ses_${name}`, pid: 1, id, status, cleanup: { containerStopped: stopped }, at }))
    return id
  }
  const old = await ended("a", { at: Date.now() - 40 * 24 * 3600000 })
  const older = await ended("b", { at: Date.now() - 2000, bytes: 3000 })
  const newer = await ended("c", { at: Date.now() - 1000, bytes: 3000 })
  const unsettled = await ended("d", { at: Date.now() - 50 * 24 * 3600000, status: "quarantined", stopped: "unknown" })
  const jobs = reaInvestigations({ ...f.options, keep: { bytes: 5000 }, open: 2 })
  t.after(() => jobs.dispose())
  await jobs.catalog("ses_new")
  const left = (await readdir(path.join(rea, "state"))).filter((name) => name.endsWith(".json")).sort()
  assert.ok(!left.includes(`${old}.json`) && !left.includes(`${older}.json`), "past 30 days, then the oldest past the size, are pruned")
  assert.ok(left.includes(`${newer}.json`) && left.includes(`${unsettled}.json`), "a recent one within the size, and one whose cleanup is unverified, stay")
  await assert.rejects(readdir(path.join(rea, old)), { code: "ENOENT" })
  await jobs.finish("ses_new")
  // Closed investigations no longer count toward the investigations a process may have open (64; 2 here).
  for (const index of Array.from({ length: 3 }, (_, item) => item)) {
    await jobs.catalog(`ses_many_${index}`)
    await jobs.finish(`ses_many_${index}`)
  }
  await assert.rejects(jobs.catalog("ses_many_1"), /closed/)
  // rea archive moves every closed, verified one aside, kept; one unsettled stays where it is.
  const { reaCommand } = await import("../src/rea-command.js")
  const archived = await reaCommand(f.workspace, undefined, ["rea", "archive"], {})
  assert.equal(archived.archived, 5)
  assert.deepEqual((await readdir(path.join(rea, "state"))).filter((name) => name.endsWith(".json")), [`${unsettled}.json`])
  assert.equal(await readFile(path.join(rea, "archive", newer, "bundle.json"), "utf8"), "x".repeat(3000))
  assert.equal(JSON.parse(await readFile(path.join(rea, "archive", newer, "record.json"), "utf8")).sessionID, "ses_c")
})

test("REA restart imports only exported evidence after verified cleanup; evidence reads start no new runtime", async (t) => {
  const f = await fixture(t)
  const result = await f.jobs.call("ses_restore", "analyze_javascript_application", { input_path: path.join(f.workspace, "retain.js") })
  await f.jobs.finish("ses_restore")
  const resumed = reaInvestigations(f.options)
  t.after(() => resumed.dispose())
  const before = await readFile(f.docker.log, "utf8")
  await resumed.evidence("ses_restore", result.record)
  assert.equal(await readFile(f.docker.log, "utf8"), before)
  const response = await resumed.call("ses_restore", "binary_session", {})
  assert.deepEqual(response.result.structuredContent.normalized_result, { target: path.join(f.workspace, "retain.js"), imported: true })
  await resumed.finish("ses_restore")
})

test("REA ownership mismatch is retained and quarantines restart; provider cleanup is not container proof", async (t) => {
  const f = await fixture(t, "wrong-owner")
  await f.jobs.call("ses_owner", "binary_session", {})
  const receipt = await f.jobs.finish("ses_owner")
  assert.equal(receipt.cleanup.providerCleanup, "acknowledged")
  assert.equal(receipt.cleanup.containerStopped, "unknown")
  assert.match(receipt.cleanup.containerError, /ownership/)
  assert.equal((await readdir(f.docker.containers)).length, 1)
  const other = reaInvestigations(f.options)
  t.after(() => other.dispose())
  await assert.rejects(other.call("ses_owner", "binary_session", {}), /unverified cleanup/)
  const commands = (await readFile(f.docker.log, "utf8")).trim().split("\n").map(JSON.parse)
  assert.equal(commands.filter((args) => args[1] === "rm").length, 0)
})

test("REA cancellation closes its owned runtime; failed exports are reported and not restored as fresh evidence", async (t) => {
  const f = await fixture(t, "export-error")
  const abort = new AbortController()
  const operation = f.jobs.call("ses_cancel", "analyze_javascript_application", { input_path: path.join(f.workspace, "fixture.js"), hang: true }, abort.signal)
  const timer = setTimeout(() => abort.abort(), 250)
  try { await assert.rejects(operation, /cancelled/) } finally { clearTimeout(timer) }
  const receipt = await f.jobs.finish("ses_cancel")
  assert.equal(receipt.exported, false)
  assert.equal(receipt.cleanup.containerStopped, "verified")
  assert.deepEqual(await readdir(f.docker.containers), [])
})

test("REA refuses symlinked project state and invalid operations before starting a container", async (t) => {
  const f = await fixture(t)
  await assert.rejects(f.jobs.call("ses_invalid", "capture_process_scenario", {}), /not admitted/)
  await assert.rejects(f.jobs.call("ses_invalid", "binary_session", []), /JSON object/)
  await mkdir(f.docker.containers)
  await symlink(f.docker.containers, path.join(f.workspace, ".nurel"), "dir")
  await assert.rejects(f.jobs.call("ses_invalid", "binary_session", {}), /real directories/)
  await assert.rejects(readFile(f.docker.log), { code: "ENOENT" })
})

test("formal-review and coding worktree Instances receive no REA plugin hooks or tools", async (t) => {
  const f = await fixture(t)
  const child = path.join(f.workspace, "private-worktree")
  await mkdir(child)
  assert.deepEqual(await reaPlugin({ directory: child }, f.options), {})
  await assert.rejects(readFile(f.docker.log), { code: "ENOENT" })
})

test("REA refuses simultaneous ownership of one child across harness instances", async (t) => {
  const f = await fixture(t)
  await f.jobs.catalog("ses_same")
  const other = reaInvestigations(f.options)
  t.after(() => other.dispose())
  await assert.rejects(other.call("ses_same", "binary_session", {}), /unverified cleanup/)
  assert.equal((await readdir(f.docker.containers)).length, 1)
  await f.jobs.finish("ses_same")
})

test("REA never imports an older bundle after a later export failed", async (t) => {
  const f = await fixture(t)
  await f.jobs.call("ses_stale", "analyze_javascript_application", { input_path: path.join(f.workspace, "old.js") })
  await f.jobs.finish("ses_stale")
  const brokenDocker = await reaDockerFixture(f.workspace, "export-error")
  const broken = reaInvestigations({ ...f.options, runtime: { ...f.options.runtime, docker: brokenDocker.executable } })
  t.after(() => broken.dispose())
  await broken.call("ses_stale", "analyze_javascript_application", { input_path: path.join(f.workspace, "new.js") })
  assert.equal((await broken.finish("ses_stale")).exported, false)
  const fresh = reaInvestigations(f.options)
  t.after(() => fresh.dispose())
  const result = await fresh.call("ses_stale", "binary_session", {})
  assert.deepEqual(result.result.structuredContent.normalized_result, { imported: false })
  await fresh.finish("ses_stale")
})

test("REA caps concurrent containers across harness instances and admits a retry after verified release", async (t) => {
  const f = await fixture(t)
  const other = reaInvestigations(f.options)
  const third = reaInvestigations(f.options)
  t.after(() => other.dispose())
  t.after(() => third.dispose())
  await f.jobs.catalog("ses_first")
  await other.catalog("ses_second")
  await assert.rejects(third.catalog("ses_third"), /two active or unsettled/)
  assert.equal((await readdir(f.docker.containers)).length, 2)
  await f.jobs.finish("ses_first")
  await third.catalog("ses_third")
  assert.equal((await readdir(f.docker.containers)).length, 2)
})

test("REA next investigation recovers a recorded crashed owner using exact workspace and owner labels", async (t) => {
  const f = await fixture(t)
  const file = path.join(f.workspace, "crash.mjs")
  await writeFile(file, `import { reaInvestigations } from ${JSON.stringify(new URL("../src/rea-investigations.js", import.meta.url).href)};
const jobs = reaInvestigations(${JSON.stringify(f.options)}); await jobs.catalog("ses_crashed"); process.exit(0);\n`)
  await promisify(execFile)(process.execPath, [file], { timeout: 5000 })
  assert.equal((await readdir(f.docker.containers)).length, 1)
  await f.jobs.catalog("ses_recovery")
  const files = await readdir(path.join(f.workspace, ".nurel/rea/state"))
  const records = await Promise.all(files.filter((name) => name.endsWith(".json")).map(async (name) => JSON.parse(await readFile(path.join(f.workspace, ".nurel/rea/state", name), "utf8"))))
  const recovered = records.find((record) => record.sessionID === "ses_crashed")
  assert.equal(recovered.status, "closed")
  assert.equal(recovered.cleanup.containerStopped, "verified")
  assert.equal((await readdir(f.docker.containers)).length, 1, "only the new live container remains")
  await f.jobs.finish("ses_recovery")
  await f.jobs.catalog("ses_idempotent")
  await f.jobs.finish("ses_idempotent")
  assert.deepEqual(await readdir(f.docker.containers), [])
})

test("REA cleanup refuses a matching owner token on a container labelled for another workspace", async (t) => {
  const f = await fixture(t)
  await f.jobs.catalog("ses_foreign")
  const file = path.join(f.docker.containers, (await readdir(f.docker.containers))[0])
  const record = JSON.parse(await readFile(file, "utf8"))
  record.Config.Labels["io.nurelcode.rea.workspace"] = "foreign-workspace"
  await writeFile(file, JSON.stringify(record))
  assert.equal((await f.jobs.finish("ses_foreign")).cleanup.containerStopped, "unknown")
  assert.equal((await readdir(f.docker.containers)).length, 1)
  const commands = (await readFile(f.docker.log, "utf8")).trim().split("\n").map(JSON.parse)
  assert.equal(commands.filter((args) => args[1] === "rm").length, 0)
})
