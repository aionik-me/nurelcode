import { execFile } from "node:child_process"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { wslHost } from "./supported-platform.js"

export function localWSL(env = process.env, platform = process.platform, kernel) {
  const host = wslHost(platform, env, kernel)
  return Boolean(host && host.version !== 1 && !env.SSH_CONNECTION && !env.SSH_CLIENT && !env.SSH_TTY && !env.NURELCODE_SSH_HOST)
}

export function desktopOpener(env = process.env, platform = process.platform, kernel) {
  if (platform === "darwin") return "open"
  if (platform !== "linux") return
  if (localWSL(env, platform, kernel) && env.NURELCODE_DESKTOP !== "linux") return "windows"
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return "xdg-open"
}

export const windowsShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"

// Never interpolate a project path, clipboard text or a private link into a
// command line. The Windows helper reads exactly one UTF-8 payload from stdin.
const read = "$value=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); "
export const desktopActions = {
  open: read + "Start-Process -FilePath $value",
  copy: read + "Set-Clipboard -Value $value",
  image: `
    Add-Type -AssemblyName System.Windows.Forms
    $picture = [System.Windows.Forms.Clipboard]::GetImage()
    if ($null -ne $picture) {
      $data = [System.IO.MemoryStream]::new()
      try {
        $picture.Save($data, [System.Drawing.Imaging.ImageFormat]::Png)
        if ($data.Length -gt 16MB) { [Console]::Write('oversize') }
        else { [Console]::Write([Convert]::ToBase64String($data.ToArray())) }
      } finally { $data.Dispose(); $picture.Dispose() }
    }`,
  audio: read + String.raw`
    $setup = $value | ConvertFrom-Json
    if ($setup.distro -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,79}$' -or $setup.file -notmatch '^/[^"\x00-\x1f\\]+/setup-wsl[.]sh$') { throw 'Invalid WSL target' }
    $arguments = '--distribution "' + $setup.distro + '" --cd / --exec /bin/sh "' + $setup.file + '" --window'
    Start-Process -FilePath "$env:SystemRoot\System32\wsl.exe" -ArgumentList $arguments`,
  networks: `
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $rows = @(foreach ($nic in Get-NetAdapter -ErrorAction Stop) {
      $zt = $nic.InterfaceDescription -like 'ZeroTier*'
      if ($nic.Status -ne 'Up' -or !($nic.HardwareInterface -or $zt)) { continue }
      foreach ($ip in Get-NetIPAddress -InterfaceIndex $nic.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue) {
        if ($ip.AddressState -ne 'Preferred' -or $ip.SkipAsSource) { continue }
        [ordered]@{ name=$nic.Name; address=$ip.IPAddress; bits=$ip.PrefixLength; overlay=$zt }
      }
    })
    ConvertTo-Json -InputObject $rows -Compress`,
  probe: `
    $roots = @($env:ProgramFiles, "$env:LOCALAPPDATA\\Programs")
    $godot = foreach ($root in $roots) {
      Get-ChildItem -Path "$root\\Godot*\\Godot*.exe","$root\\Godot*.exe","$root\\Steam\\steamapps\\common\\Godot Engine\\godot*.exe" -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Godot(_v4[.][\\w.\\-]+)?[.]exe$' -and $_.Name -notmatch 'console' }
    }
    $blender = foreach ($root in $roots) {
      Get-ChildItem -Path "$root\\Blender Foundation\\Blender*\\blender.exe","$root\\Steam\\steamapps\\common\\Blender\\blender.exe" -File -ErrorAction SilentlyContinue
    }
    $adapters = @()
    if ([Console]::In.ReadToEnd()) {
      $adapters = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [ordered]@{
      godot = ($godot | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
      blender = ($blender | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
      gpu = $adapters
    } | ConvertTo-Json -Compress`,
}

export function setupWindowsAudio() {
  if (!localWSL()) throw new Error("Open NurelCode in a local WSL 2 session.")
  return windowsAction("audio", JSON.stringify({ distro: process.env.WSL_DISTRO_NAME, file: fileURLToPath(new URL("./voice/setup-wsl.sh", import.meta.url)) }))
}

export function windowsAction(action, value = "", env = process.env) {
  if (!Object.hasOwn(desktopActions, action)) throw new Error("Unknown desktop action.")
  const code = "$ErrorActionPreference='Stop'; " + desktopActions[action]
  return new Promise((resolve, reject) => {
    const child = execFile(windowsShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", code], {
      cwd: "/", env, timeout: action === "networks" ? 15000 : action === "probe" ? 10000 : 5000, maxBuffer: action === "image" ? 24 * 1024 * 1024 : 65536, killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (!error) return resolve(stdout.trim())
      const failure = new Error("Windows desktop unavailable. Check WSL interoperability or set NURELCODE_DESKTOP=linux.")
      failure.code = error.code
      reject(failure)
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(Buffer.from(value).toString("base64"))
  })
}

export async function translatePath(file, direction = "-w") {
  if (direction === "-u" && !/^[A-Za-z]:[\\/]/.test(file)) throw new Error("Use an absolute Windows drive path.")
  if (direction === "-w" && (!path.isAbsolute(file) || /[\\:\p{C}]/u.test(file))) throw new Error("This path cannot be represented on Windows.")
  const result = await new Promise((resolve, reject) => {
    execFile("/usr/bin/wslpath", [direction, file], { timeout: 3000, maxBuffer: 32768 }, (error, stdout) =>
      error ? reject(new Error("WSL could not translate this path. Check wslpath.")) : resolve(stdout.replace(/\r?\n$/, "")))
  })
  if (!result || /\p{C}/u.test(result) || (direction === "-u" ? !path.isAbsolute(result)
    : !/^(?:[a-z]:\\|\\\\wsl(?:\.localhost|\$)\\[^\\]+\\)/i.test(result))) throw new Error("Unsupported desktop path.")
  return result
}

export function localPreview(value) {
  if (typeof value !== "string" || /[\p{C}\\"]/u.test(value) || !/^https?:\/\//i.test(value)) return false
  const url = URL.parse(value)
  return Boolean(url && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.username && !url.password)
}

export async function openWindows(target, env, bridge = windowsAction, translate = translatePath) {
  if (localPreview(target)) return bridge("open", target, env)
  if (!path.isAbsolute(target)) throw new Error("Only local preview URLs and image files can open here.")
  const file = await realpath(target)
  if (!/\.(?:png|jpe?g|gif|bmp|webp|avif)$/i.test(file) || !(await stat(file)).isFile())
    throw new Error("Open this format through Gallery or Files.")
  return bridge("open", await translate(file), env)
}
