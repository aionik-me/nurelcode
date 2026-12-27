import { loadReaSettings } from "./rea-settings.js"
import { agentRole } from "./team-config.js"

const GUIDE = `When asked to investigate packaged JavaScript/Electron or managed artifacts with REA, use this evidence workflow:
REA runs inside a container that mounts this project read-only at the same absolute paths you use. Pass ordinary absolute project paths in REA input arguments and native read tools. The initial catalog reports the exact host/container mapping. Only exported evidence uses a different container path, managed by the wrappers.
1. State the bounded question, target paths and acceptance evidence. Use existing read tools for ordinary source review.
2. Call workflow_rea_catalog to discover admitted operations, then request the schema for the operation you need. Supply JSON arguments exactly as advertised; request summaries or bounded views where supported. This phase supports static analysis only: no target execution, networking, device control, arbitrary exports or external decompilers.
3. Gather observations before hypotheses. Keep observed, inferred and unknown claims separate. Use retained evidence IDs only within this connection; they are not durable without an exported bundle.
4. Trace the smallest feature or behavior needed to answer the question, record contradictions and explicit unknowns, and identify a test that could falsify each important hypothesis. Avoid broad analysis without a purpose.
5. Large results are saved as canonical JSON files. Page them with workflow_rea_evidence instead of copying full analyses into the conversation. Cite evidence IDs and saved record paths.
6. Run one REA operation at a time. After all analysis replies, call workflow_rea_finish by itself to export the bundle and verify cleanup. Return a concise verdict, evidence-backed findings, remaining uncertainty, proposed fixes and verification steps, plus the export/cleanup receipt. Do not claim an export or stopped container when either is unverified.
REA is optional for this project. Ordinary review still uses your existing read tools. Never edit the target or redefine the coordinator's task.`

export async function applyReaFeature(config, registry, workspace) {
  const settings = await loadReaSettings(workspace)
  if (!settings?.enabled) return config
  const source = registry.specialists[settings.agent]
  if (!source?.enabled || source.kind !== "agent" || agentRole(source) !== "reviewer" || !config.agent[settings.agent])
    throw new Error("REA's selected native reviewer is unavailable; change rea enable --agent or disable REA")
  // Copy only the enabled feature's affected surfaces. No global MCP server and
  // no model/provider/slot/roster mutation; coder admission remains unchanged.
  return {
    ...config,
    permission: { ...config.permission, "workflow_rea_*": "deny" },
    agent: {
      ...config.agent,
      nurel: { ...config.agent.nurel, prompt: `${config.agent.nurel.prompt}\nFor REA static artifact investigations, delegate a bounded question and target paths to ${settings.agent} with ${source.background ? "workflow_agent_start, then collect its findings" : "the task tool"}. It owns an isolated REA evidence connection; request its evidence bundle and verified cleanup receipt. Keep coding and acceptance tests in the existing workflow.` },
      [settings.agent]: { ...config.agent[settings.agent], prompt: `${config.agent[settings.agent].prompt}\n\n${GUIDE}`,
        permission: { ...config.agent[settings.agent].permission, "workflow_rea_*": "allow" } },
    },
    plugin: [...config.plugin, [new URL("./rea-plugin.js", import.meta.url).href, { workspace, settings }]],
  }
}
