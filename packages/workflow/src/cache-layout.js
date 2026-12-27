// Only move the native environment block whose paths match this Instance. Keep
// project instructions, agent policies and tool schemas intact. Preserve the
// number of system messages: some llama.cpp templates only honor the first one.
// This is the legacy layout, retained for sessions predating userEnvironment.
export function deferEnvironment(system, input) {
  if (!input.directory || !input.worktree || typeof system?.[0] !== "string") return
  const source = system[0]
  const found = nativeEnvironment(source, input)
  if (!found) return
  const { block, start } = found
  if (start + block.length === source.length) return
  const shared = source.slice(0, start) + source.slice(start + block.length)
  if (!shared.trim()) return
  system[0] = `${shared}\n${block}`
}

export function nativeEnvironment(source, input) {
  if (!input.directory || !input.worktree || typeof source !== "string") return
  const pattern = /(?:^|\n)(You are powered by the model named [^\n]+\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: [^\n]+\n  Workspace root folder: [^\n]+\n  Is directory a git repo: (?:yes|no)\n  Platform: [^\n]+\n  Today's date: [^\n]+\n<\/env>(?:\n<directories>\n[^\n]*\n<\/directories>)?)(?=\n|$)/g
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) return
  const block = matches[0][1]
  if (!block.includes(`\n  Working directory: ${input.directory}\n  Workspace root folder: ${input.worktree}\n`)) return
  const start = matches[0].index + matches[0][0].length - block.length
  const shared = source.slice(0, start) + source.slice(start + block.length)
  if (!shared.trim()) return
  return { block, start }
}

// Tools are rendered after system messages by the DeepSeek template. Only newly
// admitted sessions use this layout; old sessions retain their cached prefix.
export function userEnvironment(body, input, frozen) {
  const messages = body.messages
  if (!Array.isArray(messages) || messages[0]?.role !== "system") return body
  const found = nativeEnvironment(messages[0].content, input)
  const index = messages.findIndex((message) => message.role === "user")
  if (index < 0) return body
  const user = messages[index]
  const prefix = `${frozen}\n\n`
  const content = typeof user.content === "string" ? user.content.startsWith(prefix) ? user.content : prefix + user.content
    : Array.isArray(user.content) && user.content[0]?.type === "text" && typeof user.content[0].text === "string"
      ? [{ ...user.content[0], text: user.content[0].text.startsWith(prefix) ? user.content[0].text : prefix + user.content[0].text }, ...user.content.slice(1)] : undefined
  if (content === undefined) return body
  const system = found ? { ...messages[0], content: messages[0].content.slice(0, found.start) + messages[0].content.slice(found.start + found.block.length) } : messages[0]
  return { ...body, messages: messages.map((message, position) => position === 0 ? system : position === index ? { ...user, content } : message) }
}
