import { execFile } from "node:child_process"
import { lstat, readdir, readFile, readlink } from "node:fs/promises"
import path from "node:path"
import { gitBinary } from "./git-binary.js"
import { runGit } from "./team-worktree.js"

// The first expected entry the working directory no longer holds, judged by content
// rather than git's stat cache, which a same-size edit with a restored mtime (or a
// loosened shared config) can fool. Entries are { name, mode, blob }; mode "000000"
// means the path must be absent. A regular file holds its entry when its bytes are the
// blob's, or exactly the bytes Git's own checkout writes for that blob at that path (line
// endings, ident, working-tree-encoding: what `*.txt eol=crlf` makes of it). A file is never
// cleaned into a blob, which would let a conversion map an edit onto it, and no external
// filter runs (a planted one could vouch for anything): a file such a filter writes (LFS)
// reads as differing, and callers fail closed. Submodules are not compared.
export async function differingPath(directory, entries, { modes = false } = {}) {
  const files = []
  const fold = (name) => name.normalize("NFC").toLowerCase()
  const expected = new Set(entries.filter((item) => item.mode !== "000000").map((item) => fold(item.name)))
  for (const entry of entries.filter((item) => item.mode !== "160000")) {
    const info = await lstat(path.join(directory, entry.name)).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return; throw error })
    if (entry.mode === "000000") {
      // A case-only rename: a case-folding disk finds the path it deletes as the one it writes,
      // which its folder lists under the new spelling only.
      if (info && !(expected.has(fold(entry.name)) && !(await readdir(path.dirname(path.join(directory, entry.name)))).includes(path.basename(entry.name)))) return entry.name
      continue
    }
    if (!info) return entry.name
    if (entry.mode === "120000") {
      if (!info.isSymbolicLink() || await readlink(path.join(directory, entry.name)) !== (await runGit(directory, ["cat-file", "blob", entry.blob])).toString("utf8")) return entry.name
      continue
    }
    if (!info.isFile() || (modes && (info.mode & 0o111 ? "100755" : "100644") !== entry.mode)) return entry.name
    files.push({ ...entry, size: info.size })
  }
  for (let start = 0; start < files.length; start += 200) {
    const chunk = files.slice(start, start + 200)
    const hashes = (await runGit(directory, ["hash-object", "--no-filters", "--", ...chunk.map((item) => item.name)])).toString("utf8").trim().split("\n")
    const changed = chunk.filter((item, position) => hashes[position] !== item.blob)
    if (!changed.length) continue
    const written = await checkedOut(directory, changed)
    for (const [index, item] of changed.entries())
      if (written[index]?.length !== item.size || !written[index].equals(await readFile(path.join(directory, item.name)))) return item.name
  }
}

// The bytes Git's checkout writes for each entry's blob at its path, through Git's built-in
// conversions only: every configured filter driver is blanked for this one read, so no project
// command runs. Undefined (nothing proven) for an entry Git cannot write so, or when a driver's name
// cannot be passed to Git exactly. One git per entry: cat-file --batch --filters reports the blob's
// size, not the converted one, so its output cannot be split.
async function checkedOut(directory, entries) {
  const keys = await runGit(directory, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."])
    .then((bytes) => bytes.toString("utf8").split("\0").filter(Boolean), (error) => { if (error.code === 1) return []; throw error })
  const drivers = [...new Set(keys.map((key) => key.slice(7, key.lastIndexOf("."))))]
  if (drivers.some((name) => !name || name.includes("="))) return []
  const blank = drivers.flatMap((name) => [...["clean", "smudge", "process"].map((key) => `filter.${name}.${key}=`), `filter.${name}.required=false`].flatMap((setting) => ["-c", setting]))
  const written = []
  for (const entry of entries) written.push(await new Promise((resolve) => execFile(gitBinary(),
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", ...blank, "cat-file", "--filters", `--path=${entry.name}`, entry.blob], {
      // A checkout larger than its file differs anyway.
      cwd: directory, encoding: "buffer", maxBuffer: entry.size + 1, timeout: 60000, killSignal: "SIGKILL",
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => resolve(error ? undefined : stdout))))
  return written
}
