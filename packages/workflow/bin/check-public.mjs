import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const cwd = fileURLToPath(new URL("../../../", import.meta.url))
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd()
const tracked = new Set(git("ls-files", "-z").split("\0").filter(Boolean))
const ignored = git("ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "-z").split("\0").filter(Boolean)
const errors = []
if (git("status", "--porcelain", "--untracked-files=normal")) errors.push("Commit or set aside local changes before checking a release.")
for (const file of ignored) errors.push("Tracked despite .gitignore " + file)
for (const file of tracked) {
  if (file.startsWith("packages/workflow/assets-starter/") && file !== "packages/workflow/assets-starter/catalogue.jsonl")
    errors.push("Unexpected starter file " + file)
  if (/\.(patch|bundle|diff)$/i.test(file)) errors.push("Review embedded repository material " + file)
}
for (const name of ["README.md", "LICENSE", "NOTICE.md", "SECURITY.md", "install.ps1", "packages/workflow/assets-starter/catalogue.jsonl"]) {
  if (!tracked.has(name)) errors.push("Missing " + name)
}
for (const name of ["install", "setup.sh", "bin/install-wsl", "bin/nurelcode"]) {
  if (!git("ls-files", "--stage", "--", name).startsWith("100755 ")) errors.push("Missing or non-executable launcher " + name)
}
const version = JSON.parse(git("show", "HEAD:package.json")).version
if (!version || version !== JSON.parse(git("show", "HEAD:packages/workflow/package.json")).version)
  errors.push("Release versions disagree.")
if (errors.length) {
  console.error(errors.join("\n"))
  process.exitCode = 1
} else {
  console.log(`Checked ${tracked.size} tracked paths and release layout for ${version}. Review credentials, history and media separately.`)
}
