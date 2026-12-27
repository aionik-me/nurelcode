import { opinionsForReview } from "./review-opinion.js"
import { answeringModel } from "./nurel-leases.js"
import { isUtf8 } from "node:buffer"
import { spawn } from "node:child_process"
import { readReview, reviewBaseReceipt } from "./team-review-record.js"
import { effectiveTaskBase } from "./team-base.js"
import { reviewToolEvidence } from "./team-review-input.js"
import { runGit, verifyPinnedCandidate } from "./team-worktree.js"
import { gitBinary } from "./git-binary.js"

// Check the immutable Git objects, never an on-disk checkout. Do this
// outside the store lock. Verdict publication rechecks the bound actor.
export async function checkReviewLocations(workspace, review, issues) {
  if (!issues.length) return
  const errors = []
  const deadline = Date.now() + 5000
  const git = args => runGit(workspace, args, { timeoutMs: Math.max(1, deadline - Date.now()) })
  let remaining = 8 * 1024 * 1024
  for (const [side, group] of Map.groupBy(issues, issue => issue.side ?? "candidate")) {
    const files = Map.groupBy(group, issue => issue.file)
    for (const file of files.keys()) {
      if (file.includes("\0") || file.split("/").some(part => !part || part === "." || part === ".."))
        throw new Error("Use literal repository-relative paths from workflow_review_diff.")
    }
    const tree = await git(["--literal-pathspecs", "ls-tree", "-lz", review[side].tree, "--", ...files.keys()])
    const entries = new Map(tree.toString("utf8").split("\0").filter(Boolean).map(row => {
      const tab = row.indexOf("\t")
      const [mode, type, oid, size] = row.slice(0, tab).split(/ +/)
      return [row.slice(tab + 1), { mode, type, oid, size: Number(size) }]
    }))
    for (const [file, citations] of files) {
      const entry = entries.get(file)
      if (!entry || entry.type === "tree") {
        errors.push(`${file} is not a file in ${side}`)
        continue
      }
      const last = Math.max(...citations.map(issue => issue.line ?? 0))
      if (!last) continue
      if (!entry.mode.startsWith("100") || entry.size > remaining || Date.now() > deadline) {
        errors.push(`cite ${file} at file level (line check unavailable)`)
        continue
      }
      remaining -= entry.size
      const blob = await git(["cat-file", "blob", entry.oid])
      let count = blob.length && blob.at(-1) !== 10 ? 1 : 0
      for (let i = blob.indexOf(10); i >= 0; i = blob.indexOf(10, i + 1)) count++
      if (blob.includes(0)) errors.push(`cite binary ${file} at file level`)
      else if (last > count) errors.push(`${file}:${last} is beyond the end of ${side} (line count ${count})`)
    }
  }
  if (errors.length) throw new Error(`Correct the citations before resubmitting this verdict: ${errors.join("; ").slice(0, 1200)}. Use side base for deletions. For a missing file, cite the caller or explain the gap in findings.`)
}

// A reviewer cannot run Git or read the base from its candidate-only checkout.
// This narrow broker API exposes only immutable base->candidate comparisons.
export function createReviewDiff({ store, reviewRunner, client }) {
  const consult = opinionsForReview()
  return async (identity, input, call) => {
    const file = input.path ?? null
    if (input.question !== undefined && (!file || typeof input.question !== "string" || !input.question.trim() || input.question.length > 800))
      throw new Error("Give a patch path and a concrete disputed behavior to consult about")
    const offset = input.offset ?? 0
    const limit = input.limit ?? 8192
    if (file !== null && (typeof file !== "string" || !file || file.length > 4096 || file.includes("\0") || file.startsWith("/")
      || file.split("/").some((part) => !part || [".", ".."].includes(part)))
      || !Number.isSafeInteger(offset) || offset < 0 || offset > 64 * 1024 * 1024
      || !Number.isSafeInteger(limit) || limit < 256 || limit > 32768)
      throw new Error("Invalid review diff path or bounded byte page")
    if (call.tool !== "workflow_review_diff") throw new Error("Review diff requires its own pending native tool")
    const actor = await store.actor(identity)
    const evidence = await reviewToolEvidence({ reviewRunner, client }, actor, call)
    const { review, task } = await store.withStoreLock(() => readReview(store, actor.reviewID, { states: ["reviewing"] }))
    const bound = await reviewRunner.current(actor, evidence.userID)
    await effectiveTaskBase(store.workspace, task, { receiptID: reviewBaseReceipt(review) })
    await verifyPinnedCandidate(store.workspace, task, review.candidate)
    const page = await diffPage(store.workspace, review, { file, offset, limit, deadline: Math.min(bound.due, Date.now() + 10000) })
    const secondOpinion = async () => {
      if (!page.text.trim() || page.warning || page.textTruncated) return { unavailable: "Choose a nonempty UTF-8 patch page." }
      const selected = review.reviewer.snapshot.model
      const provider = selected.provider
      const coder = task.snapshot.model
      const model = coder.provider.models[coder.alias]
      const authorEngine = answeringModel(task.sessionID, coder.provider)
      const author = authorEngine?.alias ?? model.gateway?.serves ?? model.id
      const primary = answeringModel(identity.sessionID, provider)
      const remaining = bound.due - Date.now()
      if (remaining < 5000) return { unavailable: "Too little review time left. Escalate to Main." }
      const signal = AbortSignal.timeout(Math.min(60000, remaining - 1000))
      return consult({ provider, primary, author, authorEngine, reviewID: review.id, commit: review.candidate.commit,
        page: { ...page, offset }, file, question: input.question.trim(), cancel: call.signal, signal: call.signal ? AbortSignal.any([signal, call.signal]) : signal })
    }
    const opinion = input.question ? await secondOpinion() : undefined
    await verifyPinnedCandidate(store.workspace, task, review.candidate)
    await reviewRunner.current(actor, evidence.userID)
    await store.withStoreLock(() => readReview(store, review.id, { states: ["reviewing"] }))
    return { ...(opinion ? { opinion } : {}), reviewID: review.id, base: review.base, candidate: review.candidate, kind: file === null ? "changed-files" : "patch", path: file,
      format: file === null ? "jsonl" : "unified-diff", offset, nextOffset: page.more ? offset + page.bytes : null, text: page.text,
      encoding: page.encoding, ...(page.warning ? { warning: page.warning, bytesBase64: page.bytesBase64 } : {}),
      ...(page.textTruncated ? { textTruncated: true } : {}) }
  }
}

export function reviewDiffTool({ tool, directory, ...options }) {
  const read = createReviewDiff(options)
  return tool({ description: "Compare exact base and candidate commits. Omit path for JSON-lines status/path records (join pages before parsing). Give a literal path for its patch. Follow nextOffset in original bytes until null. Pages favor whole hunks and lines. For non-UTF8 use lossless bytesBase64 as evidence. textTruncated marks a shortened preview. No project diff commands run.",
    args: { question: tool.schema.string().max(800).describe("Only for a specific disputed bug. Ask another available Connect reviewer about this patch page. Advisory only.").optional(), path: tool.schema.string().optional(), offset: tool.schema.number().int().min(0).optional(), limit: tool.schema.number().int().min(256).max(32768).optional() },
    async execute(args, context) {
      const page = await read({ sessionID: context.sessionID, directory }, args, { tool: "workflow_review_diff", callID: context.callID, signal: context.abort })
      // The changed-files listing already supplies the paths. Keep the pinned identity on every page.
      return JSON.stringify({ ...page, candidate: { commit: page.candidate.commit, tree: page.candidate.tree } })
    } })
}

async function diffPage(workspace, review, { file, offset, limit, deadline }) {
  if (Date.now() >= deadline) throw new Error("Review diff deadline exceeded before dispatch")
  const child = spawn(gitBinary(), ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=true",
    "diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", ...(file === null ? ["--name-status", "-z"] : ["--patch", "--unified=3"]),
    review.base.commit, review.candidate.commit, "--", ...(file === null ? [] : [file])], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })
  const state = { skipped: 0, received: 0, ended: false, expired: false, chunks: [], stderr: "" }
  child.stderr.on("data", (chunk) => { state.stderr = (state.stderr + chunk.toString("utf8")).slice(-8192) })
  const done = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }))
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const timer = setTimeout(() => { state.expired = true; child.kill("SIGKILL") }, Math.max(1, Math.min(2147483647, deadline - Date.now())))
  try {
    for await (const chunk of file === null ? changedFiles(child.stdout) : child.stdout) {
      const skip = Math.min(offset - state.skipped, chunk.length)
      state.skipped += skip
      const selected = chunk.subarray(skip, skip + limit + 4 - state.received)
      if (selected.length) { state.chunks.push(selected); state.received += selected.length }
      if (state.received >= limit + 4) break
    }
    state.ended = state.received < limit + 4
  } finally {
    if (!state.ended && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    const result = await done
    clearTimeout(timer)
    if (state.expired) throw new Error("Review diff deadline exceeded")
    if (result.error) throw result.error
    if (state.ended && result.code !== 0) throw new Error(`Review diff failed (${result.signal ?? result.code}): ${state.stderr}`)
  }
  const bytes = Buffer.concat(state.chunks)
  // Inspect only the trailing sequence, independently of earlier invalid bytes.
  // Lookahead proves a valid sequence crosses the boundary; malformed or truly
  // incomplete source bytes remain in the lossless page rather than being lost.
  let end = Math.min(limit, bytes.length)
  let start = end - 1
  while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--
  const lead = bytes[start]
  const width = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1
  if (width > end - start && start + width <= bytes.length) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, start + width))
      end = start
    } catch {}
  }
  // Prefer a whole hunk, otherwise a whole line. Avoid tiny pages for
  // oversized hunks or lines. The original byte cursor stays lossless.
  if (bytes.length > end && !bytes.includes(0) && isUtf8(bytes.subarray(0, end))) {
    const hunk = file ? bytes.lastIndexOf("\n@@ ", end - 1) : -1
    const boundary = hunk >= end / 2 ? hunk : bytes.lastIndexOf(10, end - 1)
    if (boundary >= end / 2) end = boundary + 1
  }
  const selected = bytes.subarray(0, end)
  const more = !state.ended || selected.length < bytes.length
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(selected)
    return { text, encoding: "utf-8", bytes: selected.length, more }
  } catch {}
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(selected)
  const preview = []
  let serialized = 2
  for (const character of decoded) {
    const size = Buffer.byteLength(JSON.stringify(character)) - 2
    if (serialized + size > 8192) break
    serialized += size
    preview.push(character)
  }
  const text = preview.join("")
  const textTruncated = text.length < decoded.length
  return { text, textTruncated, encoding: "utf-8-lossy", bytes: selected.length, bytesBase64: selected.toString("base64"),
    warning: `This page contains non-UTF8 bytes or its offset splits a UTF-8 sequence. Replacement text is an approximate${textTruncated ? ", shortened" : ""} preview; bytesBase64 preserves the complete original page. Prefer the returned nextOffset for continuation.`, more }
}

// Git's NUL records avoid C-quoted filenames. Convert incrementally to JSON
// lines so literal Unicode, tabs, newlines and quotes round-trip through tools. A name that is not
// UTF-8 is listed too, as replacement text with its exact bytes in pathBase64: one such file once
// hid the whole change list from the reviewer.
export async function* changedFiles(output) {
  let pending = Buffer.alloc(0)
  let status = null
  for await (const chunk of output) {
    pending = Buffer.concat([pending, chunk])
    let end
    while ((end = pending.indexOf(0)) !== -1) {
      if (end > 16384) throw new Error("Review diff filename record exceeds its bound")
      const field = pending.subarray(0, end)
      pending = pending.subarray(end + 1)
      if (status === null) {
        status = field.toString("ascii")
        if (!/^[A-Z]$/.test(status)) throw new Error("Invalid review diff status record")
        continue
      }
      const filename = new TextDecoder("utf-8", { ignoreBOM: true }).decode(field)
      yield Buffer.from(`${JSON.stringify(Buffer.from(filename).equals(field) ? { status, path: filename }
        : { status, path: filename, pathBase64: field.toString("base64"), warning: "This filename is not UTF-8: path shows it with replacement characters, pathBase64 holds its exact bytes, and the path argument cannot address its patch" })}\n`)
      status = null
    }
    if (pending.length > 16384) throw new Error("Review diff filename record exceeds its bound")
  }
  if (pending.length || status !== null) throw new Error("Incomplete review diff filename record")
}
