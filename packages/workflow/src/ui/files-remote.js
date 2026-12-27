import { randomBytes } from "node:crypto"
import { FILE_REQUESTS, textHash } from "../files.js"

// The Files panel's file calls when this machine does not hold the runtime's project folder: the
// calls it makes on this machine (open, check, save, read, op, sizes, and the image library's
// images and tags), carried out on the server as file requests (FILE_REQUESTS in ../files.js), so
// the editor and the image viewer treat both alike. send(title, line) is
// the TUI adapter's serverRequest; read(path) resolves the owned text/binary file view.
export function remoteFiles(send, read) {
  const state = { probe: undefined }
  const request = async (fields) => {
    const id = randomBytes(8).toString("hex")
    const sent = await send(FILE_REQUESTS.session, `${FILE_REQUESTS.command} ${JSON.stringify({ id, ...fields })}`)
    // The runtime answers the message only after the plugin ran, so its result is in place by now.
    const record = await read(`${FILE_REQUESTS.results}/${id}.json`).then((content) => JSON.parse(content.text)).catch(() => undefined)
    if (record?.id === id) return record
    return { status: "undelivered", stored: sent.stored === true, message: sent.stored ? "The server's NurelCode does not take file requests"
      : sent.error ? `The server did not take the file request: ${failure(sent.error)}` : "The server took the file request but left no result" }
  }
  // A save counts once the file reads back as written: by the server's hash of it, and through the
  // runtime's own read, which trims surrounding whitespace and shows only text it recognises.
  const verify = async (relative, text, result) => {
    const served = await read(relative)
    if (result.sha256 === textHash(text) && (served.kind !== "text" || served.text === text.trim())) return
    throw new Error(`${relative} does not read back from the server as it was saved; open it again to see what it holds`)
  }
  return {
    remote: true,
    // Whether the server carries out file requests. A server that could not be reached is asked
    // again next time; one that kept the request as a message (an older NurelCode) is not.
    probe() {
      state.probe ??= request({ op: "probe" }).then((result) => {
        if (result.status !== "ok" && !result.stored) state.probe = undefined
        return result.status === "ok"
      })
      return state.probe
    },
    async open(relative) {
      const result = await request({ op: "open", path: relative })
      if (result.status !== "ok") return { reason: result.message }
      return { text: Buffer.from(result.text, "base64").toString("utf8"), harness: result.harness }
    },
    async check(relative) {
      const result = await request({ op: "check", path: relative })
      if (result.status !== "ok") throw new Error(result.message)
      return { harness: result.harness }
    },
    async save(relative, text, options = {}) {
      if (Buffer.byteLength(text) > FILE_REQUESTS.textLimit) throw new Error(`${relative} is over the ${FILE_REQUESTS.textLimit / 1024 / 1024} MB a save on the server takes; not saved`)
      const result = await request({ op: "save", path: relative, expected: textHash(options.expected), text: Buffer.from(text).toString("base64"),
        allowHarness: options.allowHarness === true, overwrite: options.overwrite === true })
      if (result.status === "conflict") throw Object.assign(new Error(result.message), { code: "ECHANGED" })
      if (result.status !== "ok") throw new Error(result.message)
      await verify(relative, text, result)
    },
    // An operation that organises files (../file-ops.js fileOp), carried out on the server alike.
    async op(fields) {
      const result = await request(fields)
      if (result.status === "exists") throw Object.assign(new Error(result.message), { code: "EEXIST", path: result.path })
      if (result.status !== "ok") throw new Error(result.message)
      return result
    },
    // The sizes of the server's files, as ../files.js localSizes measures this machine's: a Map from
    // each of the first measureLimit paths to its size, undefined for a folder or a missing file,
    // and for every path when the server measured none (an older NurelCode takes no size request).
    async sizes(paths) {
      const asked = paths.slice(0, FILE_REQUESTS.measureLimit)
      if (!asked.length) return new Map()
      const result = await request({ op: "sizes", paths: asked })
      return new Map(asked.map((relative) => [relative, result.status === "ok" && Number.isSafeInteger(result.sizes?.[relative]) ? result.sizes[relative] : undefined]))
    },
    // The server's image library records of images by their sha256, as ../image-library.js
    // keptImage finds them on this machine: a Map from each of the first imageLimit to its entry,
    // null for one the library does not keep; undefined when the server shares no library (an
    // older NurelCode takes no image request) or could not be asked.
    async images(hashes) {
      const asked = hashes.slice(0, FILE_REQUESTS.imageLimit)
      const result = await request({ op: "images", hashes: asked })
      if (result.status !== "ok") return undefined
      return new Map(asked.map((hash) => [hash, result.entries?.[hash]?.record ? result.entries[hash] : null]))
    },
    // Sets the user's tags of a server image (by its sha256), as e does on this machine: its entry
    // as the server keeps it now, undefined when the library no longer has it.
    async tags(hash, tags) {
      const result = await request({ op: "tags", hash, tags })
      if (result.status === "missing") return undefined
      if (result.status !== "ok") throw new Error(result.message)
      return result.entry
    },
    // The file's text on the server now, for Revert; undefined when it is not there.
    async read(relative) {
      const result = await request({ op: "open", path: relative })
      if (result.status === "missing") return undefined
      if (result.status !== "ok") throw new Error(result.message)
      return Buffer.from(result.text, "base64").toString("utf8")
    },
  }
}

function failure(error) {
  return String(error?.data?.message ?? error?.message ?? (typeof error === "string" ? error : JSON.stringify(error))).slice(0, 200)
}
