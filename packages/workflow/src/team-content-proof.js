import { execFile, spawn } from "node:child_process"
import { lstat } from "node:fs/promises"
import path from "node:path"
import { differingPath } from "./git-content.js"
import { gitBinary } from "./git-binary.js"

// Compare every tracked path to immutable tree objects, by bytes (raw, or as Git's built-in
// checkout conversions write them) and executable modes. Clean filters and cached index stats
// cannot vouch for content. Files an external filter writes and submodules cannot pass this
// proof (unprovableContent names them before a task starts). The caller checks the real index
// and untracked/ignored paths separately.
export async function checkoutMatchesTree(directory, tree) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw new Error("Invalid content-proof tree")
  const batch = []
  for await (const entry of treeEntries(directory, tree)) {
    if (entry.mode === "160000") return false
    if (entry.mode === "040000") {
      const info = await lstat(path.join(directory, entry.name)).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return; throw error })
      if (!info?.isDirectory()) return false
      continue
    }
    batch.push(entry)
    if (batch.length < 200) continue
    if (await differingPath(directory, batch, { modes: true })) return false
    batch.length = 0
  }
  return !await differingPath(directory, batch, { modes: true })
}

// Why no checkout of tree in this repository can pass checkoutMatchesTree, if one cannot: a submodule
// entry, or a tracked file under a configured external filter (Git LFS is one), whose checkout only
// the filter's own command could vouch for. Read once before a task starts, so a coder never works
// toward a candidate that cannot be submitted. Neither query runs a filter.
export async function unprovableContent(directory, tree) {
  const files = []
  for await (const entry of treeEntries(directory, tree)) {
    if (entry.mode === "160000") return `${entry.name} is a Git submodule. NurelCode's team mode proves every file of a coder's checkout against the commit it submits, and cannot prove a submodule's files, so it does not run coders in a repository with submodules`
    if (entry.mode !== "040000") files.push(entry.name)
  }
  const git = (args, input) => new Promise((resolve, reject) => {
    const child = execFile(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd: directory, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: 60000, killSignal: "SIGKILL",
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error) })
    child.stdin.end(input)
  })
  const configured = await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"])
    .catch((error) => { if (error.code === 1) return Buffer.alloc(0); throw error })
  const filters = new Set(configured.toString("utf8").split("\0").filter(Boolean).map((key) => key.slice(7, key.lastIndexOf("."))))
  if (!filters.size || !files.length) return
  const answers = (await git(["check-attr", "-z", "--stdin", "filter"], `${files.join("\0")}\0`)).toString("utf8").split("\0")
  const filtered = Array.from({ length: Math.floor(answers.length / 3) }, (_, index) => ({ file: answers[3 * index], filter: answers[3 * index + 2] })).filter((item) => filters.has(item.filter))
  if (!filtered.length) return
  return `${filtered[0].file} has the Git attribute filter=${filtered[0].filter}${filtered.length > 1 ? `, like ${filtered.length - 1} other tracked file${filtered.length === 2 ? "" : "s"}` : ""}, and filter "${filtered[0].filter}" is configured (Git LFS is such a filter). Git writes such a file through the filter's own command, so NurelCode's team mode cannot prove a coder's checkout of it, and does not run coders in this repository while the filter applies`
}

// Stream listings instead of buffering a recursive tree or a dirty-file report:
// a large checkout uses a bounded batch, and an early mismatch stops our child.
export async function* treeEntries(directory, tree) {
  const child = spawn(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "ls-tree", "--full-tree", "-r", "-t", "-z", tree], {
    cwd: directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" },
  })
  const state = { ended: false, pending: Buffer.alloc(0), stderr: "" }
  child.stderr.on("data", (chunk) => { state.stderr = (state.stderr + chunk.toString("utf8")).slice(-8192) })
  const done = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }))
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  try {
    for await (const chunk of child.stdout) {
      state.pending = Buffer.concat([state.pending, chunk])
      for (;;) {
        const end = state.pending.indexOf(0)
        if (end < 0) break
        const field = state.pending.subarray(0, end)
        state.pending = state.pending.subarray(end + 1)
        const separator = field.indexOf(9)
        const [mode, kind, blob] = field.subarray(0, separator).toString("ascii").split(" ")
        const name = field.subarray(separator + 1).toString("utf8")
        if (separator < 0 || !name || name.startsWith("/") || name.split("/").some((part) => !part || [".", ".."].includes(part))
          || !Buffer.from(name).equals(field.subarray(separator + 1)) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(blob)
          || !(mode === "040000" && kind === "tree" || mode === "160000" && kind === "commit" || ["100644", "100755", "120000"].includes(mode) && kind === "blob"))
          throw new Error("Content proof received an invalid or unsupported Git tree entry")
        yield { name, mode, blob }
      }
      if (state.pending.length > 1024 * 1024) throw new Error("Content-proof tree entry exceeds 1 MiB")
    }
    if (state.pending.length) throw new Error("Content-proof tree listing ended with an incomplete entry")
    state.ended = true
  } finally {
    if (!state.ended && child.exitCode === null && child.signalCode === null) child.kill()
    const result = await done
    if (result.error) throw result.error
    if (state.ended && result.code !== 0) throw new Error(`Content-proof tree listing failed (${result.signal ?? result.code}): ${state.stderr}`)
  }
}
