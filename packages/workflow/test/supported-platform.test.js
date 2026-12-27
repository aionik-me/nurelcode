import { test } from "node:test"
import assert from "node:assert/strict"
import { platformRefusal, wslHost, wslNotice } from "../src/supported-platform.js"

// Windows started and failed later in scattered places (/bin/sh, getuid, Unix sockets, ps).
test("NurelCode starts on macOS and Linux and refuses any other system in one sentence", () => {
  assert.equal(platformRefusal("darwin"), undefined)
  assert.equal(platformRefusal("linux"), undefined)
  assert.match(platformRefusal("win32"), /install\.ps1 -Check.*WSL 2/)
  assert.equal(platformRefusal("freebsd"), "NurelCode runs on macOS and Linux only, not on freebsd.")
  assert.equal(platformRefusal(), undefined, "this machine runs it")
})

test("detects WSL without misidentifying ordinary Linux and cautions about mounted projects", () => {
  const env = { WSL_DISTRO_NAME: "Ubuntu" }
  assert.equal(wslHost("darwin", env, "microsoft-standard-WSL2"), undefined)
  assert.equal(wslHost("linux", {}, "6.8.0-generic"), undefined)
  assert.equal(wslHost("linux", {}, "4.4.0-19041-Microsoft").version, 1)
  const host = wslHost("linux", env, "5.15.153.1-microsoft-standard-WSL2")
  assert.equal(host.version, 2)
  assert.match(wslNotice("/mnt/c/Users/example", host), /WSL 2 · Ubuntu[\s\S]*Windows drive/)
  assert.doesNotMatch(wslNotice("/home/example", host), /Windows drive|--list/)
  const custom = wslHost("linux", { WSL_INTEROP: "/run/WSL/1_interop" }, "custom")
  assert.match(wslNotice("/home/example", custom), /--list --verbose/)
  assert.equal(wslHost("linux", { WSL_DISTRO_NAME: "Distro\x1b\n" }, "custom").distro, "Distro")
})
