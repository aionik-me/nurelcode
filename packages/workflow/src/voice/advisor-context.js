import { spawn } from "node:child_process"

const common = /^(?:what|where|when|which|would|could|should|have|does|this|that|there|these|about|with|from|need|your|want|will|they|just|know|please|project|into|them|some|also|their|been|then|before|still|here|after|something|everyone|because|think|were|like|today|really|make|work|time|even|much|many|promise|agree|more|take|tell|give|going|doing|done|able|without|using|either|again|very|last|next|possible|look|find|check|file|files|cite|actual|current|codebase|repository|reading|changing|keep|kept|according|previous|only)$/
const terms = text => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{4,48}/gu))].filter(word => !common.test(word))

const extensions = "md js jsx ts tsx py rs go java cpp gd css html sql json yaml yml toml csv tsv".split(" ")
const filenames = text => (text.toLowerCase().match(/\b[\w-]+\.[a-z]+\b/g) ?? []).filter(name => extensions.includes(name.split(".").at(-1)))

// Route before retrieving files. A side conversation should incur neither
// a repository search nor an extra inference call to classify the topic.
export function advisorScope(mode, speech, project, previous, topics = [], lastProject = "") {
  if (mode !== "auto") return mode
  if (filenames(speech).length) return "project"
  if (/\b(?:repo(?:sitory)?|git(?:hub|lab)?|codebase|project|implementation|command|frame rate|function|endpoint|deploy(?:ment)?|release|installer|rollback|pull request|merge|commit|branch|sprint|milestone|build|tests?|bugs?|blocked|dependencies|files?|readme|documentation|source code|database|schema|regression|deadline)\b|\w+\.(?:png|svg)\b/i.test(speech)) return "project"
  const facts = new Set(terms([project.goal, ...(project.tasks ?? []).map(task => task.title)].join(" ")))
  const matches = terms(speech).filter(word => facts.has(word) || facts.has(word.replace(/s$/, "")))
  if (matches.length > 1 || matches.some(word => word.length >= 7)) return "project"
  if (/\b(?:switching (?:subjects?|topics?)|separate (?:subject|topic)|unrelated|something else)\b/i.test(speech)) return "conversation"
  // Follow a named return before treating a short question as a continuation.
  // Only the scope decision sees both sets of notes, never the outgoing prompt.
  const words = terms(speech).filter(word => word.length >= 5).map(word => word.replace(/s$/, ""))
  const related = topics.find(topic => {
    const title = terms([topic.title, ...(topic.evidence ?? [])].join(" ")).map(word => word.replace(/s$/, ""))
    return words.some(word => title.includes(word))
  })
  if (related) return related.scope
  if (previous === "project" && matches.some(word => word.length >= 5)) return "project"
  if (previous === "project" && terms(lastProject).some(word => words.includes(word.replace(/s$/, "")))) return "project"
  if (previous === "project" && /^(?:and |but )?(?:what about|how about|is it|can we|when|why|who|how|does that|is that|did (?:it|we))\b/i.test(speech) && speech.split(/\s+/).length < 8) return "project"
  return "conversation"
}

const privateLine = /(?:private key|password|passphrase|credential|secret|api[_ -]?key|authorization|bearer |token\b|:\/\/[^\s/]+@|[A-Za-z0-9_+/=-]{40,})/i
const exclude = [".nurel/**", "node_modules/**", "vendor/**", "dist/**", "*lock.json", "*.min.*", "*.map", "**/.*", ".*"].map(glob => ":(exclude)" + glob)

// Fixed arguments and tracked working files only. No shell, user-supplied
// paths, history checkout, text conversion or background index.
export async function advisorReferences(workspace, speech, signal, prior = "", goal = "") {
  const named = filenames(speech).slice(0, 3)
  const query = terms(speech).slice(-10)
  if (!workspace || !query.length && !named.length) return {}
  signal.throwIfAborted()
  const paths = named.length ? named.map(name => ":(icase,glob)**/" + name) : extensions.map(ext => "*." + ext)
  const anchors = terms(goal).filter(word => word.length >= 6 && query.includes(word))
  const hints = terms(prior).filter(word => !query.includes(word)).slice(0, 3)
  // A decoder may join a verb and particle that the documentation separates.
  const variants = query.map(word => word.replace(/^(roll|sign|log|fail|check)(back|out|in|off|over)$/, "$1 $2"))
  const patterns = named.length ? [""] : [...new Set([...query, ...variants, ...hints])]
  // A common word may match megabytes before the relevant file. Rank while
  // reading and bound both retained candidates and time spent in Git.
  const child = spawn("git", ["--no-pager", "grep", "--no-textconv", "--no-color", "-n", "-I", "-i", "-F",
    "-A1", "-m", named.length ? "180" : "100", "--threads=1", ...patterns.flatMap(word => ["-e", word]), "--", ...paths, ...exclude],
  { cwd: workspace, stdio: ["ignore", "pipe", "ignore"], timeout: 1800, signal })
  // Missing Git or a cancelled search must never stop the microphone.
  child.on("error", () => {})
  const best = new Map()
  let paragraph
  const rank = line => {
    const match = /^([\w./-]+):(\d+):(.+)/.exec(line) ?? /^([\w./-]+\.md)-(\d+)-(.+)/.exec(line)
    if (!match || match[3].length > 500 || privateLine.test(line) || /(?:^|\/)(?:\.|node_modules\/|vendor\/|dist\/)|(?:auth|keys?|secrets?|credentials?|config|local|private|tokens?)[./_-]/i.test(match[1])) return
    if (/(?:^|\/)(?:tests?|fixtures|__tests__)(?:\/|$)|(?:^|\/)(?:test_|mock[._-])|\.(?:spec|test)\./i.test(match[1]) && !/\b(?:tests?|fixtures?|specs?)\b/i.test(speech)) return
    const text = match[3].replace(/\p{C}/gu, " ").trim()
    if (paragraph?.file === match[1] && paragraph.next === Number(match[2]) && text
      && !/^(?:#|[-*] |\x60{3})/.test(text) && paragraph.text.length + text.length < 500) {
      paragraph.text += " " + text
    }
    if (!text || best.has(text)) return
    const lower = text.toLowerCase()
    const file = match[1].toLowerCase()
    const hits = query.filter((word, index) => lower.includes(word) || lower.includes(variants[index]))
    const related = hints.filter(word => lower.includes(word)).length
    const table = /\.[ct]sv$/.test(file)
    const document = file.endsWith(".md")
    if (!named.length && !hits.length && !related) return
    const pathHits = query.filter(word => !hits.includes(word) && file.includes(word)).length
    if (!named.length && !table && query.length >= 4 && hits.length + pathHits + related < 2 && !anchors.some(word => hits.includes(word))) return
    if (table && (!/^[\p{L} _-]+[,\t]\s*(?:[\p{L} _-]+|\d{1,7})$/u.test(text) || match[2] !== "1" && !/\d$/.test(text))) return
    const score = hits.length * 4 + pathHits * 2 + Math.min(related, 1) + Number(document) * 3
      + Number(!document && /[0-9]/.test(text) && hits.length > 0)
      + Number(table && match[2] === "1") - Number(/^import /.test(text)) * 3
    if (best.size >= 6) {
      const lowest = [...best.entries()].reduce((a, b) => a[1].score <= b[1].score ? a : b)
      if (lowest[1].score >= score) return
      best.delete(lowest[0])
    }
    const candidate = { key: match[1] + ":" + match[2], text, score, file: match[1], next: Number(match[2]) + 1 }
    best.set(text, candidate)
    paragraph = document && !/[.!?]$/.test(text) ? candidate : undefined
  }
  let tail = ""
  let skip = false
  for await (const chunk of child.stdout.setEncoding("utf8")) {
    const lines = (tail + chunk).split("\n")
    tail = lines.pop()
    if (skip && lines.length) {
      lines.shift()
      skip = false
    }
    if (tail.length > 1024) {
      tail = ""
      skip = true
    }
    for (const line of lines) if (line.length <= 1024) rank(line)
  }
  signal.throwIfAborted()
  if (tail && !skip) rank(tail)
  return Object.fromEntries([...best.values()].sort((a, b) => b.score - a.score).map(row => [row.key, row.text]))
}

// For a simple label/count table, add only the retrieved rows. Never
// extrapolate a file total from a partial selection or mix unrelated files.
export function tableSubtotal(docs) {
  const records = Object.entries(docs).filter(([source]) => /\.[ct]sv:\d+$/.test(source))
  if (new Set(records.map(([source]) => source.split(":")[0])).size !== 1) return
  const rows = records.filter(([source]) => !source.endsWith(":1")).map(([, text]) => /^([^,\t]+)[,\t]\s*(\d{1,7})$/.exec(text))
  if (rows.length < 2 || rows.some(row => !row) || new Set(rows.map(row => row[1])).size !== rows.length) return
  return { labels: rows.map(row => row[1]), subtotal: rows.reduce((sum, row) => sum + Number(row[2]), 0) }
}

// Only total two explicitly requested counts with one unit and one action
// from the same excerpt. Never count an intersection as a sum.
export function countAnswer(docs, speech) {
  const question = speech.toLowerCase().replace(/[?.!]+$/, "")
  const query = /^how many ([a-z]+) did ([a-z]+) and ([a-z]+) ([a-z]+) (?:together|combined|in total)$/.exec(question)
  if (!query || query[2] === query[3]) return
  const actions = new Map([["complete", "completed"], ["finish", "completed"], ["process", "processed"], ["ship", "shipped"],
    ["receive", "received"], ["record", "recorded"], ["pass", "passed"], ["fail", "failed"], ["produce", "produced"]])
  const action = actions.get(query[4])
  if (!action) return
  const counts = Object.entries(docs).flatMap(([source, text]) => {
    if (!/\.md:\d+$/.test(source)) return []
    return text.split(/(?<=[.!?])\s+/).flatMap(sentence => {
      const match = /^([a-z]+) ([a-z]+) (\d{1,7}) ([a-z]+)[.!]?$/i.exec(sentence)
      if (!match || ![query[2], query[3]].includes(match[1].toLowerCase()) || match[4].toLowerCase() !== query[1]) return []
      return [{ source, label: match[1], verb: match[2].toLowerCase(), value: Number(match[3]), unit: match[4].toLowerCase() }]
    })
  })
  if (counts.length !== 2) return
  const [first, second] = counts
  if (first.source !== second.source || first.verb !== action || second.verb !== action
    || first.label.toLowerCase() === second.label.toLowerCase()) return
  const say = first.label + " " + first.verb + " " + first.value + " and " + second.label + " " + second.value
    + ". The two counts add up to " + (first.value + second.value) + " " + first.unit + "."
  const title = first.label + " and " + second.label + " " + first.unit
  return { scope: "project", say, source: first.source, excerpt: docs[first.source], topics: [{ title, brief: say, evidence: speech }] }
}
