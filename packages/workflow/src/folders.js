import { homedir } from "node:os"
import path from "node:path"

// The one place NurelCode decides where folders are: every module asks here, and the shell scripts
// it runs on another machine embed STATE_HOME_SH, so both ends of a rendezvous (a host's record, the
// companion's socket folder) find the same folder.

/**
 * The XDG base folders for a process started with `env`: { state, config, data, cache }. Each is its
 * variable when that names an absolute folder, else its default under the home (env.HOME, else this
 * user's): the XDG base directory spec says to ignore an empty or relative value, which would name
 * another folder from each working directory.
 */
export function xdgFolders(env = process.env) {
  const home = env.HOME || homedir()
  const base = (name, ...under) => path.isAbsolute(env[name] ?? "") ? env[name] : path.join(home, ...under)
  return { state: base("XDG_STATE_HOME", ".local", "state"), config: base("XDG_CONFIG_HOME", ".config"),
    data: base("XDG_DATA_HOME", ".local", "share"), cache: base("XDG_CACHE_HOME", ".cache") }
}

/** NurelCode's own folders in xdgFolders(env): { state, config, data, cache }, each BASE/nurelcode. */
export function nurelFolders(env = process.env) {
  const bases = xdgFolders(env)
  return { state: path.join(bases.state, "nurelcode"), config: path.join(bases.config, "nurelcode"),
    data: path.join(bases.data, "nurelcode"), cache: path.join(bases.cache, "nurelcode") }
}

/**
 * Where NurelCode's processes meet whatever environment each was started with: a host's record (a
 * host start in a tmux kept from long ago, an attach over ssh), the companion's sockets (NurelCode in
 * that tmux, the Mac's forward). The home's state folder, never XDG_STATE_HOME, which two ends of a
 * rendezvous may see differently.
 */
export function rendezvousFolder(env = process.env) {
  return path.join(env.HOME || homedir(), ".local", "state", "nurelcode")
}

/** rendezvousFolder as a POSIX shell names it, for the scripts NurelCode runs on another machine. */
export const RENDEZVOUS_SH = "$HOME/.local/state/nurelcode"
