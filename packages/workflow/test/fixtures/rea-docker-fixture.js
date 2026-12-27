import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

export async function reaDockerFixture(directory, mode = "normal") {
  const root = path.join(directory, "fake-docker-" + mode)
  await mkdir(root, { recursive: true })
  const settings = { mode, log: path.join(root, "commands.jsonl"), containers: path.join(root, "containers") }
  const file = path.join(root, "fixture.json")
  await writeFile(file, JSON.stringify(settings))
  const executable = path.join(root, "docker.mjs")
  await writeFile(executable, `#!${process.execPath}\nprocess.env.NUREL_REA_DOCKER_FIXTURE=${JSON.stringify(file)}; await import(${JSON.stringify(new URL("./rea-docker.js", import.meta.url).href)})\n`, { mode: 0o700 })
  return { executable, ...settings }
}
