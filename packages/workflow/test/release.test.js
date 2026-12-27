import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { removeLast } from "./fixtures/remove-last.js"

const releaseCheck = fileURLToPath(new URL("./release-check.js", import.meta.url))
const release = fileURLToPath(new URL("./release.js", import.meta.url))
const identity = { GIT_AUTHOR_NAME: "Release", GIT_AUTHOR_EMAIL: "release@example.invalid", GIT_COMMITTER_NAME: "Release", GIT_COMMITTER_EMAIL: "release@example.invalid" }

// A checkout whose checks are stand-ins (each package script a shell line), on main at `version`.
async function checkout(t, { version = "0.9.0", workflowVersion = version, scripts = {} } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-release-"))
  removeLast(t, directory)
  const names = ["typecheck", "check:ui", ...["paste", "startup", "services", "plugins", "terminal-remote", "connect", "onboarding", "help", "resume", "screens-gallery"].map((name) => `check:tui-${name}`),
    "check:remote-docker", "check:remote-resume", "check:browser-docker"]
  // The suite stand-in passes only in NURELCODE_REQUIRE_RUNTIME=1 mode.
  const all = { ...Object.fromEntries(names.map((name) => [name, "true"])), test: 'test "$NURELCODE_REQUIRE_RUNTIME" = 1', ...scripts }
  await mkdir(path.join(directory, "packages", "workflow"), { recursive: true })
  await mkdir(path.join(directory, "bin"))
  await Promise.all([["install", "#!/bin/sh\necho install\n"], ["setup.sh", "#!/bin/sh\necho setup\n"], ["bin/nurelcode", "#!/bin/sh\nexec node \"$@\"\n"], [".gitignore", ".nurel/\n"],
    ["package.json", JSON.stringify({ name: "nurelcode", version })], ["packages/workflow/package.json", JSON.stringify({ name: "@nurel/workflow", version: workflowVersion, scripts: all })]]
    .map(([name, text]) => writeFile(path.join(directory, name), text)))
  git(directory, "init", "--quiet", "--initial-branch=main")
  git(directory, "config", "tag.gpgSign", "false")
  git(directory, "add", "-A")
  git(directory, "commit", "--quiet", "-m", "release")
  // A docker that answers nothing, ahead of a real one: on Linux Docker is in /usr/bin beside git.
  await mkdir(`${directory}.tools`)
  removeLast(t, `${directory}.tools`)
  await writeFile(path.join(`${directory}.tools`, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  return directory
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...identity } }).trim()
}

// Docker and a browser stay out of reach: PATH has the checkout's stand-in docker, node, git and the shell only.
function run(script, directory, args = [], pathDirs = [`${directory}.tools`, path.dirname(process.execPath), "/usr/bin", "/bin"]) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !["NURELCODE_BROWSER", "NODE_TEST_CONTEXT"].includes(name))), ...identity,
    NURELCODE_RELEASE_CHECKOUT: directory, PATH: pathDirs.join(path.delimiter) }
  return promisify(execFile)(process.execPath, [script, ...args], { env }).then((result) => ({ code: 0, ...result }), (error) => error)
}

test("the release check fails at once without Docker unless allowed, runs every check in order and records the commit it passed on", async (t) => {
  const directory = await checkout(t)
  const missing = await run(releaseCheck, directory)
  assert.equal(missing.code, 1)
  assert.match(missing.stdout, /check:remote-docker\s+missing docker/)
  assert.match(missing.stdout, /^typecheck\s+not run\s+0\.0 s$/m, "nothing ran")
  assert.match(missing.stderr, /--allow-missing docker/)
  const passed = await run(releaseCheck, directory, ["--allow-missing", "docker,browser"])
  assert.equal(passed.code, 0, passed.stderr)
  const rows = passed.stdout.slice(passed.stdout.indexOf("\nStep ")).trim().split("\n").slice(1).filter((line) => / s$/.test(line)).map((line) => line.split(/\s{2,}/))
  assert.deepEqual(rows.map((row) => row[0]), ["versions", "sh -n install setup.sh bin/nurelcode", "typecheck", "test (NURELCODE_REQUIRE_RUNTIME=1)", "check:ui",
    ...["paste", "startup", "services", "plugins", "terminal-remote", "connect", "onboarding", "help", "resume"].map((name) => `check:tui-${name}`),
    "check:remote-docker", "check:remote-resume", "check:browser-docker", "check:tui-screens-gallery"])
  const hasSandboxExec = spawnSync("sh", ["-c", "command -v sandbox-exec"], { stdio: "ignore", env: { PATH: ["/usr/bin", "/bin"].join(path.delimiter) } }).status === 0
  const terminalRemoteStatus = hasSandboxExec ? "passed" : "n/a: needs macOS sandbox-exec"
  assert.ok(rows.slice(0, 14).filter((row) => row[0] !== "check:tui-terminal-remote").every((row) => row[1] === "passed"), passed.stdout)
  assert.equal(rows[9][1], terminalRemoteStatus, passed.stdout)
  assert.ok(rows.slice(14, 17).every((row) => row[1] === "skipped (no docker, allowed)"), passed.stdout)
  assert.notEqual(rows[17][1], "failed")
  const record = JSON.parse(await readFile(path.join(directory, ".nurel", "release-check.json"), "utf8"))
  assert.deepEqual([record.commit, record.version, record.allowedMissing], [git(directory, "rev-parse", "HEAD"), "0.9.0", ["docker", "browser"]])
  assert.equal(record.results.find((entry) => entry.step === "check:tui-terminal-remote")?.status, terminalRemoteStatus)
})

test("check:tui-terminal-remote is marked inapplicable when sandbox-exec is absent and runs when present", async (t) => {
  const directory = await checkout(t, { scripts: { "check:tui-terminal-remote": "exit 9" } })
  const minimalBin = await mkdtemp(path.join(tmpdir(), "nurel-release-bin-"))
  removeLast(t, minimalBin)
  await Promise.all(["git", "sh"].map((name) => symlink(execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim(), path.join(minimalBin, name))))
  const pathDirs = [`${directory}.tools`, path.dirname(process.execPath), minimalBin]
  const skipped = await run(releaseCheck, directory, ["--allow-missing", "docker,browser"], pathDirs)
  assert.equal(skipped.code, 0, skipped.stderr)
  assert.match(skipped.stdout, /^check:tui-terminal-remote\s+n\/a: needs macOS sandbox-exec\s/m)
  const record = JSON.parse(await readFile(path.join(directory, ".nurel", "release-check.json"), "utf8"))
  assert.equal(record.results.find((entry) => entry.step === "check:tui-terminal-remote")?.status, "n/a: needs macOS sandbox-exec")
  await writeFile(path.join(`${directory}.tools`, "sandbox-exec"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const ran = await run(releaseCheck, directory, ["--allow-missing", "docker,browser"], pathDirs)
  assert.equal(ran.code, 1)
  assert.match(ran.stdout, /^check:tui-terminal-remote\s+failed\s/m)
})

test("the release check stops at the first failing step, and refuses two package versions", async (t) => {
  const failing = await checkout(t, { scripts: { "check:ui": "exit 3" } })
  const failed = await run(releaseCheck, failing, ["--allow-missing", "docker", "--allow-missing", "browser"])
  assert.equal(failed.code, 1)
  assert.match(failed.stdout, /^check:ui\s+failed\s/m)
  assert.match(failed.stdout, /^check:tui-paste\s+not run\s/m)
  const split = await checkout(t, { version: "0.9.0", workflowVersion: "0.8.9" })
  const refused = await run(releaseCheck, split, ["--allow-missing", "docker,browser"])
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /package\.json says 0\.9\.0 and packages\/workflow\/package\.json says 0\.8\.9/)
  assert.match(refused.stdout, /^versions\s+failed\s/m)
  assert.match(refused.stdout, /^typecheck\s+not run\s/m)
})

test("a release is tagged only on main, at the versions both package files carry, after the release check passed on that commit", async (t) => {
  const directory = await checkout(t)
  assert.match((await run(release, directory, ["0.9.0"])).stderr, /Not tagging: the release check has not passed here/)
  assert.equal((await run(releaseCheck, directory, ["--allow-missing", "docker,browser"])).code, 0)
  assert.match((await run(release, directory, ["0.9.1"])).stderr, /Not tagging: package\.json says 0\.9\.0 and packages\/workflow\/package\.json says 0\.9\.0, not 0\.9\.1/)
  git(directory, "switch", "--quiet", "-c", "dev")
  assert.match((await run(release, directory, ["0.9.0"])).stderr, /Not tagging: HEAD is on dev, not main/)
  git(directory, "switch", "--quiet", "main")
  await writeFile(path.join(directory, "install"), "#!/bin/sh\necho changed\n")
  git(directory, "commit", "--quiet", "-am", "after the check")
  assert.match((await run(release, directory, ["0.9.0"])).stderr, /Not tagging: the release check last passed on \w{12}, not on HEAD \w{12}/)
  git(directory, "reset", "--quiet", "--hard", "HEAD~1")
  const tagged = await run(release, directory, ["nurelcode-v0.9.0"])
  assert.equal(tagged.code, 0, tagged.stderr)
  assert.match(tagged.stdout, /Tagged nurelcode-v0\.9\.0 on \w{12} \(its release check allowed missing docker, browser\)\. Publish it with: git push origin main nurelcode-v0\.9\.0/)
  assert.equal(git(directory, "rev-parse", "nurelcode-v0.9.0^{commit}"), git(directory, "rev-parse", "HEAD"))
  assert.equal(git(directory, "cat-file", "-t", "nurelcode-v0.9.0"), "tag", "an annotated tag")
  assert.match((await run(release, directory, ["0.9.0"])).stderr, /Not tagging: nurelcode-v0\.9\.0 already exists/)
})
