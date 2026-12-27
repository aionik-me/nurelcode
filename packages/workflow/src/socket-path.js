import { lstat, mkdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// ssh binds a control socket first under its ControlPath plus "." and 16 random characters, then
// renames it; a path over the limit makes it go on without sharing the connection (every stream then
// signs in again), or end at once. %C stands for 40 hexadecimal digits.
const SSH_TEMPORARY = 17

/**
 * A ControlPath for ssh's shared connection, named `name` (ssh's %C allowed), that fits a Unix socket
 * path (103 bytes before its NUL on macOS, 107 on Linux) with room for ssh's temporary name: in
 * `folder` (~/.ssh) when it is a folder and the path fits, else in a short folder of this user's own,
 * /tmp/nurel-<uid>, made 0700 and used only while it is a real folder this user owns that nobody
 * else can open. A HOME over about 30 bytes is already too long for ~/.ssh/nurel-ssh-%C on macOS.
 */
export async function controlSocketPath(name, { folder = path.join(homedir(), ".ssh"), platform = process.platform, uid = process.getuid(), base = "/tmp" } = {}) {
  const limit = platform === "darwin" ? 103 : 107
  const fits = (file) => Buffer.byteLength(file.replaceAll("%C", "0".repeat(40))) + SSH_TEMPORARY <= limit
  const preferred = path.join(folder, name)
  if (fits(preferred) && (await stat(folder).catch(() => undefined))?.isDirectory()) return preferred
  const own = path.join(base, `nurel-${uid}`)
  const fallback = path.join(own, name)
  if (!fits(fallback)) throw new Error(`No socket path for ssh's shared connection fits ${limit} bytes: ${preferred} and ${fallback} are too long`)
  await mkdir(own, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  const info = await lstat(own)
  if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077)
    throw new Error(`${own} is not a folder of this user's own that only they can open (0700); NurelCode keeps ssh's connection sockets there because ${preferred} is too long a path for a socket. Remove it and try again.`)
  return fallback
}
