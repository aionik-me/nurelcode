import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { desktopActions, desktopOpener, localPreview, localWSL, openWindows, translatePath } from "../src/wsl-desktop.js"
import { projectTarget, selectEditor } from "../src/desktop.js"
import { preferredRender } from "../src/desktop-render.js"
import { removeLast } from "./fixtures/remove-last.js"

async function root(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel windows ")))
  removeLast(t, folder)
  return folder
}

test("desktop selection preserves native and SSH behavior and works without a Linux display", () => {
  const env = { WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: "/run/WSL/11_interop" }
  assert.equal(desktopOpener(env, "linux", "5.15-microsoft-standard-WSL2"), "windows")
  assert.equal(desktopOpener({ ...env, DISPLAY: ":0", NURELCODE_DESKTOP: "linux" }, "linux", "custom"), "xdg-open")
  assert.equal(desktopOpener({ DISPLAY: ":1" }, "linux", "generic"), "xdg-open")
  assert.equal(desktopOpener({}, "linux", "generic"), undefined)
  assert.equal(desktopOpener({}, "darwin"), "open")
  assert.equal(localWSL(env, "linux", "4.4.0-19041-Microsoft"), false)
  for (const key of ["SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT", "NURELCODE_SSH_HOST"])
    assert.equal(localWSL({ ...env, [key]: "remote" }, "linux", "custom"), false)
})

test("desktop opens only loopback HTTP links, with private fragments and queries intact", async () => {
  const url = "http://127.0.0.1:12345/?t=a%3Db&show=all#view-1/2"
  const calls = []
  await openWindows(url, {}, (...args) => calls.push(args))
  assert.deepEqual(calls, [["open", url, {}]])
  assert.ok(localPreview("http://localhost:3000/"))
  assert.ok(localPreview("https://[::1]:3456/"))
  for (const other of ["file:///bin/sh", "https://example.com", "http://localhost.example", "http://user@localhost/",
    "http://localhost@outside.invalid", "http://localhost/\nother", "http://localhost:88888", "http://localhost\\@remote"]) {
    await assert.rejects(openWindows(other, {}, () => assert.fail("unexpected handoff")), /Only local/)
  }
  await assert.rejects(translatePath("/tmp/folder:name"), /represented/)
  await assert.rejects(translatePath("\\\\server\\share", "-u"), /absolute Windows drive/)
})

test("image handoff checks the actual file before translating paths with spaces", async t => {
  const dir = await root(t)
  const image = path.join(dir, "R&D 'three'.png")
  await writeFile(image, "fixture")
  const windows = "\\\\wsl.localhost\\Ubuntu\\home\\user\\R&D 'three'.png"
  assert.equal(await openWindows(image, {}, (action, value) => action + value, file => {
    assert.equal(file, image)
    return windows
  }), "open" + windows)
  await writeFile(path.join(dir, "other.cmd"), "")
  const link = path.join(dir, "image.png")
  await symlink("other.cmd", link)
  await assert.rejects(openWindows(link), /Gallery/)
})

test("Godot and Blender stay inside the selected project, including symlink destinations", async t => {
  const parent = await root(t)
  const dir = path.join(parent, "my project")
  await mkdir(dir)
  await writeFile(path.join(dir, "project.godot"), "")
  await writeFile(path.join(dir, "scene.blend"), "")
  await symlink("..", path.join(dir, "outside"))
  assert.equal(await projectTarget(dir, ".", "godot"), dir)
  assert.equal(await projectTarget(dir, "scene.blend", "blend"), path.join(dir, "scene.blend"))
  await assert.rejects(projectTarget(dir, "outside", "folder"), /inside this project/)
  await assert.rejects(projectTarget(dir, "../", "folder"), /inside this project/)
  await assert.rejects(projectTarget(dir, "project.godot", "blend"), /blend/)
  await assert.rejects(projectTarget(parent, ".", "godot"), /project.godot/)
})

test("auto prefers interactive Windows editors and respects display and explicit mode", () => {
  const apps = { windows: { godot: "native" }, linux: { godot: "managed", blender: "local" }, display: true }
  assert.equal(selectEditor(apps, "godot", "auto"), "native")
  assert.equal(selectEditor(apps, "godot", "linux"), "managed")
  assert.equal(selectEditor(apps, "blender", "auto"), "local")
  assert.throws(() => selectEditor(apps, "blender", "windows"), /No blender/)
  apps.display = false
  assert.throws(() => selectEditor(apps, "blender", "auto"), /display/)
})

test("only measured device results for currently installed binaries are selectable", () => {
  const candidates = [{ identity: "linux" }, { identity: "windows" }]
  const measured = [{ identity: "linux", backend: "CPU", ms: 4 }, { identity: "windows", backend: "HIP", ms: 20 }]
  assert.equal(preferredRender(candidates, measured).identity, "windows")
  assert.equal(preferredRender(candidates.slice(0, 1), measured).backend, "CPU")
  assert.equal(preferredRender([{ identity: "updated" }], measured), undefined)
  assert.equal(preferredRender(candidates, [{ identity: "linux", backend: "invented", ms: 1 }]), undefined)
  assert.equal(preferredRender(candidates, [{ identity: "linux", backend: "CUDA", ms: 6 }, measured[1]]).identity, "linux")
})

test("PowerShell finds both editors and ignores the Godot console launcher", async t => {
  const dir = await root(t)
  const godot = path.join(dir, "Godot", "Godot_v4.7.2-stable_win64.exe")
  const blender = path.join(dir, "Blender Foundation", "Blender 5.2", "blender.exe")
  for (const file of [godot, blender, godot.replace(".exe", "_console.exe")]) {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "")
  }
  const result = await promisify(execFile)("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; [Console]::SetIn([IO.StringReader]::new('display')); function Get-CimInstance { [pscustomobject]@{Name='Display fixture'} }; " + desktopActions.probe],
  { env: { ...process.env, ProgramFiles: dir, LOCALAPPDATA: dir }, timeout: 30000 }).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!result) return t.skip("PowerShell unavailable")
  assert.deepEqual(JSON.parse(result.stdout), { godot, blender, gpu: ["Display fixture"] })
})
