// Resolve the host's actual Main and project for each voice action. A paired
// browser never supplies a gateway, model, voice, project or bearer credential.
import { loadKeys } from "../keys.js"
import { voicePreferences } from "../voice/preferences.js"
import { connectVoice } from "../voice-connect.js"
import { projectScope } from "../project-scope.js"
import { loadRegistry, resolveModel } from "../registry.js"

export async function hostVoice(record) {
  const filename = record.env?.NUREL_WORKFLOW_REGISTRY
  const scope = record.env?.NUREL_PROJECT_SCOPE
  if (!filename || !scope || (await projectScope(record.workspace)).id !== scope) throw new Error("Voice scope unavailable")
  const settings = await loadRegistry(filename, record.workspace)
  const { provider } = resolveModel(settings, settings.main)
  if (provider.kind !== "nurel" || !provider.apiKeyEnv) throw new Error("Main needs Connect for voice")
  const env = { ...process.env, NUREL_PROJECT_SCOPE: scope }
  await loadKeys([provider.apiKeyEnv], env)
  return connectVoice(settings, { env, preference: await voicePreferences(env) })
}

export async function limitedBytes(stream, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > limit) throw new Error("Voice size limit")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
