import { release } from "node:os"

// The host needs Unix sockets, process groups, a POSIX shell and /proc or ps.
export function platformRefusal(platform = process.platform) {
  if (platform === "win32") return "Windows detected. Run .\\install.ps1 -Check in PowerShell and install NurelCode inside WSL 2. See docs/guide/windows.md."
  if (!["darwin", "linux"].includes(platform)) return `NurelCode runs on macOS and Linux only, not on ${platform}.`
}

// Some WSL distributions use a custom kernel. Never promise a particular
// version on the strength of an inherited environment variable alone.
export function wslHost(platform = process.platform, env = process.env, kernel = release()) {
  if (platform !== "linux") return
  const version = /\bWSL2\b|microsoft-standard/i.test(kernel) ? 2 : /\b4\.4\.0-\d+-microsoft\b/i.test(kernel) ? 1 : undefined
  if (!version && !env.WSL_DISTRO_NAME && !env.WSL_INTEROP && !/microsoft/i.test(kernel)) return
  const distro = env.WSL_DISTRO_NAME?.replace(/[^a-zA-Z0-9._ -]/g, "").trim().slice(0, 80)
  return { version, distro }
}

export function wslNotice(folder, host = wslHost()) {
  if (!host) return ""
  const title = [host.version ? "WSL " + host.version : "WSL", host.distro].filter(Boolean).join(" · ")
  return [
    `Windows host · ${title} · Linux tools and runtime`,
    host.version !== 2 && "Check the distribution with wsl.exe --list --verbose in PowerShell. Use WSL 2 for NurelCode.",
    /^\/mnt\/[a-z](?:\/|$)/i.test(folder) && "This folder is on a Windows drive. Keep projects in the Linux home directory for faster Git, file watching and builds.",
    "Use /desktop for Windows apps and /services for local previews. Phone access depends on WSL networking. See docs/guide/windows.md.",
  ].filter(Boolean).join("\n") + "\n"
}
