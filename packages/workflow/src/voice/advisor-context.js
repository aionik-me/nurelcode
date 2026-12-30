import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
const common = /^(?:what|where|when|which|would|could|should|have|does|this|that|there|these|about|with|from|need|your|want|will|they|just|know|please|project|into|them|some|also|their|been|then|before|still|here|after|something|everyone|because|think|were|like|today|really|make|work|time|even|much|many|promise|agree|more|take|tell|give|going|doing|done|able|without|using|either|again|very|last|next|possible|look|find|check)$/
const terms = text => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{4,48}/gu))].filter(word => !common.test(word))

// Route before retrieving files. A side conversation should incur neither
// a repository search nor an extra inference call to classify the topic.
export function advisorScope(mode, speech, project, previous) {
  if (mode !== "auto") return mode
  if (/\b(?:repo(?:sitory)?|git(?:hub|lab)?|codebase|project|implementation|function|endpoint|deploy(?:ment)?|release|installer|rollback|pull request|merge|commit|branch|sprint|milestone|build|tests?|bugs?|blocked|dependencies|files?|readme|documentation|source code|database|schema|regression|deadline)\b|\w+\.(?:js|ts|py|go|md|json|png|svg)\b/i.test(speech)) return "project"
  const facts = new Set(terms([project.goal, ...project.tasks?.map(task => task.title) ?? []].join(" ")))
  const matches = terms(speech).filter(word => facts.has(word))
  if (matches.length > 1 || matches.some(word => word.length >= 7)) return "project"
  if (previous === "project" && /^(?:and |but )?(?:what about|how about|is it|can we|when|why|who|how|does that|is that|did (?:it|we))\b/i.test(speech) && speech.split(/\s+/).length < 8) return "project"
  return "conversation"
}

const privateLine = /(?:private key|password|passphrase|credential|secret|api[_ -]?key|authorization|bearer |token\b|:\/\/[^\s/]+@|[A-Za-z0-9_+/=-]{40,})/i
const paths = ["*.md", "*.js", "*.jsx", "*.ts", "*.tsx", "*.py", "*.rs", "*.go", "*.java", "*.cpp", "*.gd", "*.css", "*.html", "*.sql", "*.json", "*.yaml", "*.yml", "*.toml",
  ...[".nurel/**", "node_modules/**", "vendor/**", "dist/**", "*lock.json", "*.min.*", "*.map", "**/.*", ".*"].map(glob => ":(exclude)" + glob)]

// Fixed arguments and tracked working files only. No shell, user-supplied
// paths, history checkout, text conversion or background index.
export async function advisorReferences(workspace, speech, signal) {
  const query = terms(speech).slice(-8)
  if (!workspace || !query.length) return {}
  const result = await run("git", ["--no-pager", "grep", "--no-textconv", "--no-color", "-n", "-I", "-i", "-F", "-m", "5", "--threads=1",
    ...query.flatMap(word => ["-e", word]), "--", ...paths],
  { cwd: workspace, timeout: 1000, maxBuffer: 1024 * 1024, signal }).catch(() => undefined)
  signal.throwIfAborted()
  if (!result) return {}
  const lines = result.stdout.split("\n").flatMap(line => {
    const match = /^([\w./-]+):(\d+):(.+)/.exec(line)
    if (!match || match[3].length > 500 || privateLine.test(line) || /(?:^|\/)(?:\.|node_modules\/|vendor\/|dist\/)|(?:auth|keys?|secrets?|credentials?|config|local|private|tokens?)[./_-]/i.test(match[1])) return []
    if (/(?:^|\/)(?:tests?|fixtures|__tests__)(?:\/|$)|\.(?:spec|test)\./i.test(match[1]) && !/\b(?:tests?|fixtures?|specs?)\b/i.test(speech)) return []
    const text = match[3].replace(/\p{C}/gu, " ").trim()
    const lower = text.toLowerCase()
    const file = match[1].toLowerCase()
    const hits = query.filter(word => lower.includes(word) || file.includes(word))
    // A generic single-word match can steer a status answer toward unrelated code.
    if (query.length >= 4 && hits.length < 2) return []
    const score = hits.reduce((sum, word) => sum + (lower.includes(word) ? 2 : 0) + (file.includes(word) ? 1 : 0), 0)
    return [{ key: match[1] + ":" + match[2], text, score }]
  })
  return Object.fromEntries(lines.sort((a, b) => b.score - a.score).slice(0, 6).map(row => [row.key, row.text]))
}
