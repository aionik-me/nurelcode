import path from "node:path"
import { EngineError } from "../errors.js"

// Owned project views for local-folder admission and remote Changes. SDK envelopes, repository
// paths, untracked-as-added status and the git-mode diff request belong to this generation.
export function projectGit(client) {
  return {
    async entries(options) {
      const data = await request(client, "file", "list", { path: "." }, scope(options, "entries"), "entries")
      if (!Array.isArray(data) || data.some((node) => !node || typeof node !== "object" || Array.isArray(node) || typeof node.name !== "string" || !node.name || node.name.includes("\0") || node.name.includes("/")))
        throw failed("entries", "invalid_response")
      const names = data.map((node) => node.name)
      if (new Set(names).size !== names.length) throw failed("entries", "invalid_response")
      return Object.freeze(names)
    },
    async changes(options) {
      const context = scope(options, "changes")
      const [branch, paths, rows] = await Promise.all([
        request(client, "vcs", "get", {}, context, "changes").then((data) => {
          if (!data || typeof data !== "object" || Array.isArray(data) || data.branch !== undefined && typeof data.branch !== "string") throw failed("changes", "invalid_response")
          return data.branch
        }).catch(() => undefined),
        request(client, "path", "get", {}, context, "changes"),
        request(client, "vcs", "status", {}, context, "changes"),
      ])
      if (context.signal?.aborted) throw failed("changes", "aborted", context.signal.reason)
      const project = projectOf(paths, "changes")
      if (!Array.isArray(rows)) throw failed("changes", "invalid_response")
      return Object.freeze({ repo: project.repo, directory: project.directory, branch, upstream: undefined, ahead: undefined, behind: undefined,
        files: Object.freeze(rows.flatMap((row) => {
          const relative = project.named(row?.file)
          return relative === undefined ? [] : [changeOf(row, relative, "changes")]
        })),
      })
    },
    async diff(file, options) {
      const context = scope(options, "diff")
      if (!relativeFile(file)) throw failed("diff", "invalid_input")
      if (typeof client?.vcs?.diff !== "function") throw failed("diff", "unsupported_operation")
      const [paths, rows] = await Promise.all([
        request(client, "path", "get", {}, context, "diff"),
        request(client, "vcs", "diff", { mode: "git" }, context, "diff"),
      ])
      if (context.signal?.aborted) throw failed("diff", "aborted", context.signal.reason)
      const project = projectOf(paths, "diff")
      if (!Array.isArray(rows)) throw failed("diff", "invalid_response")
      const row = rows.find((row) => project.named(row?.file) === file)
      if (!row) return undefined
      if (row.patch !== undefined && typeof row.patch !== "string") throw failed("diff", "invalid_response")
      return Object.freeze({ ...changeOf(row, file, "diff"), patch: row.patch ?? "" })
    },
  }
}

function scope(options, operation) {
  const directory = options?.directory
  const signal = options?.signal
  if (directory !== undefined && (typeof directory !== "string" || directory.includes("\0"))) throw failed(operation, "invalid_input")
  if (signal?.aborted) throw failed(operation, "aborted", signal.reason)
  return { directory, signal }
}

async function request(client, service, method, fields, context, operation) {
  if (typeof client?.[service]?.[method] !== "function") throw failed(operation, "unsupported_operation")
  try {
    const reply = await client[service][method]({ ...fields, directory: context.directory }, context.signal ? { signal: context.signal } : undefined)
    if (context.signal?.aborted) throw failed(operation, "aborted", context.signal.reason)
    const status = reply?.response?.status
    if (reply?.error || status >= 400) throw failed(operation, status === 404 ? "not_found" : "request_failed", reply?.error, status)
    return reply?.data
  } catch (error) {
    if (error instanceof EngineError) throw error
    const status = error?.status ?? error?.response?.status ?? error?.cause?.status
    throw failed(operation, context.signal?.aborted || error?.name === "AbortError" ? "aborted" : status === 404 ? "not_found" : "request_failed", error, status)
  }
}

function projectOf(paths, operation) {
  if (!paths || typeof paths.worktree !== "string" || !paths.worktree || paths.worktree.includes("\0")
    || typeof paths.directory !== "string" || !paths.directory || paths.directory.includes("\0")) throw failed(operation, "invalid_response")
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(paths.worktree)
  const normalize = (value) => windows ? value.replaceAll("\\", "/") : value
  const root = normalize(paths.worktree)
  const directory = normalize(paths.directory)
  if (!path.posix.isAbsolute(root) && !/^[A-Za-z]:\//.test(root) || !path.posix.isAbsolute(directory) && !/^[A-Za-z]:\//.test(directory)) throw failed(operation, "invalid_response")
  const prefix = path.posix.relative(root, directory)
  if (prefix === ".." || prefix.startsWith("../") || path.posix.isAbsolute(prefix)) throw failed(operation, "invalid_response")
  return { repo: !/^(?:[A-Za-z]:)?\/*$/.test(root), directory: paths.directory,
    named(file) {
      if (typeof file !== "string" || !file || file.includes("\0")) throw failed(operation, "invalid_response")
      const named = normalize(file)
      if (!relativeFile(named)) throw failed(operation, "invalid_response")
      return !prefix ? named : named.startsWith(`${prefix}/`) ? named.slice(prefix.length + 1) : undefined
    },
  }
}

function relativeFile(file) {
  return typeof file === "string" && file.length > 0 && !file.includes("\0") && !path.posix.isAbsolute(file) && !/^[A-Za-z]:[\\/]/.test(file)
    && file.split("/").every((part) => part && part !== "." && part !== "..")
}

function changeOf(row, file, operation) {
  if (!row || typeof row !== "object" || Array.isArray(row) || !["added", "deleted", "modified"].includes(row.status) && !(operation === "diff" && row.status === undefined)
    || !Number.isSafeInteger(row.additions) || row.additions < 0 || !Number.isSafeInteger(row.deletions) || row.deletions < 0) throw failed(operation, "invalid_response")
  return Object.freeze({ path: file, status: row.status === "added" ? "untracked" : row.status ?? "unknown", staged: false, added: row.additions, removed: row.deletions })
}

function failed(operation, code, cause, status) {
  return new EngineError({ invalid_input: "Invalid project Git request", invalid_response: "The runtime returned invalid project Git data", aborted: "The project Git request was cancelled",
    not_found: "The project was not found", request_failed: "The runtime could not read the project's Git data", unsupported_operation: "This runtime does not support the requested project Git operation" }[code],
  { code, operation: `project.${operation}`, cause, status })
}
