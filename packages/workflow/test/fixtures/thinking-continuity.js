import { once } from "node:events"

// Canned gateway contract v2, not inference: counts are deterministic stand-ins and the
// MAC is a syntactically valid fixture token, never proof of gateway verification.
// Consumers can use send(response) in a real HTTP route or chunks in transport boundary tests.
export function thinkingContinuityScenario({ short = false } = {}) {
  const id = "chatcmpl-continuity-v2-fixture"
  const opening = "Opening: inspect the boundary.\nPIN: preserve the original constraint.\nLatest: compare both paths. 🧭\nLatest: the second fold keeps this line.\n"
  const continuation = "The remaining case is distinct.\n"
  const memories = [opening, opening + continuation]
  const markers = memories.map((memory, index) => `\n⟦nurel-fold v2 n=${index + 1} len=${Array.from(memory).length} kid=1a2b3c4d mac=0123456789abcdef0123456789abcdef⟧\n`)
  const completions = short ? [3000, 3000, 1007] : [18000, 10000, 9007]
  const prompts = short ? [16, 1016, 1573] : [16, 6000, 5557]
  const carried = short ? [1000, 1557] : [6000, 5557]
  const generated = completions.reduce((sum, count) => sum + count, 0) - 7
  const report = {
    v: 2, mode: "extend", scope: "answer", folds: 2,
    segments: [{ prompt: 16, completion: completions[0], cached: 0 }, { prompt: prompts[1], completion: completions[1], cached: 16 }, { prompt: prompts[2], completion: completions[2], cached: 16 }],
    reasoning_tokens: { generated, carried: carried[0] + carried[1], exact: true },
    excised_tokens: { loop: 0, dedupe: 0, loop_shadow: 0 }, budget: 65536, budget_used: generated,
    answer_reserve: 4096, stop_reason: "natural", finish: "stop", injected_tokens_ub: 256,
    exact: true, context_tokens: prompts[2] + completions[2], action: "fold", reason: "context",
  }
  const usage = { prompt_tokens: 16, completion_tokens: generated + 7, total_tokens: 16 + generated + 7, nurel_thinking: report }
  const data = (delta, finish_reason = null) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "main", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  const comment = (value) => `: nurel-thinking ${JSON.stringify({ v: 2, ...value })}\n\n`
  const reasoning = opening + markers[0] + memories[0] + continuation + markers[1] + memories[1] + "Now answer from the retained memory."
  const frames = [data({ role: "assistant", content: "" }), data({ reasoning_content: opening }),
    comment({ event: "progress", t: 15, segment: 0, folds: 0, reasoning_tokens: completions[0] - 1000, budget: 65536, budget_used: completions[0] - 1000, wall_s: 120 }),
    ...memories.flatMap((memory, index) => [data({ reasoning_content: markers[index] + memory }),
      comment({ event: "fold", n: index + 1, t: 16 + index * 16, reasoning_tokens: index ? completions[0] + completions[1] : completions[0], carried_tokens: carried[index],
        budget: 65536, budget_used: index ? completions[0] + completions[1] : completions[0], pins: 1, model_pins: 1, excised_tokens: report.excised_tokens, full: false }),
      data({ reasoning_content: index ? "Now answer from the retained memory." : continuation }),
      comment({ event: "progress", t: 30 + index * 16, segment: index + 1, folds: index + 1, reasoning_tokens: index ? generated : completions[0] + completions[1] - 1000, budget: 65536, budget_used: index ? generated : completions[0] + completions[1] - 1000, wall_s: 120 })]),
    data({ content: "The boundary is preserved." }), data({}, "stop"),
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "main", choices: [], usage })}\n\n`,
    comment({ event: "end", ...report, recipe: "fixture", ledger: {} }), "data: [DONE]\n\n"]
  const wire = Buffer.from(frames.join(""))
  // Split inside the SSE comment name, its JSON, and the multibyte marker bracket.
  // HTTP clients may coalesce these writes; chunks also expose exact adversarial boundaries.
  const boundaries = [wire.indexOf(": nurel-thinking") + 9, wire.indexOf('"event":"progress"') + 12,
    wire.indexOf(Buffer.from("⟦")) + 1, wire.indexOf(Buffer.from("⟦")) + 2,
    wire.indexOf(Buffer.from("🧭")) + 2].sort((a, b) => a - b)
  const chunks = [...boundaries, wire.length].map((end, index) => wire.subarray(index ? boundaries[index - 1] : 0, end))
  const headers = { "content-type": "text/event-stream", "X-Nurel-Thinking": "extend",
    "X-Nurel-Thinking-Contract": "v=2; mode=extend; scope=answer; budget=65536; folds=2; wall=120; loop=tolerant; answer=4096" }
  return { id, context: 32768, opening, memories, markers, reasoning, canonical: memories[1] + "Now answer from the retained memory.", report, usage, headers, chunks,
    async send(response) {
      response.writeHead(200, headers)
      for (const chunk of chunks) if (!response.write(chunk)) await once(response, "drain")
      response.end()
    } }
}
