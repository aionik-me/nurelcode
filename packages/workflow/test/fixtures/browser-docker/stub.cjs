#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const childProcess = require("node:child_process")
const args = process.argv.slice(2)
const file = process.env.NUREL_FAKE_DOCKER_STATE
const state = JSON.parse(fs.readFileSync(file, "utf8"))
state.events.push(args)
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const fail = (message, code = 1) => { save(); process.stderr.write(message + "\n"); process.exit(code) }
const field = (flag) => args[args.indexOf(flag) + 1]
const labels = () => Object.fromEntries(args.flatMap((arg, index) => arg === "--label" ? [args[index + 1].split("=")] : []))

function main() {
  if (args[0] === "build") {
    state.openFiles = Number(childProcess.execFileSync("/bin/sh", ["-c", "ulimit -n"], { encoding: "utf8" }).trim())
    state.image = field("--tag")
    state.id = state.image.split(":").at(-1)
    state.runtime = args.find((arg) => arg.startsWith("RUNTIME_VERSION="))?.slice("RUNTIME_VERSION=".length)
    state.imageLabels = labels()
    if (state.settings.buildFailure) fail("fixture build failure", 9)
    state.imageExists = true
    if (args.includes("--iidfile")) fs.writeFileSync(field("--iidfile"), state.imageID + "\n")
    process.stdout.write(state.imageID + "\n")
    return
  }
  if (args[0] === "run") {
    process.stdout.write(`aarch64\n${process.version}\nChromium fixture\n${state.runtime}\n{"found":"/usr/bin/chromium"}\n`)
    return
  }
  if (args[0] === "create") {
    if (field("--name").endsWith("-probe")) {
      state.probe = field("--name")
      state.probeLabels = labels()
      state.probeExists = true
      process.stdout.write(state.probeID + "\n")
      return
    }
    state.container = field("--name")
    state.containerLabels = labels()
    state.containerExists = true
    state.files = args.filter((arg) => /^test\/.*\.test\.js$/.test(arg))
    process.stdout.write(state.containerID + "\n")
    return
  }
  if (args[0] === "start") {
    if (args.at(-1) === state.probe || args.at(-1) === state.probeID) {
      process.stdout.write(`aarch64\n${process.version}\nChromium fixture\n${state.runtime}\n{"found":"/usr/bin/chromium"}\n`)
      return
    }
    process.stdout.write(state.settings.testFailure ? "not ok 1 - fixture test failure\n" : "ok 1 - fixture pass\n")
    save()
    process.exit(state.settings.testFailure ? 17 : 0)
    return
  }
  if (args[0] === "cp") {
    const results = Object.fromEntries(state.files.map((name, index) => [`/nurelcode/packages/workflow/${name}`, [{
      name: index === 0 && state.settings.testFailure ? "fixture test failure" : "fixture pass",
      nesting: 0, outcome: index === 0 && state.settings.testFailure ? "fail" : "pass", ms: 1,
      ...(index === 0 && state.settings.testFailure ? { error: "fixture test failure details" } : {}),
    }]]))
    fs.writeFileSync(args[2], JSON.stringify(results))
    if (state.settings.disappear) state.imageExists = state.containerExists = state.probeExists = false
    if (state.settings.readOnlyEvidence) fs.chmodSync(path.dirname(args[2]), 0o500)
    return
  }
  if (["container", "image"].includes(args[0]) && args[1] === "inspect") {
    if (state.settings.inspectFailure) fail("fixture Docker unavailable", 2)
    if (state.settings.renamedContainer && args[0] === "container" && args[2] === state.container) fail(`Error response from daemon: No such container: ${args[2]}`)
    const kind = args[0] === "container" && [state.probe, state.probeID].includes(args[2]) ? "probe" : args[0]
    if (!state[kind + "Exists"]) fail(`Error response from daemon: No such ${args[0]}: ${args[2]}`)
    const info = { Id: state[kind + "ID"], Created: "2026-01-01T00:00:00Z", Config: { Labels: state[kind + "Labels"] } }
    if (kind === "container" && state.settings.foreignOwner) info.Config.Labels = { "nurelcode.browser-check": "another-fixture" }
    process.stdout.write(JSON.stringify(info) + "\n")
    return
  }
  if (["rm", "rmi"].includes(args[0])) {
    if (state.settings.renamedContainer && args[0] === "rm" && args.at(-1) === state.container) fail(`Error response from daemon: No such container: ${args.at(-1)}`)
    const kind = args[0] === "rmi" ? "image" : [state.probe, state.probeID].includes(args.at(-1)) ? "probe" : "container"
    if (kind === "container" && state.settings.denyRemoval) fail("fixture removal denied", 7)
    if (!state[kind + "Exists"]) fail(`Error response from daemon: No such ${kind}: ${args.at(-1)}`)
    if (!(kind === "container" && state.settings.leaveContainer)) state[kind + "Exists"] = false
    process.stdout.write(args.at(-1) + "\n")
    return
  }
  fail("Unexpected fixture Docker command: " + JSON.stringify(args), 2)
}
main()
save()
