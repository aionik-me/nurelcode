import { lstat, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { existingStore } from "./live-config.js"
import { findProject } from "./project-root.js"
import { runGit } from "./team-worktree.js"

// Resolve both scopes before reading sessions or attaching a host. A child
// workspace changes chat/project state only. Git still finds enclosing repos.
export async function chooseWorkspace(start, project, { input = process.stdin, output = process.stdout } = {}) {
  const here = await realpath(start)
  const parent = project.folder
  if (here === parent) return here
  const before = await ownership(here, parent)
  if (!input.isTTY || !output.isTTY)
    throw new Error(`Choose a workspace before launching. Use --workspace . for ${here} or --workspace ${JSON.stringify(parent)} for the parent project.`)
  const team = await existingStore(parent).catch(() => undefined)
  const active = team && await team.tasks({ activeOnly: true }).catch(() => undefined)
  const display = (folder) => JSON.stringify(folder).slice(1, -1)
  output.write([
    "", "Where do you want to work?", "",
    `  1  This folder     ${display(here)}`,
    `  2  Parent project  ${display(parent)}`,
    ...(active?.length ? [`     ${active.length} active parent task${active.length === 1 ? "" : "s"} will keep running.`] : []),
    "",
    ...(before.git ? [`Git checkout         ${display(before.git)}`,
      "This folder has separate chats but shares Git with the parent.",
      "Use the checkout root for team work or a folder outside it for a separate repository."] :
      ["This folder has its own chats and project settings. No repository will be created by this choice."]),
    "", "Choose 1 or 2, then Enter. Esc cancels.  ",
  ].join("\n"))
  const selection = await readChoice(input, output)
  if (!selection) return
  const after = await ownership(here, parent)
  if (JSON.stringify(before) !== JSON.stringify(after) || await realpath(start) !== here)
    throw new Error("The workspace or its Git checkout changed while you were choosing. Launch again to check the current folders.")
  return selection === "1" ? here : parent
}

async function ownership(here, parent) {
  if ((await findProject(here)).folder !== parent || await realpath(here) !== here)
    throw new Error("The project folder changed. Launch again to check the current folders.")
  const identity = async (folder) => {
    const info = await stat(folder, { bigint: true })
    return `${info.dev}:${info.ino}`
  }
  const roots = { here: await identity(here), parent: await identity(parent) }
  const marker = async (file) => lstat(file).catch((error) => { if (error.code !== "ENOENT") throw error })
  const state = path.join(parent, ".nurel")
  if (await marker(state)) roots.state = await identity(state)
  for (let folder = here; ; folder = path.dirname(folder)) {
    if (await marker(path.join(folder, ".git"))) {
      const resolve = async (flag) => realpath((await runGit(here, ["rev-parse", flag])).toString().replace(/\r?\n$/, ""))
      const git = await resolve("--show-toplevel")
      if (git !== folder) throw new Error("Git reported a different checkout. Check the working directory before launching.")
      const directory = await resolve("--absolute-git-dir")
      const head = (await runGit(here, ["symbolic-ref", "-q", "HEAD"]).catch((error) => {
        if (error.code === 1) return "detached"
        throw error
      })).toString().trim()
      const commit = (await runGit(here, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch((error) => {
        if (error.code === 1) return "unborn"
        throw error
      })).toString().trim()
      return { ...roots, git, directory, checkout: await identity(directory), head, commit }
    }
    if (path.dirname(folder) === folder) return roots
  }
}

// This prompt owns stdin only while visible. A bare Enter never opens a
// project. Restore the previous mode before giving input to the runtime.
function readChoice(input, output) {
  const raw = input.isRaw === true
  const flowing = input.readableFlowing
  let selected = ""
  const pending = Promise.withResolvers()
  const receive = (bytes) => {
    const key = bytes.toString()
    if (/^[\x1b\x03\x04]+$/.test(key)) return pending.resolve()
    if (key === "\x7f" || key === "\b") {
      if (selected) output.write("\b \b")
      selected = ""
      return
    }
    if (!/^[12]?(?:\r\n?|\n)?$/.test(key)) return
    if (/^[12]/.test(key)) {
      output.write((selected ? "\b" : "") + key[0])
      selected = key[0]
    }
    if (selected && /[\r\n]/.test(key)) pending.resolve(selected)
  }
  input.setRawMode(true)
  input.on("data", receive)
  input.once("end", pending.resolve)
  input.once("close", pending.resolve)
  input.once("error", pending.reject)
  input.resume()
  return pending.promise.finally(() => {
    input.off("data", receive)
    input.off("end", pending.resolve)
    input.off("close", pending.resolve)
    input.off("error", pending.reject)
    if (!flowing) input.pause()
    if (!input.destroyed) input.setRawMode(raw)
    output.write("\n")
  })
}
