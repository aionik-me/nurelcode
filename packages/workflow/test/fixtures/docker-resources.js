import { execFile } from "node:child_process"
import { rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

// A missing resource is conclusive only when Docker says that this exact reference is absent.
// Connection, permission and malformed-output errors leave ownership/removal unknown.
export async function cleanupDocker(resources, evidence) {
  const rows = []
  for (const target of [
    { kind: "container", reference: resources.container, expected: resources.containerID },
    ...(resources.probe ? [{ kind: "container", reference: resources.probe, expected: resources.probeID }] : []),
    { kind: "image", reference: resources.image, expected: resources.imageID },
  ]) {
    const lookup = target.kind === "container" && target.expected ? target.expected : target.reference
    const before = await inspect(target.kind, lookup, resources.ownerLabel)
    const row = { kind: target.kind, reference: target.reference, lookup, id: before.id ?? target.expected, owner: before.owner, created: before.created, absent: false }
    rows.push(row)
    if (before.absent) {
      row.absent = true
      row.alreadyAbsent = true
      continue
    }
    if (before.error) {
      row.error = before.error
      continue
    }
    if (before.owner !== resources.id || target.expected && before.id !== target.expected) {
      row.error = `Docker ${target.kind} ${target.reference} has different ownership or identity; retained`
      continue
    }
    // Remove a container by its observed ID. An image belongs to this run by its unique labelled
    // tag; deleting another reference to the same immutable image would exceed this fixture.
    const reference = target.kind === "container" ? before.id : target.reference
    const removed = await execute("docker", [target.kind === "container" ? "rm" : "rmi", "--force", reference], { timeout: 10000, maxBuffer: 1024 * 1024 })
      .then(() => undefined, (error) => error.message)
    const after = await inspect(target.kind, reference, resources.ownerLabel)
    row.absent = after.absent === true
    if (removed) row.error = removed
    if (!row.absent) row.error = [row.error, after.error ?? `Docker ${target.kind} ${reference} still exists after removal`].filter(Boolean).join("; ")
  }
  const receipt = { finishedAt: Date.now(), ok: rows.every((row) => row.absent && !row.error), resources: rows }
  await writeFile(path.join(evidence, "cleanup.next.json"), JSON.stringify(receipt, null, 2) + "\n")
  await rename(path.join(evidence, "cleanup.next.json"), path.join(evidence, "cleanup.json"))
  return receipt
}

function inspect(kind, reference, label) {
  return execute("docker", [kind, "inspect", reference, "--format", "{{json .}}"], { timeout: 10000, maxBuffer: 1024 * 1024 }).then((result) => {
    const info = JSON.parse(result.stdout)
    if (!(kind === "image" ? /^sha256:[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/).test(info.Id)) throw new Error(`Docker ${kind} ${reference} returned an invalid identity`)
    return { id: info.Id, owner: info.Config?.Labels?.[label], created: info.Created, absent: false }
  }).catch((error) => {
    if (error.code === 1 && new RegExp(`No such (?:${kind}|object):`, "i").test(error.stderr ?? "") && error.stderr.includes(reference)) return { absent: true }
    return { absent: false, error: `Docker ${kind} ${reference}: ${error.message}` }
  })
}
