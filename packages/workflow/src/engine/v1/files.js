import { EngineError } from "../errors.js"
import { runtimeOwned } from "./server.js"

// Owned file views for the UI. Text is the server's display projection, not proof of editable
// bytes: local files and NurelCode's remote edit protocol retain that responsibility. Listings and
// search leave out the runtime's own project folder (runtimeOwned); a path named outright still reads.
export function uiFiles(api) {
  const read = (relative, options) => request(api, "read", { path: relative }, options, contentOf)
  return {
    list: (relative = ".", options) => request(api, "list", { path: relative === "" ? "." : relative }, options, nodesOf),
    read,
    async readText(relative, options) {
      const content = await read(relative, options)
      if (content.kind !== "text") throw failed("readText", "not_text")
      return content.text
    },
    search: (query, options) => request(api, "search", { query, directories: options?.directories ?? true, limit: options?.limit ?? 200 }, options, pathsOf),
  }
}

async function request(api, operation, fields, options, decode) {
  const directory = options?.directory
  const signal = options?.signal
  if (directory !== undefined && typeof directory !== "string"
    || (operation === "search" ? typeof fields.query !== "string" || typeof fields.directories !== "boolean" || !Number.isSafeInteger(fields.limit) || fields.limit < 1
      : typeof fields.path !== "string" || !fields.path))
    throw failed(operation, "invalid_input")
  if (signal?.aborted) throw failed(operation, "aborted", signal.reason)
  const client = operation === "search" ? api.client?.find : api.client?.file
  const method = operation === "search" ? "files" : operation
  if (typeof client?.[method] !== "function") throw failed(operation, "unsupported_operation")
  try {
    const reply = await client[method]({ ...operation === "search" ? { query: fields.query, dirs: String(fields.directories), limit: fields.limit } : fields,
      ...directory !== undefined ? { directory } : {},
    }, signal ? { signal } : undefined)
    if (signal?.aborted) throw failed(operation, "aborted", signal.reason)
    const status = reply?.response?.status
    if (reply?.error || status >= 400) throw failed(operation, status === 404 ? "not_found" : "request_failed", reply?.error, status)
    return decode(reply?.data, operation)
  } catch (error) {
    if (error instanceof EngineError) throw error
    const status = error?.status ?? error?.response?.status ?? error?.cause?.status
    throw failed(operation, signal?.aborted || error?.name === "AbortError" ? "aborted"
      : status === 404 ? "not_found" : "request_failed", error, status)
  }
}

function nodesOf(nodes, operation) {
  if (!Array.isArray(nodes) || nodes.some((node) => !node || typeof node !== "object" || Array.isArray(node)
    || typeof node.name !== "string" || typeof node.path !== "string" || !node.path || !["file", "directory"].includes(node.type)
    || node.ignored !== undefined && typeof node.ignored !== "boolean")) throw failed(operation, "invalid_response")
  // The runtime spells a folder's path with a trailing slash; its type says it is one, and a path
  // here is the same for a folder however it was found.
  return Object.freeze(nodes.filter((node) => !runtimeOwned(node.path)).map((node) => Object.freeze({ name: node.name, path: node.path.replace(/\/+$/, ""), type: node.type, ignored: node.ignored ?? false })))
}

function contentOf(content, operation) {
  if (!content || typeof content !== "object" || Array.isArray(content) || !["text", "binary"].includes(content.type)
    || typeof content.content !== "string" || content.encoding !== undefined && content.encoding !== "base64"
    || content.mimeType !== undefined && typeof content.mimeType !== "string") throw failed(operation, "invalid_response")
  if (content.encoding !== "base64" && content.type === "text" && !content.content.includes("\0"))
    return Object.freeze({ kind: "text", text: content.content })
  const encoded = content.encoding === "base64" ? content.content : undefined
  if (encoded !== undefined && (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1 || encoded.includes("=") && encoded.length % 4 !== 0))
    throw failed(operation, "invalid_response")
  const decoded = { bytes: undefined }
  // A binary preview needs only its size. Decode once, only when an image viewer asks for bytes.
  return Object.freeze({ kind: "binary", mediaType: content.mimeType,
    byteLength: encoded === undefined ? undefined : Math.floor(encoded.replace(/=+$/, "").length * 3 / 4),
    get bytes() { return encoded === undefined ? undefined : decoded.bytes ??= Buffer.from(encoded, "base64") },
  })
}

function pathsOf(paths, operation) {
  if (!Array.isArray(paths) || paths.some((relative) => typeof relative !== "string" || !relative)) throw failed(operation, "invalid_response")
  return Object.freeze(paths.filter((relative) => !runtimeOwned(relative)))
}

function failed(operation, code, cause, status) {
  return new EngineError({ invalid_input: "Invalid file request", invalid_response: "The runtime returned invalid file data",
    aborted: "The file request was cancelled", not_found: "The file or folder was not found", request_failed: "The runtime could not read the requested files",
    unsupported_operation: "This runtime does not support the requested file operation", not_text: "The file is binary; text was requested" }[code],
  { code, operation: `file.${operation}`, cause, status })
}
