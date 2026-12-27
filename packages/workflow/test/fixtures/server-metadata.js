// Metadata the inference servers in the 2026-10-22/23 model report answer, shaped as llama.cpp
// (b6713), SGLang 0.5 and Radiance return it: model lists, llama.cpp's /props and /slots, SGLang's
// and Radiance's server info. Values are the report's: Ornith's GGUF served with -c 819200 -np 4
// (204,800 per slot), M3 with -c 196608 -np 2 (98,304 per slot, on a build whose /props omits the
// slot context), MiMo on SGLang with a 322,581-token KV pool under a 524,288 --context-length.
// Metadata only: nothing here answers a chat request.

const ORNITH = "/models/ornith/Ornith-35B-Q8_0.gguf"
const QWEN_THINKING_TEMPLATE = "{%- if tools %}{{- '<|im_start|>system\\n' }}{%- endif %}{%- for message in messages %}{%- if message.role == \"assistant\" %}{%- set content = message.content %}{%- if '</think>' in content %}{%- set reasoning_content = content.split('</think>')[0] %}{%- endif %}{%- endif %}{%- endfor %}{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n' }}{%- if enable_thinking is defined and enable_thinking is false %}{{- '<think>\\n\\n</think>\\n\\n' }}{%- endif %}{%- endif %}"
const PLAIN_TEMPLATE = "{%- for message in messages %}{{- '<|im_start|>' + message.role + '\\n' + message.content + '<|im_end|>\\n' }}{%- endfor %}{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n' }}{%- endif %}"

const slot = (id, n_ctx) => ({ id, id_task: -1, n_ctx, speculative: false, is_processing: false,
  params: { n_predict: -1, temperature: 0.8, top_k: 40, top_p: 0.95, min_p: 0.05, max_tokens: -1, n_keep: 0, stream: true, reasoning_format: "deepseek", thinking_forced_open: false },
  next_token: { has_next_token: true, has_new_line: false, n_remain: -1, n_decoded: 0, stopping_word: "" } })

const llamaModels = (id, n_ctx_train) => ({
  models: [{ name: id, model: id, modified_at: "", size: "", digest: "", type: "model", description: "", tags: [""], capabilities: ["completion"], parameters: "",
    details: { parent_model: "", format: "gguf", family: "", families: [""], parameter_size: "", quantization_level: "" } }],
  object: "list",
  // meta.n_ctx_train is what the weights were trained for, not what the server allocated.
  data: [{ id, object: "model", created: 1761100000, owned_by: "llamacpp", meta: { vocab_type: 2, n_vocab: 151936, n_ctx_train, n_embd: 5120, n_params: 35000000000, size: 37000000000 } }],
})

export const servers = {
  // llama-server -m Ornith-35B-Q8_0.gguf -c 819200 -np 4 --jinja
  "ornith.invalid": {
    "/v1/models": llamaModels(ORNITH, 262144),
    "/props": { default_generation_settings: { ...slot(0, 204800), prompt: "" }, total_slots: 4, model_path: ORNITH,
      modalities: { vision: false, audio: false }, chat_template: QWEN_THINKING_TEMPLATE, bos_token: "", eos_token: "<|im_end|>", build_info: "b6713-f0e7a1b2" },
    "/slots": [0, 1, 2, 3].map((id) => slot(id, 204800)),
  },
  // llama-server -m M3.gguf -c 196608 -np 2, an older build whose /props has no slot context.
  "m3.invalid": {
    "/v1/models": llamaModels("M3", 131072),
    "/props": { default_generation_settings: { params: { n_predict: -1 } }, total_slots: 2, chat_template: PLAIN_TEMPLATE, build_info: "b5100-0a1b2c3d" },
    "/slots": [0, 1].map((id) => slot(id, 98304)),
  },
  // python -m sglang.launch_server --model-path /models/MiMo-V2-Flash --context-length 524288 --reasoning-parser qwen3
  "mimo.invalid": {
    "/v1/models": { object: "list", data: [{ id: "XiaomiMiMo/MiMo-V2-Flash", object: "model", created: 1761100000, owned_by: "sglang", root: "/models/MiMo-V2-Flash", max_model_len: 524288 }] },
    "/server_info": { model_path: "/models/MiMo-V2-Flash", tokenizer_path: "/models/MiMo-V2-Flash", host: "0.0.0.0", port: 30000, context_length: 524288, mem_fraction_static: 0.88,
      chunked_prefill_size: 8192, tp_size: 4, api_key: "sk-sglang-fixture-secret", served_model_name: "XiaomiMiMo/MiMo-V2-Flash", reasoning_parser: "qwen3",
      tool_call_parser: "qwen25", enable_strict_thinking: false, max_total_num_tokens: 322581, max_req_input_len: 322575,
      internal_states: [{ attention_backend: "fa3", max_total_num_tokens: 322581, last_gen_throughput: 0 }], version: "0.5.3" },
  },
  // SGLang 0.4, which answers /get_server_info only, with a pool larger than its context.
  "pennyroyal.invalid": {
    "/v1/models": { object: "list", data: [{ id: "pennyroyal", object: "model", created: 1761100000, owned_by: "sglang", root: "/models/Qwen3.8-27B", max_model_len: 524288 }] },
    "/get_server_info": { context_length: 524288, api_key: "sk-sglang-fixture-secret", reasoning_parser: null, max_total_num_tokens: 1200000, version: "0.4.9" },
  },
  "radiance.invalid": {
    "/v1/models": { object: "list", data: [{ id: "ornith", object: "model", owned_by: "radiance", max_model_len: 262144 }] },
    "/server_info": { capabilities: { reasoning: true }, request_defaults: { thinking_token_budget: 65536, max_tokens: null } },
  },
}

// A fetch that answers from servers by host and path, and records each request (host and path).
export function metadataTransport(requests = []) {
  return async (url) => {
    const target = new URL(url)
    requests.push(`${target.hostname}${target.pathname}`)
    const body = servers[target.hostname]?.[target.pathname]
    return body === undefined ? new Response("not found", { status: 404 }) : Response.json(body)
  }
}
