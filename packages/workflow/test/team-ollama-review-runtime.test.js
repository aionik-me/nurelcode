import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: a coder's unloaded Ollama reviewer loads at submission and completes exact review", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "ollama-review-load", timeout: 120000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await runGit(project, ["config", "user.name", "Native fixture"])
    await runGit(project, ["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await runGit(project, ["add", "src"])
    await runGit(project, ["commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.providers.ollama = { kind: "ollama", baseURL: "http://ollama-fixture.invalid/v1", models: {
      review: { id: "fixture-review:latest", tools: true, context: 32768, contextMode: "auto", outputMode: "server" },
    } }
    registry.specialists["code-review"].model = "ollama/review"
    registry.team = { ...registry.team, merge: "manual", test: "grep -q 'account = 2' src/api/account.js" }
    const filename = path.join(directory, "registry.json")
    const trace = path.join(directory, "ollama-review-trace.jsonl")
    await writeFile(filename, JSON.stringify(registry))
    const config = buildConfig(registry, filename, project)
    config.plugin.unshift([new URL("./fixtures/ollama-review-provider.js", import.meta.url).href, { workspace: project, registry: filename, evidence: directory, trace }])
    const output = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Review with the unloaded Ollama model"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { name: "ollama-review-load", timeout: 100000 })
    const collected = output.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.type === "tool_use" && event.part.tool === "fixture_review_result")
    assert.equal(collected?.part.state.status, "completed", collected?.part.state.error ?? output.stdout)
    const { review, messages, check, root } = JSON.parse(await readFile(path.join(directory, "ollama-review-report.json"), "utf8"))
    assert.equal(review.task.state, "ready")
    assert.equal(review.task.counters.reviewRounds, 1)
    assert.equal(review.review.reviewer.snapshot.model.reference, "ollama/review")
    assert.equal(review.review.reviewer.snapshot.model.contextEvidence.context, 65536)
    assert.equal(review.review.reviewer.snapshot.model.contextEvidence.source, "Ollama /api/ps")
    assert.equal(review.review.reviewer.snapshot.model.provider.models.review.context, 65536, "runtime allocation replaces the 32768 fallback")
    assert.equal(review.record.status, "idle")
    assert.equal(review.input.status, "completed")
    assert.equal(review.verdict.approved, true)
    assert.match(JSON.stringify(messages), /line count 1/)
    assert.deepEqual(review.verdict.issues, [{ severity: "nit", file: "src/api/account.js", line: 1, problem: "Consider a named constant." }])
    assert.deepEqual(review.verdict.candidate, review.task.candidate)
    assert.equal(check.status, "passed")
    assert.deepEqual(check.candidate, review.task.candidate)
    assert.ok(messages.some((message) => message.info.role === "assistant" && message.info.time?.completed && message.info.finish === "stop"))
    assert.equal(root, "export const account = 1\n", "manual merge keeps the main checkout unchanged")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const load = requests.filter((item) => item.kind === "load")
    assert.equal(load.length, 1)
    assert.deepEqual(load[0].body, { model: "fixture-review:latest", keep_alive: "30m" })
    assert.deepEqual(requests.filter((item) => item.kind === "ps").map((item) => item.loaded), [false, true])
    const submitted = requests.findIndex((item) => item.emitted?.includes("workflow_review_request"))
    const firstProbe = requests.findIndex((item) => item.kind === "ps")
    const loaded = requests.findIndex((item) => item.kind === "load")
    const firstReview = requests.findIndex((item) => item.kind === "chat" && item.role === "reviewer")
    assert.ok(submitted >= 0 && submitted < firstProbe && firstProbe < loaded && loaded < firstReview, "model stays unloaded until the actual coder submits for review")
    const reviewer = requests.filter((item) => item.kind === "chat" && item.role === "reviewer")
    assert.equal(reviewer.length, 6)
    assert.ok(reviewer.every((item) => item.model === "fixture-review:latest" && !Object.hasOwn(item, "slot") && item.internalHeaders.length === 0))
    assert.ok(reviewer.every((item) => item.tools.includes("workflow_review_verdict") && !item.tools.includes("write") && !item.tools.includes("bash")))
    assert.ok(requests.filter((item) => item.kind === "chat" && item.role === "coder").every((item) => item.slot === 2))
    assert.match(output.stdout, /OLLAMA-REVIEW-DONE/)
  }))
