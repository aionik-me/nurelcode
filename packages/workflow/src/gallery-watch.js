import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

// One shallow, non-overlapping sample per active workspace, irrespective of tab count.
// Never subscribe recursively to a project or start a native watcher in the TUI.
// The runtime can write from another process, and a whole directory may be replaced.
const feeds = new Map()
const captures = ["screenshots", "continuity"]
const library = "images/index.jsonl"
const all = [...captures, library, "storyboards", "team/tasks", "team/reviews", "team/review-verdicts"]

export function subscribeGallery(workspace, invalidate, { capturesOnly = false, panel } = {}) {
  const root = path.resolve(workspace, ".nurel")
  const feed = feeds.get(root) ?? { viewers: new Set(), stamps: new Map() }
  const paths = panel === "files" ? [library] : panel === "screens" ? ["screenshots", library] : capturesOnly ? captures : all
  const viewer = { paths, invalidate }
  feed.viewers.add(viewer)
  feeds.set(root, feed)
  if (paths.some((file) => !feed.stamps.has(file))) {
    clearTimeout(feed.timer)
    if (feed.busy) feed.again = true
    else sample(root, feed)
  }
  return () => {
    if (!feed.viewers.delete(viewer) || feed.viewers.size) return
    clearTimeout(feed.timer)
    feeds.delete(root)
  }
}

function sample(root, feed) {
  const paths = new Set([...feed.viewers].flatMap((viewer) => viewer.paths))
  feed.busy = true
  feed.again = false
  void snapshot(root, paths).then((stamps) => {
    const before = feed.stamps
    feed.stamps = stamps
    for (const viewer of feed.viewers) {
      if (viewer.paths.some((name) => before.has(name) && stamps.has(name) && before.get(name) !== stamps.get(name)))
        void Promise.resolve().then(() => feed.viewers.has(viewer) && viewer.invalidate()).catch(() => {})
    }
  }).catch(() => {}).finally(() => {
    feed.busy = false
    if (!feed.viewers.size) return
    feed.timer = setTimeout(() => sample(root, feed), feed.again ? 0 : 600)
    feed.timer.unref?.()
  })
}

async function snapshot(root, paths) {
  const folders = new Map()
  // The screenshot store permits .nurel and screenshots to resolve to
  // directories inside the workspace. Only pay for realpath on those links.
  const metadata = async (file) => {
    const info = await lstat(file).catch(() => undefined)
    if (!info?.isSymbolicLink()) return info
    if (file !== root && file !== path.join(root, "screenshots")) return
    const [workspace, resolved] = await Promise.all([realpath(path.dirname(root)), realpath(file)]).catch(() => [])
    if (!resolved) return
    const relative = path.relative(workspace, resolved)
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return lstat(resolved).catch(() => undefined)
  }
  const directory = (folder) => {
    if (!folders.has(folder)) folders.set(folder, metadata(folder).then((info) => info?.isDirectory()))
    return folders.get(folder)
  }
  const stamps = new Map([...paths].map((name) => [name, null]))
  if (!await directory(root)) return stamps
  await Promise.all([...paths].map(async (name) => {
    const file = path.join(root, name)
    if (!await directory(path.dirname(file))) return
    const info = await metadata(file)
    if (info && !info.isSymbolicLink()) stamps.set(name, [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size].join(":"))
  }))
  return stamps
}
