import { realpath } from "node:fs/promises"
import path from "node:path"

export const SHELL_FOLDERS = "Set workdir for each folder. To visit sibling folders in one command, use separate (cd folder && command) groups. Avoid chaining cd .. because permissions resolve it from the starting folder."

// Python's shorthand serves the entire working directory on every interface.
// Ask for an explicit address before the tool starts, without altering shell
// arguments or the user's configured serve commands.
export async function checkShellLaunch(workspace, args) {
  if (typeof args?.command !== "string") return
  if (args.command.includes("http.server")) {
    const { inlineShellCommands } = await import("./production-risk.js")
    for (const { words } of inlineShellCommands(args.command, workspace)) {
      // The shell parser unwraps python -m along with env, nohup and timeout.
      const module = /^python[\d.]*$/.test(path.basename(words[0] ?? "")) ? words.indexOf("-m") + 1 : 0
      if (words[module] !== "http.server") continue
      const options = words.slice(module + 1)
      if (options.some((word) => ["-h", "--help"].includes(word))) continue
      const bind = options.findLastIndex((word) => /^--bind(?:=|$)|^-b/.test(word))
      const address = bind < 0 ? undefined : ["--bind", "-b"].includes(options[bind]) ? options[bind + 1] : options[bind].replace(/^(?:--bind=|-b)/, "")
      if (!address || ["0.0.0.0", "::", "*"].includes(address))
        throw new Error("Nothing ran. Python's preview would expose the directory on all network interfaces. Add --bind 127.0.0.1 and use /services to open it remotely. Prefer the built-in preview for a task or nurelcode testing play for a journey.")
    }
  }
  return checkShellFolders(workspace, args)
}

// The runtime checks each cd against the initial workdir. Catch a literal return from
// a subfolder before the shell starts. Never rewrite a script or grant a permission.
// Leave actual exits, links and uncertain shell control flow to the normal checks.
async function checkShellFolders(workspace, args) {
  if (!/\bcd\s+(?:--\s+)?['"]?\.\.(?:\/|['"\s;&]|$)/.test(args.command)) return
  const { commandSegments, plainCommand } = await import("./machine-pool.js")
  // A simple file loop and a final output filter do not change directory.
  // Ignore them only for detection, never for execution or authorization.
  const command = plainCommand(args.command)
    .replace(/(^|&&|;|\n)\s*for\s+([a-zA-Z_]\w*)\s+in\s+[\w.*? /-]+;\s*do\s+(?:rm|echo|ls|file)(?:\s+-[a-zA-Z]+)*\s+"\$\2";\s*done(?=\s*(?:;|&&|\n|$))/g, "$1 :")
    .replace(/\|\s*(?:head|tail)(?:\s+-(?:n\s*)?\d+)?\s*$/, "")
  if (/[()|#`]|<<|\\\n|(?<!&)&(?!&)/.test(command)) return
  if (path.resolve(workspace, args.workdir ?? ".") !== workspace) return
  let folder = workspace
  const visits = []
  for (const segment of commandSegments(command)) {
    const text = segment.trim()
    if (/^(?:if|then|for|while|until|case|pushd|popd|eval|source|\.|exit|return|exec|\{|\})(?:\s|$)/.test(text)) return
    if (!/^cd(?:\s|$)/.test(text)) continue
    const literal = /^cd\s+(?:--\s+)?(?:'([^']+)'|"([^"$\\]+)"|([^\s'"$~\\*?{}[\]]+))$/.exec(text)
    if (!literal || visits.length >= 16) return
    const target = literal[1] ?? literal[2] ?? literal[3]
    // Only resolve leading parent steps. A link before ".." can change its meaning.
    if (!target || target.startsWith("-") || target.replace(/^(?:\.\.\/)+/, "").split("/").slice(1).includes("..")) return
    folder = path.resolve(folder, target)
    if (folder !== workspace && !folder.startsWith(workspace + path.sep)) return
    if (await realpath(folder).catch(() => undefined) !== folder) return
    visits.push({ folder, parent: target === ".." || target.startsWith("../") })
  }
  if (!visits.some((visit) => visit.parent)) return
  const folders = [...new Set(visits.map((visit) => visit.folder))]
  throw new Error(`Nothing ran. The runtime checks cd .. from the starting folder and would ask for access above the project. Retry with explicit workdir values ${JSON.stringify(folders)}. ${SHELL_FOLDERS}`)
}
