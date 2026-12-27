import { createHash } from "node:crypto"
import path from "node:path"
import { fitImage } from "./image-fit.js"
import { addImage, imageLine } from "./image-library.js"
import { trackSizes } from "./memory-sizes.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// An image an agent reads with the runtime's read tool (a screenshot, a Blender render, any image
// file) reaches its model at review size (src/image-fit.js) instead of full size, and reading the
// same unchanged image again, while the conversation still shows the earlier read, returns a note
// pointing to it instead of another copy. Every Instance loads it: main, coders and reviewers.
// Each image read is kept in the main project's image library (src/image-library.js) as it was on
// disk, and its reference line follows the read's output: the image's id, which workflow_image_view
// reopens it by once the image is out of the live context.
export default startupTimed("image-read-plugin", imageReadPlugin)

async function imageReadPlugin(input, options = {}) {
  const workspace = options.workspace ? path.resolve(options.workspace) : undefined
  // The file as the caller named it, relative to its project or worktree when inside it.
  const named = (file) => {
    const resolved = path.resolve(input?.directory ?? workspace ?? ".", String(file ?? ""))
    const relative = path.relative(input?.directory ?? workspace ?? ".", resolved)
    return (relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : resolved).split(path.sep).join("/")
  }
  // Per session: each image's content (by hash) with the path and the calls that read it, and
  // the read calls whose images the session's latest request still showed. A summary, an undo or
  // a restart drops an earlier read from that set, so the image is read again in full.
  const reads = new Map()
  const shown = new Map()
  trackSizes("image-read", { reads, shown })
  return hooks({
    rewriteHistory: async (_input, output) => {
      const session = output.messages[0]?.info?.sessionID
      if (typeof session !== "string") return
      shown.delete(session)
      shown.set(session, new Set(output.messages.flatMap((message) => message.parts.flatMap((part) => part.type === "tool" && part.tool === "read"
        && part.state?.status === "completed" && !part.state.time?.compacted && (part.state.attachments ?? []).some(image) ? [part.callID] : []))))
      if (shown.size > 64) shown.delete(shown.keys().next().value)
    },
    // The runtime passes the read tool's own attachments in this output and sends that object
    // on, so replacing them here changes what the model receives and what the session stores.
    afterTool: async (call, output) => {
      if (call.tool !== "read" || !Array.isArray(output.attachments) || !output.attachments.some(image)) return
      // Kept at full size before anything below shrinks it; a library that cannot keep it costs only the line.
      const file = named(call.args?.filePath)
      const kept = workspace ? await Promise.all(output.attachments.filter(image).map((item) => addImage(workspace, Buffer.from(item.url.slice(item.url.indexOf(",") + 1), "base64"),
        { source: "read", path: file, subject: `file:${file}`, session: call.sessionID }).catch(() => undefined))) : []
      const lines = [...new Set(kept.filter(Boolean).map(imageLine))]
      const key = createHash("sha256").update(output.attachments.filter(image).map((item) => item.url).join("\n")).digest("hex")
      const session = reads.get(call.sessionID) ?? new Map()
      const earlier = session.get(key)
      if (earlier && [...earlier.calls].some((id) => shown.get(call.sessionID)?.has(id))) {
        output.attachments = output.attachments.filter((item) => !image(item))
        output.output = [`This image is unchanged since your earlier read of ${earlier.path} in this conversation, which still shows it: look at that one instead of reading it again.`, ...lines].join("\n")
        return
      }
      const calls = new Set([...earlier?.calls ?? [], call.callID].slice(-16))
      session.delete(key)
      session.set(key, { path: earlier?.path ?? call.args?.filePath ?? "it", calls })
      if (session.size > 256) session.delete(session.keys().next().value)
      reads.delete(call.sessionID)
      reads.set(call.sessionID, session)
      if (reads.size > 64) reads.delete(reads.keys().next().value)
      const fitted = output.attachments.map((item) => image(item) ? fitImage(Buffer.from(item.url.slice(item.url.indexOf(",") + 1), "base64")) : undefined)
      if (lines.length) output.output = [output.output, ...lines].join("\n")
      if (!fitted.some(Boolean)) return
      output.attachments = output.attachments.map((item, index) => !fitted[index] ? item
        : { ...item, mime: fitted[index].mime, url: `data:${fitted[index].mime};base64,${fitted[index].bytes.toString("base64")}` })
      output.output = [output.output, ...fitted.filter((item) => item && item.width !== item.original.width)
        .map((item) => `(Shown at review size, ${item.width}×${item.height}, scaled from ${item.original.width}×${item.original.height}.)`)].join("\n")
    },
  })
}

function image(item) {
  return item?.type === "file" && typeof item.mime === "string" && item.mime.startsWith("image/") && /^data:image\/[a-z0-9.+-]+;base64,/i.test(item.url ?? "")
}
