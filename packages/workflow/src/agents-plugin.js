import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { loadRegistry } from "./registry.js"
import { agentHealth, proposeAgentChange, loadAgentProposals, PROPOSAL_ACTIONS } from "./agent-proposals.js"
import { startupTimed } from "./startup.js"

// The coordinator sees each agent's real health and may propose agent changes; only the
// user applies them (agent manager). It never edits the registry or the model servers.
export default startupTimed("agents-plugin", agentsPlugin)

async function agentsPlugin(input, options) {
  const tool = await pluginTool(input)
  const z = tool.schema
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const only = (context) => { if (!leads.includes(context.agent)) throw new Error("Only the coordinator or a chat agent can use agent controls") }
  return hooks({
    tools: {
      workflow_agents_status: tool({
        description: "Show every configured agent's health: server reachable, model listed, llama.cpp context and slot verified as at task admission, and for Ollama whether it is loaded now (a review or task loads it). Keyed public or cloud providers are not contacted. Also lists your agent proposals and the user's decisions. Reads only; never loads a model or generates a reply.",
        args: {},
        async execute(_args, context) {
          only(context)
          const registry = await loadRegistry(options.registry, options.workspace)
          return JSON.stringify({ agents: await agentHealth(registry), proposals: (await loadAgentProposals(options.workspace)).slice(-10) }, null, 2)
        },
      }),
      workflow_agent_propose: tool({
        description: "Propose an agent change for the user to approve in /agents: add an agent on a configured local model, move one to another model, change its role (primary chat, reviewer, coder), turn it on or off, change its description, or remove it. It is checked now and applies once the user approves. Cloud models are the user's choice.",
        args: {
          action: z.enum(PROPOSAL_ACTIONS), agent: z.string(), reason: z.string(),
          model: z.string().optional(), role: z.enum(["primary", "reviewer", "coder"]).optional(), description: z.string().optional(),
        },
        async execute(args, context) {
          only(context)
          const proposal = await proposeAgentChange(options.workspace, options.registry, context.agent, args)
          return `Proposal ${proposal.id} recorded. The user approves or rejects it in /agents; workflow_agents_status shows the decision. Approved changes apply while NurelCode runs, once nothing runs.`
        },
      }),
    },
  })
}
