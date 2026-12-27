import { loadRegistry } from "./registry.js"
import { agentRole } from "./team-config.js"
import { loadReaSettings, updateReaSettings, REA_VERSION } from "./rea-settings.js"
import { archiveInvestigations } from "./rea-investigations.js"

// Project controls never launch Docker or inference. Enabling validates the
// selected existing native reviewer; it does not create or move a model/slot.
export async function reaCommand(workspace, registryFile, positionals, values) {
  const action = positionals[1] ?? "show"
  if (positionals.length > 2 || !["show", "enable", "disable", "archive"].includes(action)) throw new Error("Use rea show, rea enable --agent NAME --image sha256:ID, rea disable, or rea archive")
  // Closed investigations moved aside, kept: they no longer count toward the project's records.
  if (action === "archive") return archiveInvestigations(workspace)
  const settings = action === "show" ? await loadReaSettings(workspace)
    : await updateReaSettings(workspace, async (current) => {
      if (action === "disable") return { ...(current ?? { version: 1 }), enabled: false }
      const registry = await loadRegistry(registryFile)
      const agent = values.agent ?? current?.agent
      const source = Object.hasOwn(registry.specialists, agent ?? "") ? registry.specialists[agent] : undefined
      if (!source?.enabled || source.kind !== "agent" || agentRole(source) !== "reviewer") throw new Error("REA requires an existing enabled native reviewer; use agents or agent add first")
      return {
        ...(current ?? { version: 1 }), enabled: true, agent,
        ...(values.image !== undefined ? { image: values.image } : {}),
        ...(values["deadline-ms"] !== undefined ? { timeoutMs: Number(values["deadline-ms"]) } : {}),
        ...(values["memory-mib"] !== undefined ? { memoryMiB: Number(values["memory-mib"]) } : {}),
        ...(values.cpus !== undefined ? { cpus: Number(values.cpus) } : {}),
      }
    }, { recoverInvalid: action === "disable" })
  return { ...(settings ?? { version: 1, enabled: false }), reaVersion: REA_VERSION, scope: "project" }
}
