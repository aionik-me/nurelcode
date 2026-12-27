import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/**
 * The project a command started in `start` works on, by real path: the nearest folder from `start` up
 * that already holds NurelCode's .nurel folder, else the top of the git checkout `start` is in, else
 * `start` itself. { folder, why }: why says how it was found when it is not `start`.
 *
 * The climb ends at a checkout's top: a nested repository, and a git worktree such as a coder's task
 * worktree under PROJECT/.nurel/worktrees/, is a project of its own (the folder its agents run in), never
 * the project around it. It never reaches the home folder or / from a folder below them: a .nurel or
 * .git there (a dotfiles repository) belongs to no unrelated folder under it.
 */
export async function findProject(start, { home = homedir() } = {}) {
  const folder = await realpath(start).catch(() => path.resolve(start))
  const stops = new Set([path.parse(folder).root, await realpath(home).catch(() => path.resolve(home))])
  return climb(folder, folder, stops)
}

async function climb(start, folder, stops) {
  if (folder !== start && stops.has(folder)) return { folder: start }
  const held = await stat(path.join(folder, ".nurel")).then((info) => info.isDirectory(), () => false)
  if (held) return { folder, ...folder === start ? {} : { why: "the nearest folder above with a .nurel folder" } }
  if (await stat(path.join(folder, ".git")).then(() => true, () => false)) return { folder, ...folder === start ? {} : { why: "the top of its git checkout" } }
  const parent = path.dirname(folder)
  if (parent === folder) return { folder: start }
  return climb(start, parent, stops)
}
