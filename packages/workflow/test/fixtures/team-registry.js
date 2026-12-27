import { readFile } from "node:fs/promises"
import { validateRegistry } from "../../src/registry.js"
import { configureSlots } from "../../src/slots.js"

const example = JSON.parse(await readFile(new URL("../../registry.example.json", import.meta.url), "utf8"))

// GLM main on slot 0 of a 3-slot llama.cpp server, a reviewer on slot 1 and a coder on slot 2.
export function teamRegistry() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  let registry = configureSlots(data, "code-review", { slots: "3", "agent-slot": "1" })
  registry.specialists["glm-coder"] = { kind: "agent", role: "coder", model: null, enabled: false, description: "coder", steps: 40 }
  registry = configureSlots(registry, "glm-coder", { slots: "3", "agent-slot": "2" })
  registry.specialists["glm-coder"].profile = "TypeScript backend specialist"
  return validateRegistry(registry)
}
