import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

// Only PIDs printed as $! by the calling test's own literal detached shell are
// admitted. Reparenting and cd / must not erase that ownership, or a private
// process observer would hide the very sibling this test asks production to find.
// Every argv/environment read stays bounded to those PIDs and rechecks their
// kernel birth/group/UID/comm first. The real OS output is returned unchanged.
export async function ownedProcessRun(pids, group) {
  assert.equal(process.platform, "darwin")
  assert.equal(new Set(pids).size, pids.length)
  assert.ok(pids.length > 0 && pids.every((pid) => Number.isSafeInteger(pid) && pid > 1))
  assert.ok(Number.isSafeInteger(group) && group > 1)
  const execute = async (command, args) => (await promisify(execFile)(command, args,
    { encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })).stdout
  const metadata = async () => (await execute("/bin/ps", ["-p", pids.join(","), "-o", "pid=,uid=,pgid=,lstart=,comm="]))
    .trim().split("\n").map((line) => {
      const fields = line.trim().split(/\s+/)
      return { pid: Number(fields[0]), uid: Number(fields[1]), group: Number(fields[2]), start: fields.slice(3, 8).join(" "), command: fields.slice(8).join(" ") }
    }).sort((a, b) => a.pid - b.pid)
  const identities = await metadata()
  assert.deepEqual(identities.map((item) => item.pid), [...pids].sort((a, b) => a - b))
  assert.ok(identities.every((item) => item.uid === process.getuid() && item.group === group && item.start && path.basename(item.command) === "sleep"))
  const queries = []
  const run = async (command, input) => {
    assert.deepEqual(await metadata(), identities, "only the same actual fixture processes may be inspected")
    const args = [...input]
    assert.ok(command === "ps" || command === "lsof")
    if (command === "ps" && args.includes("-U")) {
      const index = args.indexOf("-U")
      assert.equal(args[index + 1], String(process.getuid()))
      args.splice(index, 2, "-p", pids.join(","))
    }
    if (command === "ps" && args[0] === "-ax") args.splice(0, 1, "-p", pids.join(","))
    if (command === "lsof" && !args.includes("-p")) args.push("-p", pids.join(","))
    assert.ok(args.includes("-p"), "a fixture inspector never reads a host argv/environment table")
    assert.ok(args[args.indexOf("-p") + 1].split(",").every((pid) => pids.includes(Number(pid))))
    queries.push({ command, args, checked: Date.now() })
    return execute(command === "ps" ? "/bin/ps" : "/usr/sbin/lsof", args)
  }
  return { run, identities, queries }
}
