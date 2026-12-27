import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// npm run release -- X.Y.Z (or nurelcode-vX.Y.Z): tags the release, only when HEAD is on main
// without local changes, both package.json versions are X.Y.Z, and npm run release-check passed on
// exactly this commit (.nurel/release-check.json, test/release-check.js). It never pushes: it says
// what to push. NURELCODE_RELEASE_CHECKOUT names another checkout, for its own tests.
const checkout = path.resolve(process.env.NURELCODE_RELEASE_CHECKOUT || fileURLToPath(new URL("../../../", import.meta.url)))
const asked = process.argv[2]
if (!asked || process.argv.length > 3) refuse("Usage: npm run release -- X.Y.Z (the version both package.json files carry)", 2)
const version = asked.replace(/^nurelcode-v/, "")
const tag = `nurelcode-v${version}`
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) refuse(`${asked} is not a release version (X.Y.Z or X.Y.Z-pre.N)`, 2)
const head = git(["rev-parse", "HEAD"])
const branch = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: checkout, encoding: "utf8" }).stdout.trim()
if (branch !== "main") refuse(`HEAD is on ${branch || "no branch (detached)"}, not main: releases are tagged on main`)
if (git(["status", "--porcelain", "--untracked-files=no"])) refuse("the checkout has local changes: a release tags a commit as it is")
const versions = ["package.json", "packages/workflow/package.json"].map((file) => [file, JSON.parse(git(["show", `HEAD:${file}`])).version])
const wrong = versions.filter(([, each]) => each !== version)
if (wrong.length) refuse(`${wrong.map(([file, each]) => `${file} says ${each}`).join(" and ")}, not ${version}: commit the version first`)
if (spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: checkout }).status === 0) refuse(`${tag} already exists`)
const passed = path.join(checkout, ".nurel", "release-check.json")
const record = existsSync(passed) ? JSON.parse(readFileSync(passed, "utf8")) : undefined
if (record?.commit !== head) refuse(record ? `the release check last passed on ${record.commit.slice(0, 12)}, not on HEAD ${head.slice(0, 12)}: run npm run release-check` : "the release check has not passed here: run npm run release-check")
git(["tag", "-a", tag, "-m", `NurelCode ${version}`, head])
console.log(`Tagged ${tag} on ${head.slice(0, 12)}${record.allowedMissing?.length ? ` (its release check allowed missing ${record.allowedMissing.join(", ")})` : ""}. Publish it with: git push origin main ${tag}`)

function refuse(reason, code = 1) {
  console.error(`Not tagging: ${reason}.`)
  process.exit(code)
}

function git(args) {
  const result = spawnSync("git", args, { cwd: checkout, encoding: "utf8" })
  if (result.status !== 0) refuse(`git ${args.join(" ")} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}
