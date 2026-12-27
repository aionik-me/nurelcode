import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { testBrowser } from "./fixtures/browser.js"
import { testRuntime } from "./test-runtime.js"

// npm run release-check: every check a release needs, in order, on this checkout
// (NURELCODE_RELEASE_CHECKOUT names another, for its own tests). A step whose prerequisite is
// missing (Docker; a browser for the screens gallery) fails the gate unless --allow-missing names
// it. The gate stops at the first failure and ends with a table of each step's result and duration.
// A pass on a checkout without local changes is recorded in .nurel/release-check.json with its
// commit, which npm run release requires before it tags (test/release.js).
const PREREQUISITES = ["docker", "browser"]
// The terminal checks a release runs (package.json check:tui-*), each a PTY session of the whole app.
const TUI_CHECKS = ["paste", "startup", "services", "plugins", "terminal-remote", "connect", "onboarding", "help"]

const options = parseArgs({ options: { "allow-missing": { type: "string", multiple: true, default: [] } } }).values
const allowed = options["allow-missing"].flatMap((value) => value.split(","))
const unknown = allowed.filter((name) => !PREREQUISITES.includes(name))
if (unknown.length) {
  console.error(`--allow-missing takes ${PREREQUISITES.join(" or ")}, not ${unknown.join(", ")}`)
  process.exit(2)
}
const checkout = path.resolve(process.env.NURELCODE_RELEASE_CHECKOUT || fileURLToPath(new URL("../../../", import.meta.url)))
const packageDir = path.join(checkout, "packages", "workflow")
const scripts = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")).scripts
const commit = git(["rev-parse", "HEAD"])
const clean = git(["status", "--porcelain"]) === ""
const runtime = testRuntime()
const docker = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 60000 }).status === 0
// check:tui-terminal-remote hides the project folder from the TUI with macOS's sandbox-exec.
const sandboxExec = spawnSync("sh", ["-c", "command -v sandbox-exec"], { stdio: "ignore" }).status === 0
// The gallery picks a browser on Linux; elsewhere only one NURELCODE_BROWSER names (test/fixtures/browser.js).
const gallery = process.platform === "linux" || Boolean(process.env.NURELCODE_BROWSER)
const browser = gallery && Boolean(await testBrowser())
const steps = [
  { name: "versions", check: versionsAgree },
  { name: "sh -n install setup.sh bin/nurelcode", check: () => ["install", "setup.sh", "bin/nurelcode"].every((file) => spawnSync("sh", ["-n", path.join(checkout, file)], { stdio: "inherit" }).status === 0) },
  { name: "typecheck", script: "typecheck" },
  { name: "test (NURELCODE_REQUIRE_RUNTIME=1)", script: "test", env: { NURELCODE_REQUIRE_RUNTIME: "1" } },
  { name: "check:ui", script: "check:ui" },
  ...TUI_CHECKS.map((name) => ({ name: `check:tui-${name}`, script: `check:tui-${name}`, inapplicable: name === "terminal-remote" && !sandboxExec && "needs macOS sandbox-exec" })),
  { name: "check:tui-resume", script: "check:tui-resume" },
  ...["check:remote-docker", "check:remote-resume", "check:browser-docker"].map((name) => ({ name, script: name, needs: docker ? undefined : "docker" })),
  { name: "check:tui-screens-gallery", script: "check:tui-screens-gallery", needs: browser ? undefined : "browser", inapplicable: !gallery && "Linux only (or set NURELCODE_BROWSER)" },
]
// A missing prerequisite fails the gate before hours of checks, not after.
const missing = [...new Set(steps.filter((step) => step.needs && !step.inapplicable && !allowed.includes(step.needs)).map((step) => step.needs))]
if (missing.length) {
  console.log(table(steps.map((step) => ({ step: step.name, status: missing.includes(step.needs) ? `missing ${step.needs}` : "not run", seconds: 0 }))))
  console.error(`The release check needs ${missing.join(" and ")} here; --allow-missing ${missing.join(",")} releases without ${missing.length === 1 ? "its checks" : "their checks"}.`)
  process.exit(1)
}
const results = await runSteps(steps, [])
const failed = results.some((result) => result.status === "failed")
console.log(`\n${table(results)}`)
if (failed) {
  console.error("The release check failed.")
  process.exit(1)
}
if (!clean || git(["rev-parse", "HEAD"]) !== commit) {
  console.log(`The release check passed, but not for a commit: the checkout had local changes or moved. Commit, then run it again for npm run release.`)
  process.exit(0)
}
mkdirSync(path.join(checkout, ".nurel"), { recursive: true })
writeFileSync(path.join(checkout, ".nurel", "release-check.json"), `${JSON.stringify({ commit, version: versions()[0], passedAt: new Date().toISOString(), allowedMissing: allowed, results }, null, 2)}\n`)
console.log(`The release check passed on ${commit.slice(0, 12)}${allowed.length ? ` (allowed missing: ${allowed.join(", ")})` : ""}.`)

// Runs each step in turn until one fails: the rest are not run. A step whose prerequisite is
// missing here (and allowed to be) is skipped.
async function runSteps(pending, done) {
  if (!pending.length) return done
  const [step, ...rest] = pending
  const started = performance.now()
  const status = done.some((result) => result.status === "failed") ? "not run" : step.inapplicable ? `n/a: ${step.inapplicable}`
    : step.needs ? `skipped (no ${step.needs}, allowed)` : await run(step) ? "passed" : "failed"
  return runSteps(rest, [...done, { step: step.name, status, seconds: Math.round((performance.now() - started) / 100) / 10 }])
}

async function run(step) {
  console.log(`\n== ${step.name}`)
  if (step.check) return step.check()
  if (!scripts[step.script]) {
    console.error(`packages/workflow/package.json has no ${step.script} script`)
    return false
  }
  const child = spawn("sh", ["-c", scripts[step.script]], { cwd: packageDir, stdio: "inherit",
    env: { ...process.env, ...runtime?.binary ? { NURELCODE_TEST_OPENCODE: runtime.binary } : {}, ...step.env } })
  return new Promise((resolve) => child.once("close", (code) => resolve(code === 0)).once("error", () => resolve(false)))
}

function versionsAgree() {
  const [root, workflow] = versions()
  if (root === workflow) return true
  console.error(`package.json says ${root} and packages/workflow/package.json says ${workflow}: a release has one version.`)
  return false
}

function versions() {
  return ["package.json", "packages/workflow/package.json"].map((file) => JSON.parse(readFileSync(path.join(checkout, file), "utf8")).version)
}

function table(results) {
  const width = Math.max(...results.map((result) => result.step.length), 4) + 2
  const status = Math.max(...results.map((result) => result.status.length), 6) + 2
  return [`${"Step".padEnd(width)}${"Result".padEnd(status)}Duration`, ...results.map((result) => `${result.step.padEnd(width)}${result.status.padEnd(status)}${result.seconds.toFixed(1)} s`)].join("\n")
}

function git(args) {
  const result = spawnSync("git", args, { cwd: checkout, encoding: "utf8" })
  if (result.status !== 0) {
    console.error(`git ${args.join(" ")} failed in ${checkout}: ${result.stderr.trim()}`)
    process.exit(2)
  }
  return result.stdout.trim()
}
