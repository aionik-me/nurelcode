import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readChanges, readDiff, readCommitted, groupChanges, changeKey, parseDiff, parseNumstat, parseStatus, REMOTE_NOTE } from "../src/files-git.js"
import { removeLast } from "./fixtures/remove-last.js"

const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
const git = (root, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, env, encoding: "utf8" })

async function repository(t, files = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-files-git-")))
  removeLast(t, root)
  git(root, "init", "-q", "-b", "main")
  await write(root, files)
  if (Object.keys(files).length) {
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "start")
  }
  return root
}

const write = (root, files) => Promise.all(Object.entries(files).map(async ([name, content]) => {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await writeFile(path.join(root, name), content)
}))

const pick = (changes, file, staged) => changes.files.find((item) => item.path === file && (staged === undefined || item.staged === staged))
const reply = (data) => Promise.resolve({ data })
const shown = (diff) => diff.hunks.flatMap((hunk) => hunk.lines.map((line) => `${{ add: "+", del: "-", context: " " }[line.kind]}${line.old ?? "."}:${line.new ?? "."} ${line.text}`))

test("changes list each side of a file with git's counts, the branch, upstream and ahead/behind", async (t) => {
  const root = await repository(t, { "notes.txt": "one\ntwo\nthree\n", "both.txt": "a\nb\n", "gone.txt": "bye\n", "old-name.txt": "keep\nthis\n", "picture.bin": Buffer.from([0, 1, 2, 3]) })
  git(root, "branch", "base")
  await write(root, { "extra.txt": "x\n" })
  git(root, "add", "extra.txt")
  git(root, "commit", "-q", "-m", "ahead")
  git(root, "branch", "--set-upstream-to=base")
  await write(root, { "notes.txt": "one\n2\nthree\nfour\n", "both.txt": "a\nb\nstaged\n", "new.txt": "fresh\n", "untracked dir/deep.txt": "1\n2\n3", "picture.bin": Buffer.from([0, 9, 9, 9, 9]) })
  git(root, "add", "both.txt", "new.txt")
  await write(root, { "both.txt": "a\nb\nstaged\nunstaged\n" })
  await unlink(path.join(root, "gone.txt"))
  git(root, "mv", "old-name.txt", "new-name.txt")
  const changes = await readChanges({ root })
  assert.equal(changes.repo, true)
  assert.equal(changes.local, true)
  assert.equal(changes.branch, "main")
  assert.equal(changes.upstream, "base")
  assert.deepEqual([changes.ahead, changes.behind], [1, 0])
  assert.deepEqual(pick(changes, "notes.txt"), { path: "notes.txt", status: "modified", staged: false, added: 2, removed: 1, from: undefined })
  assert.deepEqual(pick(changes, "both.txt", true), { path: "both.txt", status: "modified", staged: true, added: 1, removed: 0, from: undefined })
  assert.deepEqual(pick(changes, "both.txt", false), { path: "both.txt", status: "modified", staged: false, added: 1, removed: 0, from: undefined }, "staged and unstaged edits are listed apart")
  assert.deepEqual(pick(changes, "new.txt"), { path: "new.txt", status: "added", staged: true, added: 1, removed: 0, from: undefined })
  assert.deepEqual(pick(changes, "gone.txt"), { path: "gone.txt", status: "deleted", staged: false, added: 0, removed: 1, from: undefined })
  assert.deepEqual(pick(changes, "new-name.txt"), { path: "new-name.txt", status: "renamed", staged: true, added: 0, removed: 0, from: "old-name.txt" })
  assert.deepEqual(pick(changes, "untracked dir/deep.txt"), { path: "untracked dir/deep.txt", status: "untracked", staged: false, added: 3, removed: 0, from: undefined },
    "untracked files are listed one by one, a last line without a newline counted")
  assert.equal(pick(changes, "picture.bin").binary, true)
  assert.equal(pick(changes, "picture.bin").added, undefined)
  assert.equal(changes.files.length, 8)
})

test("a project folder inside a repository sees only its own changes, by paths relative to it", async (t) => {
  const repo = await repository(t, { "top.txt": "top\n", "app/src/main.js": "1\n" })
  await write(repo, { "top.txt": "changed\n", "app/src/main.js": "2\n", "app/added.txt": "a\n" })
  const root = path.join(repo, "app")
  const changes = await readChanges({ root })
  assert.deepEqual(changes.files.map((file) => [file.path, file.status, file.added]), [["src/main.js", "modified", 1], ["added.txt", "untracked", 1]])
  assert.deepEqual(shown(await readDiff({ root, path: "src/main.js" })), ["-1:. 1", "+.:1 2"])
})

test("the Changes view leaves out the runtime's own folder, read by local git or through the runtime, and leaves it on disk", async (t) => {
  const root = await repository(t, { "notes.txt": "one\n", ".opencode/opencode.json": "{}\n" })
  await write(root, { "notes.txt": "one\ntwo\n", ".opencode/opencode.json": "{\"x\":1}\n", ".opencode/plans/1-plan.md": "plan\n", "app/.OpenCode/agents/a.md": "a\n", "loose.txt": "l\n" })
  const local = await readChanges({ root })
  assert.deepEqual(local.files.map((file) => [file.path, file.status]), [["notes.txt", "modified"], ["loose.txt", "untracked"]])
  assert.equal(local.omitted, 0)
  const remote = {
    file: { list: () => reply([{ name: "elsewhere.txt" }]) },
    path: { get: () => reply({ worktree: "/srv/project", directory: "/srv/project" }) },
    vcs: { get: () => reply({ branch: "main" }), status: () => reply([{ file: ".opencode/plans/1-plan.md", additions: 1, deletions: 0, status: "added" }, { file: "notes.txt", additions: 1, deletions: 0, status: "modified" }]) },
  }
  assert.deepEqual((await readChanges({ root, client: remote })).files.map((file) => file.path), ["notes.txt"])
  assert.deepEqual((await readdir(path.join(root, ".opencode"))).sort(), ["opencode.json", "plans"])
})

test("a folder outside git, and a repository with no commit yet", async (t) => {
  const plain = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-files-plain-")))
  removeLast(t, plain)
  const outside = await readChanges({ root: plain })
  assert.equal(outside.repo, false)
  assert.match(outside.reason, /not a git repository/)
  const root = await repository(t)
  await write(root, { "first.txt": "hello\n", "loose.txt": "l\n" })
  git(root, "add", "first.txt")
  await write(root, { "first.txt": "hello\nagain\n" })
  const changes = await readChanges({ root })
  assert.equal(changes.initial, true)
  assert.equal(changes.branch, "main")
  assert.deepEqual(changes.files.map((file) => [file.path, file.status, file.staged]), [["first.txt", "added", true], ["first.txt", "modified", false], ["loose.txt", "untracked", false]])
  assert.deepEqual(shown(await readDiff({ root, path: "first.txt" })), [" 1:1 hello", "+.:2 again"], "with no commit, both sides show the unstaged edit")
  assert.deepEqual(shown(await readDiff({ root, path: "first.txt", staged: true, status: "added" })), ["+.:1 hello"])
})

test("diffs: numbered hunks, staged or unstaged side, renames, untracked, binary, no newline at the end and CRLF", async (t) => {
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
  const root = await repository(t, { "long.txt": `${lines.join("\n")}\n`, "tail.txt": "end", "dos.txt": "a\r\nb\r\n", "picture.bin": Buffer.from([0, 1, 2]), "moved.txt": "same\ncontent\nhere\n" })
  await write(root, { "long.txt": `${lines.map((line, index) => index === 2 ? "LINE 3" : index === 26 ? "LINE 27" : line).join("\n")}\n`, "tail.txt": "end\nmore", "dos.txt": "a\r\nB\r\n",
    "picture.bin": Buffer.from([0, 7]), "fresh.txt": "new\nfile\n" })
  git(root, "mv", "moved.txt", "renamed.txt")
  await write(root, { "renamed.txt": "same\ncontent\nhere\nplus\n" })
  git(root, "add", "renamed.txt")

  const long = await readDiff({ root, path: "long.txt" })
  assert.deepEqual(long.hunks.map((hunk) => hunk.header), ["@@ -1,6 +1,6 @@", "@@ -24,7 +24,7 @@ line 23"], "two hunks, with git's section text")
  assert.deepEqual(shown(long).slice(0, 4), [" 1:1 line 1", " 2:2 line 2", "-3:. line 3", "+.:3 LINE 3"])
  assert.deepEqual([long.binary, long.truncated], [false, false])

  const tail = await readDiff({ root, path: "tail.txt" })
  assert.deepEqual(shown(tail), ["-1:. end", "+.:1 end", "+.:2 more"])
  assert.deepEqual(tail.hunks[0].lines.map((line) => line.noNewline === true), [true, false, true], "the no-newline marker belongs to the line before it")

  const dos = await readDiff({ root, path: "dos.txt" })
  assert.deepEqual(shown(dos), [" 1:1 a", "-2:. b", "+.:2 B"], "a CR is not part of the text")
  assert.ok(dos.hunks[0].lines.every((line) => line.cr))
  assert.equal(dos.mixedEndings, false)

  assert.deepEqual(await readDiff({ root, path: "picture.bin" }), { path: "picture.bin", hunks: [], binary: true, truncated: false, mixedEndings: false })
  assert.deepEqual(shown(await readDiff({ root, path: "fresh.txt" })), ["+.:1 new", "+.:2 file"], "an untracked file diffs against nothing")
  assert.deepEqual(shown(await readDiff({ root, path: "renamed.txt" })), [" 1:1 same", " 2:2 content", " 3:3 here", "+.:4 plus"], "a staged rename diffs against its old path")
  assert.deepEqual(shown(await readDiff({ root, path: "renamed.txt", staged: true, status: "renamed", from: "moved.txt" })), [" 1:1 same", " 2:2 content", " 3:3 here", "+.:4 plus"])
  assert.equal((await readDiff({ root, path: "clean.txt" })).unavailable, "clean.txt has no changes")

  await write(root, { "long.txt": `${lines.join("\n")}\nstaged\n` })
  git(root, "add", "long.txt")
  await write(root, { "long.txt": `${lines.join("\n")}\nstaged\nunstaged\n` })
  assert.deepEqual(shown(await readDiff({ root, path: "long.txt", staged: true, status: "modified" })).filter((line) => !line.startsWith(" ")), ["+.:31 staged"])
  assert.deepEqual(shown(await readDiff({ root, path: "long.txt", staged: false, status: "modified" })).filter((line) => !line.startsWith(" ")), ["+.:32 unstaged"])
  assert.deepEqual(shown(await readDiff({ root, path: "long.txt" })).filter((line) => !line.startsWith(" ")), ["+.:31 staged", "+.:32 unstaged"], "both sides against HEAD")
})

test("a conflicted file shows its conflict markers against HEAD", async (t) => {
  const root = await repository(t, { "shared.txt": "base\n" })
  git(root, "checkout", "-q", "-b", "other")
  await write(root, { "shared.txt": "theirs\n" })
  git(root, "commit", "-q", "-am", "theirs")
  git(root, "checkout", "-q", "main")
  await write(root, { "shared.txt": "ours\n" })
  git(root, "commit", "-q", "-am", "ours")
  assert.throws(() => git(root, "merge", "-q", "other"))
  const changes = await readChanges({ root })
  assert.deepEqual(changes.files.map((file) => [file.path, file.status, file.staged]), [["shared.txt", "conflicted", false]])
  const diff = await readDiff({ root, path: "shared.txt", status: "conflicted" })
  assert.deepEqual(shown(diff), ["+.:1 <<<<<<< HEAD", " 1:2 ours", "+.:3 =======", "+.:4 theirs", "+.:5 >>>>>>> other"])
})

test("huge diffs are cut and say so", async (t) => {
  const root = await repository(t, { "big.txt": "" })
  await write(root, { "big.txt": Array.from({ length: 6000 }, (_, index) => `row ${index}`).join("\n") })
  const diff = await readDiff({ root, path: "big.txt" })
  assert.equal(diff.truncated, true)
  assert.equal(diff.hunks.flatMap((hunk) => hunk.lines).length, 4000)
  // Past git's output bound the read stops, and what arrived still parses.
  await write(root, { "big.txt": `${"x".repeat(1024)}\n`.repeat(3000) })
  const bounded = await readDiff({ root, path: "big.txt" })
  assert.equal(bounded.truncated, true)
  assert.ok(bounded.hunks[0].lines.length > 1000)
})

test("a status past git's output bound lists whole records only and says the list is incomplete", async (t) => {
  const root = await repository(t, { "a.txt": "a\n" })
  const names = Array.from({ length: 40 }, (_, index) => `untracked-file-with-a-rather-long-name-${String(index).padStart(2, "0")}.txt`)
  await write(root, Object.fromEntries(names.map((name) => [name, "x\n"])))
  const changes = await readChanges({ root, limit: 1500 })
  assert.equal(changes.incomplete, true)
  assert.match(changes.note, /git's list of changes passed .* so it is incomplete/)
  assert.ok(changes.files.length > 0 && changes.files.length < names.length, `${changes.files.length} files`)
  assert.ok(changes.files.every((file) => names.includes(file.path)), "no record cut in two")
  assert.equal((await readChanges({ root })).incomplete, undefined)
})

test("the parsers read git's raw formats", () => {
  const status = parseStatus(["# branch.oid 0123456789abcdef", "# branch.head (detached)", "1 .M N... 100644 100644 100644 aaa aaa with space.txt",
    "2 R. N... 100644 100644 100644 aaa aaa R100 to name.txt", "from name.txt", "u UU N... 100644 100644 100644 100644 aaa bbb ccc both.txt", "? new file", "! ignored.log", ""].join("\0"))
  assert.equal(status.branch, undefined)
  assert.equal(status.detached, "0123456")
  assert.deepEqual(status.files, [{ path: "with space.txt", status: "modified", staged: false }, { path: "to name.txt", status: "renamed", staged: true, from: "from name.txt" },
    { path: "both.txt", status: "conflicted", staged: false }, { path: "new file", status: "untracked", staged: false }])
  assert.deepEqual([...parseNumstat(["3\t1\tplain.txt", "-\t-\tbin.dat", "2\t0\t", "old.txt", "new.txt", ""].join("\0")).entries()],
    [["plain.txt", { added: 3, removed: 1 }], ["bin.dat", { added: undefined, removed: undefined, binary: true }], ["new.txt", { added: 2, removed: 0 }]])
})

test("the runtime's whole-file patches narrow to hunks with three lines of context", () => {
  const before = Array.from({ length: 20 }, (_, index) => `l${index + 1}`)
  const patch = ["Index: notes.txt", "===================================================================", "--- notes.txt", "+++ notes.txt", "@@ -1,20 +1,20 @@",
    ...before.map((line, index) => index === 1 ? "-l2\n+L2" : index === 17 ? "-l18\n+L18" : ` ${line}`).join("\n").split("\n"), "\\ No newline at end of file", ""].join("\n")
  const diff = parseDiff(patch, { context: 3 })
  assert.deepEqual(diff.hunks.map((hunk) => hunk.header), ["@@ -1,5 +1,5 @@", "@@ -15,6 +15,6 @@"])
  assert.deepEqual(shown(diff).slice(0, 3), [" 1:1 l1", "-2:. l2", "+.:2 L2"])
  assert.deepEqual(shown(diff).slice(-3), ["+.:18 L18", " 19:19 l19", " 20:20 l20"])
  assert.equal(diff.hunks.at(-1).lines.at(-1).noNewline, true)
  const added = parseDiff("@@ -0,0 +1,2 @@\n+a\n+b\n", { context: 3 })
  assert.deepEqual(added.hunks.map((hunk) => hunk.header), ["@@ -0,0 +1,2 @@"])
  assert.deepEqual(parseDiff("@@ -1,3 +1,3 @@\n a\r\n-b\n+b\r\n c\r\n").mixedEndings, true)
  const cut = parseDiff(patch, { context: 3, maxLines: 6 })
  assert.equal(cut.truncated, true)
  assert.deepEqual(cut.hunks.map((hunk) => hunk.lines.length), [6])
})

test("a runtime elsewhere is read through its API and says what it cannot show", async (t) => {
  const root = await repository(t, { "notes.txt": "one\n" })
  await write(root, { "notes.txt": "one\ntwo\n" })
  const reply = (data) => Promise.resolve({ data })
  // As 1.19.4 answers: its file status route is always empty; its VCS status runs git status, an
  // untracked file listed as added, and the VCS diff in git mode holds untracked files too.
  const remote = {
    file: { list: () => reply([{ name: "elsewhere.txt" }]), status: () => reply([]) },
    path: { get: () => reply({ home: "/root", state: "/state", config: "/config", worktree: "/srv/project", directory: "/srv/project" }) },
    vcs: {
      get: () => reply({ branch: "feature", default_branch: "main" }),
      status: () => reply([{ file: "gone.txt", additions: 0, deletions: 3, status: "deleted" }, { file: "loose.txt", additions: 4, deletions: 0, status: "added" },
        { file: "notes.txt", additions: 1, deletions: 0, status: "modified" }]),
      diff: () => reply([{ file: "notes.txt", patch: "Index: notes.txt\n===\n--- notes.txt\n+++ notes.txt\n@@ -1,1 +1,2 @@\n one\n+two\n", additions: 1, deletions: 0, status: "modified" },
        { file: "loose.txt", patch: "Index: loose.txt\n===\n--- /dev/null\n+++ loose.txt\n@@ -0,0 +1,1 @@\n+made remotely\n", additions: 1, deletions: 0, status: "added" }]),
    },
  }
  const changes = await readChanges({ root, client: remote })
  assert.equal(changes.local, false)
  assert.equal(changes.branch, "feature")
  assert.equal(changes.note, REMOTE_NOTE)
  assert.deepEqual(changes.files, [{ path: "gone.txt", status: "deleted", staged: false, added: 0, removed: 3 }, { path: "loose.txt", status: "untracked", staged: false, added: 4, removed: 0 },
    { path: "notes.txt", status: "modified", staged: false, added: 1, removed: 0 }])
  assert.deepEqual(groupChanges(changes.files, false).map((group) => [group.label, group.files.map((file) => file.path)]),
    [["Changed", ["gone.txt", "notes.txt"]], ["Untracked", ["loose.txt"]]])
  assert.deepEqual(shown(await readDiff({ root, client: remote, path: "notes.txt" })), [" 1:1 one", "+.:2 two"])
  assert.deepEqual(shown(await readDiff({ root, client: remote, path: "loose.txt" })), ["+.:1 made remotely"])
  assert.match((await readDiff({ root, client: remote, path: "gone.txt" })).unavailable, /does not include gone\.txt/)
  assert.match((await readDiff({ root, client: { file: remote.file }, path: "notes.txt" })).unavailable, /serves no diffs/)
  // A project in a folder of its repository: git names files from the repository's top.
  const nested = { ...remote, path: { get: () => reply({ worktree: "/srv/repo", directory: "/srv/repo/app" }) },
    vcs: { ...remote.vcs, status: () => reply([{ file: "app/src/main.js", additions: 2, deletions: 1, status: "modified" }]) } }
  assert.deepEqual((await readChanges({ root, client: nested, directory: "/srv/repo/app" })).files.map((file) => file.path), ["src/main.js"])
  // Its diff is the selected file's, named the same way, never another file ending in that name.
  const patch = (file, text) => ({ file, patch: `Index: ${file}\n===\n--- ${file}\n+++ ${file}\n@@ -1,1 +1,2 @@\n one\n+${text}\n`, additions: 1, deletions: 0, status: "modified" })
  const twins = { ...nested, vcs: { ...nested.vcs, diff: () => reply([patch("app/a/notes.txt", "NESTED_OTHER_FILE"), patch("app/notes.txt", "ROOT_SELECTED_FILE")]) } }
  assert.deepEqual(shown(await readDiff({ root, client: twins, directory: "/srv/repo/app", path: "notes.txt" })), [" 1:1 one", "+.:2 ROOT_SELECTED_FILE"])
  assert.deepEqual(shown(await readDiff({ root, client: twins, directory: "/srv/repo/app", path: "a/notes.txt" })), [" 1:1 one", "+.:2 NESTED_OTHER_FILE"])
  // A runtime listing this machine's folder is read with local git.
  const names = (await readdir(root)).map((name) => ({ name }))
  const local = { file: { list: () => reply(names) } }
  assert.equal((await readChanges({ root, client: local })).local, true)
})

test("a remote nested project never aliases another repository file to its own row or diff", async (t) => {
  const root = await repository(t, { "local.txt": "local\n" })
  const reply = (data) => Promise.resolve({ data })
  const patch = (file, text) => ({ file, patch: `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-original\n+${text}\n`, additions: 1, deletions: 1, status: "modified" })
  const outside = patch("docs/guide.md", "OUTSIDE_PROJECT")
  const inside = patch("app/docs/guide.md", "INSIDE_PROJECT")
  for (const paths of [{ worktree: "/srv/repo", directory: "/srv/repo/app" }, { worktree: "C:\\repo", directory: "C:\\repo\\app" }]) {
    const client = { file: { list: () => reply([{ name: "server-only.txt" }]) }, path: { get: () => reply(paths) },
      vcs: { get: () => reply({ branch: "main" }), status: () => reply([outside, inside, patch("application/docs/guide.md", "OTHER_PREFIX")]), diff: () => reply([outside, inside]) } }
    const changes = await readChanges({ root, client, directory: paths.directory })
    assert.deepEqual(changes.files.map((file) => file.path), ["docs/guide.md"], "only the actual project-relative file is a row")
    assert.deepEqual(shown(await readDiff({ root, client, directory: paths.directory, path: "docs/guide.md" })), ["-1:. original", "+.:1 INSIDE_PROJECT"])
    const foreign = { ...client, vcs: { ...client.vcs, diff: () => reply([outside]) } }
    assert.match((await readDiff({ root, client: foreign, directory: paths.directory, path: "docs/guide.md" })).unavailable, /does not include docs\/guide\.md/,
      "a same-named file elsewhere is not a substitute when the project file's diff is absent")
  }
})

for (const [kind, paths, file] of [
  ["POSIX backslash folder", { worktree: "/srv/repo", directory: "/srv/repo/app\\tools" }, "app\\tools/notes.txt"],
  ["Windows separators", { worktree: "C:\\repo", directory: "C:\\repo\\app" }, "app\\notes.txt"],
]) test(`remote Changes and diffs name the exact project file with ${kind}`, async () => {
  const reply = (data) => Promise.resolve({ data })
  const client = { file: { list: () => reply([{ name: "elsewhere.txt" }]) }, path: { get: () => reply(paths) }, vcs: {
    get: () => reply({ branch: "main" }), status: () => reply([{ file, additions: 1, deletions: 1, status: "modified" }]),
    diff: () => reply([{ file, additions: 1, deletions: 1, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new\n" }]),
  } }
  assert.deepEqual((await readChanges({ root: "/nowhere", client })).files.map((entry) => entry.path), ["notes.txt"])
  assert.deepEqual((await readDiff({ root: "/nowhere", client, path: "notes.txt" })).hunks[0].lines.map((line) => line.text), ["old", "new"])
})

test("remote project filtering happens before the status limit; a repository-root project retains all its paths", async () => {
  const reply = (data) => Promise.resolve({ data })
  const status = [...Array.from({ length: 2100 }, (_, at) => ({ file: `elsewhere/${at}.txt`, additions: 1, deletions: 0, status: "modified" })),
    { file: "app/one.txt", additions: 1, deletions: 0, status: "modified" }, { file: "app/two.txt", additions: 0, deletions: 1, status: "deleted" }]
  const client = (directory) => ({ file: { list: () => reply([{ name: "server-only.txt" }]) },
    path: { get: () => reply({ worktree: "/srv/repo", directory }) },
    vcs: { get: () => reply({ branch: "main" }), status: () => reply(status) } })
  const nested = await readChanges({ root: "/nowhere", client: client("/srv/repo/app") })
  assert.deepEqual(nested.files.map((file) => file.path), ["one.txt", "two.txt"])
  assert.equal(nested.omitted, 0, "foreign rows do not exhaust the project's display limit")
  const whole = await readChanges({ root: "/nowhere", client: client("/srv/repo") })
  assert.equal(whole.files.length, 2000)
  assert.equal(whole.omitted, 102)
  assert.equal(whole.files[0].path, "elsewhere/0.txt", "the repository root has no foreign prefix")
})

test("a runtime elsewhere: a long status is cut, a folder outside git says so, and a diff with no lines says why", async () => {
  const remote = (paths, status, diff = []) => ({ file: { list: () => reply([{ name: "elsewhere.txt" }]) }, path: { get: () => reply(paths) },
    vcs: { get: () => reply({ branch: "main" }), status: () => reply(status), diff: () => reply(diff) } })
  const many = Array.from({ length: 2005 }, (_, index) => ({ file: `loose-${String(index).padStart(4, "0")}.txt`, additions: 1, deletions: 0, status: "added" }))
  const long = await readChanges({ root: "/nowhere", client: remote({ worktree: "/srv/p", directory: "/srv/p" }, many) })
  assert.deepEqual([long.files.length, long.omitted, long.files.at(-1).path], [2000, 5, "loose-1999.txt"], "listed as far as local git lists, the rest counted")
  // 1.19.4 outside git: an empty status and a filesystem root as the worktree.
  const outside = await readChanges({ root: "/nowhere", client: remote({ worktree: "/", directory: "/srv/notes" }, []) })
  assert.deepEqual([outside.repo, outside.reason, outside.files], [false, "/srv/notes on the runtime's machine", []])
  assert.equal((await readChanges({ root: "/nowhere", client: remote({ worktree: "C:\\", directory: "C:\\notes" }, []) })).repo, false, "a drive's root too")
  assert.equal((await readChanges({ root: "/nowhere", client: remote({ worktree: "/srv/p", directory: "/srv/p" }, []) })).repo, true, "a clean repository")
  // In a project inside its repository the runtime reads a new file by its repository name from the
  // project folder, finds nothing and sends a patch without lines.
  const empty = (name, status, additions, deletions) => ({ file: name, patch: `Index: ${name}\n===================================================================\n--- ${name}\n+++ ${name}\n`, additions, deletions, status })
  const nested = remote({ worktree: "/srv/repo", directory: "/srv/repo/app" }, [], [empty("app/new.txt", "added", 0, 0), empty("app/big.txt", "modified", 900, 20), empty("app/mode.sh", "modified", 0, 0)])
  const read = (file, status) => readDiff({ root: "/nowhere", client: nested, directory: "/srv/repo/app", path: file, status })
  assert.match((await read("new.txt", "untracked")).unavailable, /no lines for this new file: it is empty, or the runtime could not read it from the project folder; o opens it/)
  assert.match((await read("big.txt", "modified")).unavailable, /none of this file's changed lines/)
  assert.deepEqual(await read("mode.sh", "modified"), { path: "mode.sh", hunks: [], binary: false, truncated: false, mixedEndings: false }, "nothing counted: only the mode changed")
})

test("a path removed from the index and still on disk is two rows, each its own key, selection and diff", async (t) => {
  // As 1.19.4 answers after `git rm --cached f.txt`: its status lists the path deleted and added, its
  // diff once, as deleted.
  const deletion = "diff --git a/f.txt b/f.txt\ndeleted file mode 100644\n--- a/f.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-kept\n"
  const client = {
    file: { list: () => reply([{ name: "elsewhere.txt" }]) }, path: { get: () => reply({ worktree: "/srv/p", directory: "/srv/p" }) },
    vcs: { get: () => reply({}), status: () => reply([{ file: "a.txt", additions: 1, deletions: 0, status: "added" }, { file: "f.txt", additions: 0, deletions: 1, status: "deleted" },
      { file: "f.txt", additions: 1, deletions: 0, status: "added" }, { file: "z.txt", additions: 1, deletions: 0, status: "added" }]),
    diff: () => reply([{ file: "f.txt", patch: deletion, additions: 0, deletions: 1, status: "deleted" }]) },
  }
  const remote = groupChanges((await readChanges({ root: "/nowhere", client })).files, false).flatMap((group) => group.files)
  const keys = remote.map(changeKey)
  assert.deepEqual(keys, ["work:f.txt", "untracked:a.txt", "untracked:f.txt", "untracked:z.txt"])
  // Down as the Changes view moves: it finds the selected row by its key and selects the next one.
  const down = (index) => Math.min(keys.length - 1, keys.indexOf(keys[index]) + 1)
  assert.deepEqual(keys.map((_, index) => down(index)), [1, 2, 3, 3], "every row is reached, the last one too")
  const diff = (file) => readDiff({ root: "/nowhere", client, path: file.path, staged: file.staged, status: file.status })
  assert.deepEqual(shown(await diff(remote[0])), ["-1:. kept"], "the deleted row shows the removal")
  assert.match((await diff(remote[2])).unavailable, /only this path's removal from the index, not the new file's lines; o opens it/)
  // Local git tells the two sides apart, and diffs each.
  const root = await repository(t, { "f.txt": "kept\n" })
  git(root, "rm", "-q", "--cached", "f.txt")
  const local = (await readChanges({ root })).files
  assert.deepEqual(local.map((file) => [changeKey(file), file.status]), [["staged:f.txt", "deleted"], ["untracked:f.txt", "untracked"]])
  assert.deepEqual(shown(await readDiff({ root, path: "f.txt", ...local[0] })), ["-1:. kept"])
  assert.deepEqual(shown(await readDiff({ root, path: "f.txt", ...local[1] })), ["+.:1 kept"])
})

test("the Files panel's marks: local git when the runtime lists this machine's folder, untracked files counted only so far", async (t) => {
  const root = await repository(t, { "kept.txt": "1\n", "gone.txt": "bye\n", "old.txt": "same\nlines\nhere\n" })
  await write(root, { "kept.txt": "2\n", ...Object.fromEntries(Array.from({ length: 205 }, (_, index) => [`new/${String(index).padStart(3, "0")}.txt`, "x\n"])) })
  await unlink(path.join(root, "gone.txt"))
  git(root, "mv", "old.txt", "moved.txt")
  const names = (await readdir(root)).map((name) => ({ name }))
  const asked = []
  const client = { file: { list: () => reply(names) }, vcs: { status: () => { asked.push("vcs.status"); return reply([]) } } }
  const changes = await readChanges({ root, client })
  assert.deepEqual(asked, [], "the runtime's status, which counts every untracked file one by one, is not asked")
  const marks = Object.fromEntries(changes.files.map((file) => [file.path, file.status]))
  assert.deepEqual([marks["kept.txt"], marks["gone.txt"], marks["moved.txt"], marks["new/000.txt"]], ["modified", "deleted", "renamed", "untracked"])
  const untracked = changes.files.filter((file) => file.status === "untracked")
  assert.deepEqual([untracked.length, untracked.filter((file) => file.added !== undefined).length], [205, 200], "lines counted for the first 200")
})

test("the committed version of a file, for reverting, only when it is whole UTF-8 text", async (t) => {
  const repo = await repository(t, { "app/notes.txt": "first\r\nsecond\r\n", "app/picture.bin": Buffer.from([0, 1, 2]), "app/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]) })
  const root = path.join(repo, "app")
  await write(repo, { "app/notes.txt": "changed\n", "app/new.txt": "new\n" })
  assert.equal(await readCommitted({ root, path: "notes.txt" }), "first\r\nsecond\r\n", "relative to the project folder, bytes as committed")
  assert.equal(await readCommitted({ root, path: "new.txt" }), undefined, "not in HEAD")
  assert.equal(await readCommitted({ root, path: "picture.bin" }), undefined, "binary")
  assert.equal(await readCommitted({ root, path: "latin1.txt" }), undefined, "not UTF-8")
  const remote = { file: { list: () => Promise.resolve({ data: [{ name: "elsewhere.txt" }] }) } }
  assert.equal(await readCommitted({ root, client: remote, path: "notes.txt" }), undefined, "a runtime elsewhere")
  const empty = await repository(t)
  await write(empty, { "a.txt": "a\n" })
  assert.equal(await readCommitted({ root: empty, path: "a.txt" }), undefined, "no commit yet")
})

test("groups follow what needs attention first", () => {
  const files = [{ path: "u", status: "untracked", staged: false }, { path: "m", status: "modified", staged: false }, { path: "s", status: "added", staged: true }, { path: "c", status: "conflicted", staged: false }]
  assert.deepEqual(groupChanges(files).map((group) => [group.label, group.files.map((file) => file.path)]), [["Conflicts", ["c"]], ["Staged", ["s"]], ["Unstaged", ["m"]], ["Untracked", ["u"]]])
  assert.deepEqual(groupChanges(files.slice(0, 2), false).map((group) => group.label), ["Changed", "Untracked"])
})
