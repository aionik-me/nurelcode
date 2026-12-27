import { execFile, spawn } from "node:child_process"
import { constants } from "node:fs"
import { access, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { localPreview, localWSL, translatePath, windowsAction } from "./wsl-desktop.js"
import { readBrowser } from "./plugins/browser/install.js"
import { findBlender } from "./plugins/blender/install.js"
import { findGodot } from "./plugins/godot/install.js"

const run = promisify(execFile)

export async function desktop(action = "show", input, workspace = process.cwd(), env = process.env) {
  if (!localWSL(env)) throw new Error("Use desktop from a local WSL 2 terminal. For remote work use /services or /screens.")
  const mode = env.NURELCODE_DESKTOP || "auto"
  if (!["auto", "linux", "windows"].includes(mode)) throw new Error("Choose auto, linux or windows for NURELCODE_DESKTOP.")
  if (action === "browser" || action === "folder") {
    if (action === "browser" && !localPreview(input)) throw new Error("Use a localhost HTTP or HTTPS preview URL.")
    const target = action === "browser" ? input : await projectTarget(workspace, input ?? ".", "folder")
    if (mode === "linux") return launch({ executable: "/usr/bin/xdg-open" }, [target], "Linux desktop")
    await windowsAction("open", action === "browser" ? target : await translatePath(target), env)
    return action === "browser" ? "Sent the local preview to your Windows browser." : "Sent the project folder to Explorer."
  }
  const apps = await desktopApps(env, action === "show")
  if (action === "show") return desktopReport(apps, env, workspace)
  if (action === "gpu" || action === "render") {
    const { desktopRender } = await import("./desktop-render.js")
    return desktopRender(apps, action === "render" ? await projectTarget(workspace, input, "blend") : undefined, workspace, env)
  }
  const editor = action === "blender" ? "blender" : "godot"
  const target = editor === "blender" ? input && await projectTarget(workspace, input, "blend")
    : await projectTarget(workspace, input ?? ".", "godot")
  const selected = selectEditor(apps, editor, mode)
  const file = selected.windows && target ? await translatePath(target) : target
  const args = editor === "blender" ? ["--disable-autoexec", ...file ? [file] : []]
    : [...action === "play" ? [] : ["--editor"], "--path", file]
  return launch(selected, args, (selected.windows ? "Windows " : "WSLg ") + (editor === "godot" ? "Godot" : "Blender"))
}

export async function projectTarget(workspace, input, kind) {
  const root = await realpath(workspace)
  const name = await realpath(path.resolve(root, input))
  const relative = path.relative(root, name)
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative))
    throw new Error("Choose a file or folder inside this project.")
  if (kind === "blend") {
    if (!/\.blend$/i.test(name) || !(await stat(name)).isFile()) throw new Error("Choose a .blend file.")
    return name
  }
  if (!(await stat(name)).isDirectory()) throw new Error("Choose a project directory.")
  if (kind === "godot") {
    const project = path.join(name, "project.godot")
    if (await realpath(project).catch(() => undefined) !== project || !(await stat(project)).isFile())
      throw new Error("Choose a trusted directory containing project.godot.")
  }
  return name
}

export function selectEditor(apps, editor, mode) {
  if (mode !== "linux" && apps.windows[editor]) return apps.windows[editor]
  if (mode !== "windows" && apps.display && apps.linux[editor]) return apps.linux[editor]
  throw new Error("No " + editor + " editor available for " + mode + ". Run nurelcode desktop show and check your display or editor path.")
}

function launch(app, args, label) {
  const child = spawn(app.executable, args, { cwd: "/", env: { ...process.env, ...app.env }, stdio: "ignore", detached: true })
  return new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error("Could not start " + label + ". Run nurelcode desktop show.")))
    child.once("spawn", () => {
      child.unref()
      resolve("Launched " + label + ". Check its window for startup errors.")
    })
  })
}

async function windowsEditor(name, value) {
  if (!value) return
  const file = path.isAbsolute(value) ? value : await translatePath(value, "-u")
  if (!/\.exe$/i.test(file) || !/^\/mnt\/[a-z]\//i.test(file) || !(await stat(file)).isFile())
    throw new Error("Check the Windows " + name + " executable.")
  await access(file, constants.X_OK)
  return { executable: file, windows: true }
}

async function desktopApps(env, diagnostics) {
  const skip = env.NURELCODE_DESKTOP === "linux"
  const [probe, godot, blender] = await Promise.all([
    skip ? undefined : windowsAction("probe", diagnostics ? "display" : "", env).then(JSON.parse).catch(() => undefined),
    findGodot({ env }).catch(() => undefined),
    findBlender({ env }).catch(() => undefined),
  ])
  const windows = {}
  const warnings = []
  for (const name of ["godot", "blender"]) {
    const key = "NURELCODE_WINDOWS_" + name.toUpperCase()
    if (!skip) windows[name] = await windowsEditor(name, env[key] || probe?.[name]).catch(() => {
      warnings.push("Cannot use the Windows " + name + " editor. Check " + key + ".")
    })
  }
  return { windows, linux: { godot, blender }, probe, warnings, display: Boolean(env.WAYLAND_DISPLAY || env.DISPLAY) }
}

async function diagnostic(command, args, env) {
  return run(command, args, { env, timeout: 3500, maxBuffer: 256 * 1024, killSignal: "SIGKILL" }).then(result => result.stdout, () => "")
}

async function desktopReport(apps, env, workspace) {
  const [gl, pulse, inputs, output, paths, browser] = await Promise.all([
    apps.display && diagnostic("/usr/bin/glxinfo", ["-B"], env),
    diagnostic("/usr/bin/pactl", ["info"], env),
    diagnostic("/usr/bin/pactl", ["list", "short", "sources"], env),
    diagnostic("/usr/bin/pactl", ["list", "short", "sinks"], env),
    translatePath(workspace).catch(() => undefined),
    readBrowser({ env }).catch(() => undefined),
  ])
  const renderer = gl && gl.match(/OpenGL renderer string: (.+)/)?.[1]
  const audio = pulse && output && inputs.split("\n").some(line => line.trim() && !line.includes(".monitor"))
  const mode = env.NURELCODE_DESKTOP || "auto"
  return [
    "WSL desktop · " + mode,
    "Windows interop · " + (mode === "linux" ? "disabled" : apps.probe ? "PowerShell responded" : "unavailable, use local links or WSLg"),
    "Preview and /voice · " + (mode === "linux" ? "Linux desktop" : apps.probe ? "Windows default browser via localhost" : "copy the loopback URL to your Windows browser"),
    "Linux browser tests · " + (browser ? "installed " + browser.method : "check /plugins or run nurelcode plugin add browser"),
    "Project path · " + (paths ?? "wslpath unavailable"),
    ...["godot", "blender"].map(name => name + " · Windows " + (apps.windows[name]?.executable ?? "not found") + " · Linux " + (apps.linux[name]?.executable ?? "not found")),
    ...apps.warnings,
    "Windows display adapters · " + (apps.probe?.gpu?.join(", ") || "unknown"),
    "Linux OpenGL · " + (renderer || (apps.display ? "unknown, install mesa-utils for glxinfo" : "no Linux display")),
    "Audio · " + (audio ? "PulseAudio reports an input and output" : "check WSLg and pulseaudio-utils or use /voice in your browser"),
    ...(!apps.linux.godot || !apps.linux.blender) ? ["Use /plugins to install Linux tools for automation where supported."] : [],
    "Run nurelcode desktop gpu to test Cycles with a small scene. Device names alone do not verify a render.",
  ].join("\n")
}
