import { randomUUID } from "node:crypto"

const clocks = new Map()
export { clocks }

// Execute the actual worker body with only its lexical wall clock controlled.
// Store, Git, lock, merge and recovery modules retain their real implementations.
export async function clockedIntegrationWorker(clock, source) {
  const key = randomUUID()
  clocks.set(key, clock)
  const body = source.replace(/from "(\.\/[^\"]+)"/g, (_, name) => `from ${JSON.stringify(new URL(`../../src/${name.slice(2)}`, import.meta.url).href)}`)
  const module = await import(`data:text/javascript;base64,${Buffer.from(`import { clocks } from ${JSON.stringify(import.meta.url)}; const Date = clocks.get(${JSON.stringify(key)});\n${body}`).toString("base64")}`)
  return { create: module.createIntegrationWorker, dispose: () => clocks.delete(key) }
}
