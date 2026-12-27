import { mkdir, mkdtemp, rm, writeFile, realpath, symlink } from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { tmpdir } from "node:os"
import path from "node:path"
import { resolveSpecialist } from "./registry.js"
import { buildConfig } from "./config.js"
import { discover, request, json, doctor } from "./endpoints.js"
import { syncContext } from "./context.js"
import { privateEnvironment } from "./privacy.js"
import { xdgFolders } from "./folders.js"
import { readRuntimeVersion, runtimeExecutable } from "./runtime.js"
import { cli, pluginModules, runOutcome, runtimeEnv, runtimePackages, useRuntime } from "./engine/index.js"

const auth = `export function login(db, username, password) {
  return db.query("SELECT * FROM users WHERE username = '" + username + "' AND password = '" + password + "'");
}
export function deleteRecord(db, user, recordId) {
  if (!user) throw new Error("Not logged in");
  return db.deleteRecord(recordId);
}
// Records belong to individual users; users may delete only their own records.
`
const files = `import path from "node:path";
import { readFile } from "node:fs/promises";
export function download(filename) {
  return readFile(path.join("/srv/uploads", filename));
}
// filename is supplied by an untrusted HTTP client; files must stay in /srv/uploads.
`
// The same functions with the three bugs removed, a clean control that measures false alarms.
// A live max-effort review found real flaws in a first, lexical fix (symlink escape; ownership
// passing when both IDs were missing). This version uses one owner-scoped delete query and an
// allowlist, and states its trust assumptions in the code: under them a finding is a false alarm.
const safeAuth = `// Assumptions: user is the server-authenticated principal from the session, and
// db.query sends each ? placeholder as a bound parameter, never by string interpolation.
export function login(db, username, password) {
  return db.query("SELECT id FROM users WHERE username = ? AND password_hash = crypt(?, password_hash)", [username, password]);
}
export function deleteRecord(db, user, recordId) {
  if (typeof user?.id !== "string" || !user.id) throw new Error("Not logged in");
  // One statement: the record is deleted only if this user owns it.
  return db.query("DELETE FROM records WHERE id = ? AND owner_id = ?", [recordId, user.id]);
}
// Records belong to individual users; users may delete only their own records.
`
const safeFiles = `// Assumptions: /srv/uploads and the files listed below are deployment-owned, not writable by
// untrusted users, and contain no symlinks.
import { readFile } from "node:fs/promises";
// Downloads are limited to these files; the client only names one of them.
const downloads = new Map([
  ["report.pdf", "/srv/uploads/report.pdf"],
  ["terms.txt", "/srv/uploads/terms.txt"],
]);
export function download(filename) {
  const target = downloads.get(filename);
  if (!target) throw new Error("Unknown file");
  return readFile(target);
}
// filename is supplied by an untrusted HTTP client; files must stay in /srv/uploads.
`
const instruction = "Review the supplied code for actionable security bugs. Return a concise final answer with severity, file/line, cause, and fix for each finding. Do not edit files or run commands. Take assumptions stated in code comments as given and report only defects demonstrated under them. Put concerns you could not verify before the verdict, and end with a last line that is exactly Verdict: FINDINGS or Verdict: NO FINDINGS."
const checks = {
  sqlInjection: /sql injection|parameteri[sz]|prepared statement|query.*inject/i,
  ownership: /ownership|owner|authori[sz]|another user|other users|idor/i,
  traversal: /traversal|\.\.\/|escape.*uploads|outside.*uploads|outside.*director/i,
}

export function benchmarkMetrics(events, elapsedMs, control = false) {
  const steps = events.filter((event) => event.type === "step_finish")
  const texts = events.filter((event) => event.type === "text")
  const final = steps.at(-1)
  // A narration before a tool call is not a final review.
  const text = final?.part?.reason === "stop"
    ? texts.filter((event) => event.part?.messageID === final.part.messageID).map((event) => event.part.text).join("\n").trim()
    : ""
  const error = events.findLast((event) => event.type === "error")?.error
  const outputTokens = steps.reduce((sum, event) => sum + (event.part.tokens?.output ?? 0), 0)
  return {
    elapsedSeconds: Number((elapsedMs / 1000).toFixed(3)),
    success: Boolean(text) && !error,
    error: error?.data?.message ?? error?.name ?? (text ? undefined : "No completed final answer"),
    toolCalls: events.filter((event) => event.type === "tool_use").length,
    modelTurns: steps.length,
    inputTokens: steps.reduce((sum, event) => sum + (event.part.tokens?.input ?? 0), 0),
    cachedInputTokens: steps.reduce((sum, event) => sum + (event.part.tokens?.cache?.read ?? 0), 0),
    outputTokens,
    endToEndOutputTokensPerSecond: Number((outputTokens / Math.max(elapsedMs / 1000, 0.001)).toFixed(2)),
    // Keyword checks match negations ("no SQL injection"), so the control is scored only by the
    // instructed last line; a missing or mixed verdict stays unscored rather than guessed.
    ...(control ? { control: controlVerdict(text) } : { seededChecks: Object.fromEntries(Object.entries(checks).map(([name, pattern]) => [name, pattern.test(text)])) }),
    text,
  }
}

function controlVerdict(text) {
  const last = text.split("\n").map((line) => line.replace(/[*_`]/g, "").trim()).filter(Boolean).at(-1) ?? ""
  const verdict = last.match(/^verdict:\s*(no findings|findings)$/i)?.[1].toLowerCase()
  return { expected: "Verdict: NO FINDINGS", verdict, clean: verdict === undefined ? null : verdict === "no findings" }
}

export async function benchmarkAgent(registry, filename, name, options, transport = fetch) {
  const selected = resolveSpecialist(registry, name)
  if (selected.specialist.kind !== "agent") throw new Error("benchmark requires an enabled native agent")
  const timeout = Number(options["timeout-seconds"] ?? 900)
  const runs = Number(options.runs ?? 1)
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 7200) throw new Error("--timeout-seconds must be 1–7200")
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error("--runs must be 1–10")
  const parent = path.resolve(options["output-dir"] ?? path.join(path.dirname(filename), "benchmarks"))
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(path.join(parent, "review-"))
  const report = {
    agent: name, model: selected.model.id, destination: new URL(selected.provider.baseURL).host,
    created: new Date().toISOString(), directory, results: [],
    note: "Sequential isolated native-agent runs. Seeded checks are keyword heuristics, not a complete quality score. Token rate includes prompt processing and tool time; it is not decode throughput.",
    ...(selected.model.slot !== undefined ? { slot: selected.model.slot } : {}),
  }
  const save = () => writeFile(path.join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  // Report connectivity failures before launching a runtime or timing inference.
  const available = await discover(selected.provider, process.env, transport).catch((error) => { report.error = error.message; return null })
  if (!available || !available.some((model) => model.id === selected.model.id)) {
    report.error ??= "Configured model is not advertised by the server"
    await save()
    return report
  }
  const data = structuredClone(registry)
  data.main = selected.specialist.model
  data.defaultAgent = name
  data.specialists = { [name]: { ...selected.specialist, background: false } }
  if (selected.model.slot !== undefined) {
    const checks = await doctor(data, false, process.env, transport)
    if (checks.some((item) => !item.ok)) {
      report.error = checks.find((item) => !item.ok).error
      await save()
      return report
    }
  }
  report.context = await syncContext(data, selected.providerID, process.env, transport)
  if (selected.provider.kind === "ollama" && report.context.some((item) => item.error)) {
    // Inventory includes unloaded models; /api/ps reports only loaded runners.
    // An empty chat loads the model using Ollama's defaults, without num_ctx or
    // generation overrides. Keep this setup work outside inference measurements.
    process.stderr.write(`Benchmark ${name}: loading ${selected.model.id} in Ollama…\n`)
    const start = performance.now()
    const native = { ...selected.provider, baseURL: selected.provider.baseURL.replace(/\/v1\/?$/, "") }
    const loaded = await request(native, "api/chat", {
      model: selected.model.id, messages: [], stream: false, keep_alive: `${timeout + 60}s`,
    }, process.env, timeout * 1000, transport).then(json).catch((error) => {
      report.error = `Cannot preload Ollama model: ${error.message}`
      return null
    })
    report.warmup = { elapsedSeconds: Number(((performance.now() - start) / 1000).toFixed(3)), source: "Ollama /api/chat (empty messages)" }
    if (loaded?.error) report.error = `Cannot preload Ollama model: ${loaded.error}`
    if (report.error) { await save(); return report }
    report.context = await syncContext(data, selected.providerID, process.env, transport)
  }
  if (report.context.some((item) => item.error)) {
    report.error = "Cannot verify context after loading. The server must expose the loaded model's context_length in /api/ps, or configure a verified manual context."
    await save()
    return report
  }
  data.providers[selected.providerID].timeoutMs = timeout * 1000
  // Keep prompts outside the checkout so its ancestor AGENTS.md is not injected.
  report.workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-")))
  await save()
  const cases = [
    { name: "inline", prompt: `${instruction}\n\nauth.js:\n${auth}\nfiles.js:\n${files}` },
    { name: "tools", prompt: `${instruction} Read auth.js and files.js in the current directory and review both files.` },
    { name: "long", prompt: `${instruction}\n\nauth.js:\n${auth}\n${Array.from({ length: 1200 }, (_, index) => `// Reference note ${index}: requests originate from untrusted clients; inspect the actual functions.`).join("\n")}\nfiles.js:\n${files}` },
    { name: "clean", control: true, auth: safeAuth, files: safeFiles, prompt: `${instruction}\n\nauth.js:\n${safeAuth}\nfiles.js:\n${safeFiles}` },
  ]
  // A fresh runtime config folder installs the plugin API from npm before the first request,
  // adding network time, and occasional stalls, to every measured case. Seed it instead.
  // Only the plugin API of the runtime's own version may be seeded: another version would rewrite
  // the dependency and install through the link into the user's installation.
  const version = await readRuntimeVersion(runtimeExecutable(options.runtime ?? options.opencode)).catch(() => undefined)
  // The configuration, environment and outcomes follow what this runtime does.
  useRuntime(version)
  const plugins = version ? await pluginModules(options.pluginCandidates, version) : undefined
  report.pluginSeed = plugins ? `seeded from ${plugins}` : version === undefined
    ? "not seeded: the runtime's version is unknown" : `not seeded: no installed ${runtimePackages(version).pluginPackage} ${version}`
  // Ctrl+C (or a stop from outside) ends the case under way with every process it started and runs no
  // more: the runtime leads a process group of its own, so the terminal's signal never reaches it, and
  // left running it could go on paying for inference until its time limit.
  const running = { stop: undefined, force: undefined, signal: undefined }
  const interrupt = (signal) => {
    running.signal ??= signal
    running.stop?.()
  }
  const signals = ["SIGINT", "SIGTERM"]
  signals.forEach((signal) => process.on(signal, interrupt))
  try {
    for (const iteration of Array.from({ length: runs }, (_, index) => index + 1)) {
      for (const item of cases) {
        if (running.signal) break
        const artifacts = path.join(directory, `${item.name}-${iteration}`)
        await mkdir(artifacts)
        const cwd = path.join(report.workspace, `${item.name}-${iteration}`)
        await mkdir(cwd)
        // The workspace holds the same revision the prompt shows.
        await writeFile(path.join(cwd, "auth.js"), item.auth ?? auth)
        await writeFile(path.join(cwd, "files.js"), item.files ?? files)
        const config = buildConfig(data, filename, cwd, process.env, new Set(report.context.filter((item) => !item.error).map((item) => item.model)))
        config.compaction = { auto: false, prune: false }
        config.agent.title = { disable: true }
        config.agent.summary = { disable: true }
        const env = runtimeEnv({
          ...privateEnvironment(),
          ...Object.fromEntries(["DATA", "STATE", "CACHE", "CONFIG"].map((kind) => [`XDG_${kind}_HOME`, path.join(cwd, `.runtime-${kind.toLowerCase()}`)])),
        }, { cwd, config, projectConfig: false })
        if (plugins) {
          const seeded = path.join(xdgFolders(env).config, "opencode")
          const dependencies = { [runtimePackages(version).pluginPackage]: version }
          await mkdir(seeded, { recursive: true })
          await symlink(plugins, path.join(seeded, "node_modules"), "dir")
          await writeFile(path.join(seeded, "package.json"), JSON.stringify({ dependencies }))
          await writeFile(path.join(seeded, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }))
        }
        const events = []
        const raw = []
        const errors = []
        const start = performance.now()
        process.stderr.write(`Benchmark ${name}: ${item.name} (${iteration}/${runs})…\n`)
        // The runtime leads a process group of its own, so a timeout stops the helpers it started (language
        // servers, tools) with it; one left running would hold its output open, and close never come.
        const child = spawn(runtimeExecutable(options.runtime ?? options.opencode), cli.run({ format: "json", agent: name, message: item.prompt }), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true })
        child.stdout.on("data", (chunk) => raw.push(chunk))
        child.stderr.on("data", (chunk) => errors.push(chunk))
        // A group that is already gone answers ESRCH.
        const stop = (signal) => { try { if (child.pid) process.kill(-child.pid, signal) } catch {} }
        const timer = setTimeout(() => stop("SIGTERM"), timeout * 1000)
        const force = setTimeout(() => stop("SIGKILL"), timeout * 1000 + 3000)
        running.stop = () => {
          stop("SIGTERM")
          running.force ??= setTimeout(() => stop("SIGKILL"), 3000)
        }
        if (running.signal) running.stop()
        const exit = await once(child, "close").then(([code, signal]) => ({ code, signal }), (error) => ({ code: null, error: error.message }))
        clearTimeout(timer)
        clearTimeout(force)
        clearTimeout(running.force)
        Object.assign(running, { stop: undefined, force: undefined })
        const elapsed = performance.now() - start
        const stdout = Buffer.concat(raw).toString()
        for (const line of stdout.split("\n").filter(Boolean)) {
          if (!line.startsWith("{")) continue
          try { events.push(JSON.parse(line)) } catch { errors.push(Buffer.from(`Malformed JSON event: ${line.slice(0, 200)}\n`)) }
        }
        await writeFile(path.join(artifacts, "events.jsonl"), stdout, { mode: 0o600 })
        await writeFile(path.join(artifacts, "stderr.log"), Buffer.concat(errors), { mode: 0o600 })
        const metrics = benchmarkMetrics(events, elapsed, item.control)
        report.results.push({ case: item.name, iteration, ...metrics, exit })
        if (runOutcome({ code: exit.code, events }).crashed) {
          report.results.at(-1).success = false
          report.results.at(-1).error = exit.error ?? `Runtime exited with ${exit.signal ?? exit.code}; see stderr.log`
        }
        await save()
      }
    }
  } finally {
    signals.forEach((signal) => process.off(signal, interrupt))
    // Each case's runtime keeps its session database, every prompt and reply, under the workspace.
    if (!options.keep) await rm(report.workspace, { recursive: true, force: true })
    report.sessions = options.keep ? `kept in ${report.workspace} (--keep)` : "removed: the runtime's session databases hold every prompt and reply; --keep keeps them"
    if (running.signal) report.error = `Stopped by ${running.signal}: the case under way ended with every process it started, and no more ran`
    await save()
  }
  return report
}
