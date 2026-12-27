import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { findLaunchers, launcherScript, shortProblem, writeLaunchers } from "../src/shortcut.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))

// A home with the nurelcode command setup writes in ~/.local/bin, and a PATH of its own: a folder
// holding a stand-in nc (netcat on macOS) first, then that bin folder, node and the system's.
async function machine(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurelcode-shortcut-"))
  removeLast(t, directory)
  const home = path.join(directory, "home")
  const bin = path.join(home, ".local", "bin")
  const stubs = path.join(directory, "stubs")
  await mkdir(bin, { recursive: true })
  await mkdir(stubs)
  await writeFile(path.join(stubs, "nc"), "#!/bin/sh\necho netcat\n", { mode: 0o755 })
  const settings = { runtime: path.join(directory, "runtime"), registry: path.join(directory, "workflow.json"), node: process.execPath, entry }
  await writeLaunchers(path.join(bin, "nurelcode"), settings)
  const searchPath = [stubs, bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter)
  const env = { ...process.env, HOME: home, PATH: searchPath }
  delete env.NURELCODE_REGISTRY
  return { directory, home, bin, stubs, settings, searchPath, env, nurelcode: (...args) => execute(process.execPath, [cli, ...args], directory, env) }
}

async function execute(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  const [code] = await once(child, "close")
  return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
}

test("a launcher whose Node.js is gone, with none on PATH, says what it needs and how to set it up, not sh's not found", { skip: existsSync("/usr/bin/node") && "/usr/bin/node is on the bare PATH" }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurelcode-shortcut-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const launcher = path.join(directory, "nurelcode")
  await writeFile(launcher, launcherScript({ runtime: path.join(directory, "runtime"), registry: path.join(directory, "workflow.json"), node: path.join(directory, "gone", "node"), entry }), { mode: 0o755 })
  const child = spawn("/bin/sh", [launcher, "version"], { env: { PATH: "/usr/bin:/bin", HOME: directory }, stdio: ["ignore", "pipe", "pipe"] })
  const errors = []
  child.stderr.on("data", (chunk) => errors.push(chunk))
  const [code] = await once(child, "close")
  assert.equal(code, 127)
  assert.equal(Buffer.concat(errors).toString(), `NurelCode needs Node.js 22 or newer and finds none: ${path.join(directory, "gone", "node")} is gone and no node is on PATH. Run ./install in ${path.resolve(entry, "../../../..")} to set it up again.\n`)
})

test("a short command is refused when it is already a command on PATH or a shell builtin, with a free name to try", async (t) => {
  const box = await machine(t)
  assert.equal(await shortProblem("nc", { searchPath: box.searchPath }), `nc is already ${path.join(box.stubs, "nc")} on this machine. Try ncode, which is free.`)
  for (const name of ["cd", "test", "if"]) assert.equal(await shortProblem(name, { searchPath: box.searchPath }), `${name} is a shell builtin or keyword. Try ncode, which is free.`)
  assert.match(await shortProblem("NC", { searchPath: box.searchPath }), /^"NC" cannot be a command name: use 2 to 16 lowercase letters/)
  assert.match(await shortProblem("nurelcode", { searchPath: box.searchPath }), /^nurelcode is NurelCode's own command already/)
  assert.equal(await shortProblem("ncode", { searchPath: box.searchPath }), undefined)
  // The folder it would go into counts even off PATH; NurelCode's own launcher there is no conflict.
  const elsewhere = path.join(box.directory, "elsewhere")
  await mkdir(elsewhere)
  await writeFile(path.join(elsewhere, "ncode"), "#!/bin/sh\necho mine\n", { mode: 0o755 })
  assert.equal(await shortProblem("nc", { searchPath: box.searchPath, directory: elsewhere }), `nc is already ${path.join(box.stubs, "nc")} on this machine. Try nurel, which is free.`)
  await writeFile(path.join(elsewhere, "ncode"), launcherScript(box.settings), { mode: 0o755 })
  assert.equal(await shortProblem("ncode", { searchPath: box.searchPath, directory: elsewhere }), undefined)
})

test("with zsh as the user's shell its builtins are refused, though /bin/sh lacks them, and a free name still passes", { skip: !existsSync("/bin/zsh") && "/bin/zsh is not installed" }, async (t) => {
  const box = await machine(t)
  for (const name of ["autoload", "rehash", "whence", "zmodload"]) {
    assert.equal(await shortProblem(name, { searchPath: box.searchPath, shell: "/bin/sh" }), undefined, `/bin/sh alone does not know ${name}`)
    assert.equal(await shortProblem(name, { searchPath: box.searchPath, shell: "/bin/zsh" }), `${name} is a shell builtin or keyword. Try ncode, which is free.`)
  }
  assert.equal(await shortProblem("ncode", { searchPath: box.searchPath, shell: "/bin/zsh" }), undefined)
  // $SHELL is the shell asked; one that is not installed knows nothing and fails nothing.
  const refused = await execute(process.execPath, [cli, "shortcut", "add", "autoload"], box.directory, { ...box.env, SHELL: "/bin/zsh" })
  assert.equal(refused.code, 1)
  assert.equal(refused.errors, "autoload is a shell builtin or keyword. Try ncode, which is free.\n")
  assert.equal(await shortProblem("autoload", { searchPath: box.searchPath, shell: path.join(box.directory, "missing", "zsh") }), undefined)
})

test("with bash as the user's shell its builtins are refused, read without its startup files", { skip: !existsSync("/bin/bash") && "/bin/bash is not installed" }, async (t) => {
  const box = await machine(t)
  assert.equal(await shortProblem("compgen", { searchPath: box.searchPath, shell: "/bin/bash" }), "compgen is a shell builtin or keyword. Try ncode, which is free.")
  assert.equal(await shortProblem("ncode", { searchPath: box.searchPath, shell: "/bin/bash" }), undefined)
})

test("nurelcode shortcut adds a managed launcher that runs NurelCode, shows it, and removes only NurelCode's own", async (t) => {
  const box = await machine(t)
  const none = await box.nurelcode("shortcut")
  assert.equal(none.code, 0, none.errors)
  assert.equal(none.output, "No short command. Add one with nurelcode shortcut add NAME (ncode is free).\n")
  const taken = await box.nurelcode("shortcut", "add", "nc")
  assert.equal(taken.code, 1)
  assert.equal(taken.errors, `nc is already ${path.join(box.stubs, "nc")} on this machine. Try ncode, which is free.\n`)
  const builtin = await box.nurelcode("shortcut", "add", "cd")
  assert.equal(builtin.code, 1)
  assert.match(builtin.errors, /^cd is a shell builtin or keyword\. Try ncode, which is free\./)
  assert.deepEqual((await readdir(box.bin)).sort(), ["nurelcode"], "nothing was written for a refused name")

  const added = await box.nurelcode("shortcut", "add", "ncode")
  assert.equal(added.code, 0, added.errors)
  assert.equal(added.output, `ncode now runs NurelCode, the same as nurelcode (${path.join(box.bin, "ncode")}).\n`)
  const ncode = path.join(box.bin, "ncode")
  assert.equal(await readFile(ncode, "utf8"), await readFile(path.join(box.bin, "nurelcode"), "utf8"), "the same launcher as nurelcode")
  assert.match(await readFile(ncode, "utf8"), /^#!\/bin\/sh\n# nurelcode managed launcher\n# nurelcode short command: ncode\n/)
  assert.ok((await stat(ncode)).mode & 0o111)
  const help = await execute("ncode", ["help"], box.directory, box.env)
  assert.equal(help.code, 0, help.errors)
  assert.match(help.output, /shortcut \[add NAME\|remove\] +Show, add or remove a short command/, "ncode runs this NurelCode's entry.js")
  assert.equal((await box.nurelcode("shortcut")).output, `Short command: ncode (${ncode}), the same as nurelcode.\n`)
  assert.deepEqual((await findLaunchers(entry, { home: box.home, searchPath: box.searchPath })).map((launcher) => path.basename(launcher.file)).sort(), ["ncode", "nurelcode"])

  // Changing it removes the old one, which was NurelCode's own.
  const changed = await box.nurelcode("shortcut", "add", "nco")
  assert.equal(changed.code, 0, changed.errors)
  assert.match(changed.output, /; ncode was removed\.\n$/)
  assert.deepEqual((await readdir(box.bin)).sort(), ["nco", "nurelcode"])

  // A command of another program's that took its place is never removed.
  await writeFile(path.join(box.bin, "nco"), "#!/bin/sh\necho another program\n", { mode: 0o755 })
  const refused = await box.nurelcode("shortcut", "remove")
  assert.equal(refused.code, 1)
  assert.equal(refused.errors, `${path.join(box.bin, "nco")} is not NurelCode's launcher, so it stays as it is. nurelcode shortcut add NAME sets another short command.\n`)
  assert.equal(await readFile(path.join(box.bin, "nco"), "utf8"), "#!/bin/sh\necho another program\n")
  assert.match(await readFile(path.join(box.bin, "nurelcode"), "utf8"), /# nurelcode short command: nco\n/)

  await rm(path.join(box.bin, "nco"))
  await box.nurelcode("shortcut", "add", "ncode")
  const removed = await box.nurelcode("shortcut", "remove")
  assert.equal(removed.code, 0, removed.errors)
  assert.equal(removed.output, "Removed the short command ncode; nurelcode stays.\n")
  assert.deepEqual(await readdir(box.bin), ["nurelcode"])
  assert.match(await readFile(path.join(box.bin, "nurelcode"), "utf8"), /# nurelcode short command: -\n/, "the answer is remembered: none")
  assert.equal((await box.nurelcode("shortcut", "remove")).output, "There is no short command to remove.\n")
  const misuse = await box.nurelcode("shortcut", "add")
  assert.equal(misuse.code, 1)
  assert.match(misuse.errors, /^shortcut add needs NAME\. Use nurelcode shortcut add NAME\n/)
})

test("nurelcode shortcut says to run setup when this NurelCode has no nurelcode command yet", async (t) => {
  const box = await machine(t)
  await rm(path.join(box.bin, "nurelcode"))
  const result = await box.nurelcode("shortcut", "add", "ncode")
  assert.equal(result.code, 1)
  assert.match(result.errors, /^This NurelCode has no nurelcode command on PATH, in ~\/\.local\/bin or in ~\/bin yet: run \.\/setup\.sh in .+ first\n$/)
  assert.deepEqual(await readdir(box.bin), [])
})
