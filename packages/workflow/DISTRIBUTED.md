# GPU placement and distributed agents

The current three-slot layout routes the main coordinator to slot 0, an
adversarial code reviewer to slot 1, and a requirements/task-progress checker to
slot 2 on the selected llama.cpp endpoint. All use the same loaded weights and
existing provider/native session interfaces. Discover each slot's actual context
allocation; the earlier GLM server's two 512K slots do not establish the current
DeepSeek server's context limits. See the [three-slot setup and test guide](README.md#three-slots-main-adversarial-review-and-project-checks).

The original two-slot layout remains supported:

```sh
nurelcode slots configure --agent code-review
nurelcode doctor
nurelcode agents
```

Restart, then ask for background review plus independent parent work. The
`workflow_agent_start` tool creates a native read-only child, starts its prompt
asynchronously, and returns its session ID immediately. `workflow_agent_result`
joins the findings; `workflow_agent_cancel` aborts an unneeded job. The main and
reviewer can therefore infer concurrently, and main stays free to answer the user;
it never runs a background agent as a blocking foreground `task`. The UI reports
slot IDs and observed child activity. See the
[workflow guide](README.md#use-the-main-glm-servers-second-slot-for-review).

The harness supplies `id_slot` and `cache_prompt` on compatible requests and
checks `/slots` before normal launches. Each slot retains its own context; two
524288 windows do not create a 1M window. The old Ollama destination is retained
for switching back. Pinning is not an exclusive reservation across clients:
another process targeting a busy slot queues, and a different conversation can
replace its cached prefix. Benchmark outside active sessions. Actual GPU work
still shares compute, so measure throughput and latency before claiming a speedup.

Exact GPU types, quantizations and interconnect details are still needed to plan
additional resident models. Model fit and speed need measurement. A model fitting
across two cards does not mean two copies fit, one on each card.

## Available configurations

| Layout | Serving arrangement | Effect |
| --- | --- | --- |
| Two copies of one model | Separate servers, one GPU and port per copy | Independent agent jobs can overlap; weights/cache are duplicated |
| One model on two GPUs | One server splits its model across both | Increases usable capacity; provides one endpoint |
| Two agents on one loaded model | One server with two fixed slots and explicit routing | Parent and background child overlap with separate caches; weights are shared |
| Three agents on one loaded model | One server with three slots; main plus two read-only background roles | Review and milestone checking can overlap with main work; no extra model weights |
| Three models on two GPUs | Two share a GPU if they fit, or load/unload on demand | Residency and queueing determine concurrency |
| Three roles using two models | Two roles share one capable model | Often saves more memory than loading three separate models |
| Agents on multiple machines | A remote inference server or remote worker per machine | Inference is already supported; remote execution needs a worker adapter |

llama.cpp exposes device selection, GPU splitting, parallel slots, and a router
with model load/unload and preset controls. These are serving decisions behind the
API. Check flags on your installed build. [llama.cpp server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md).

Ollama can hold multiple models and process parallel requests when memory permits.
Use `OLLAMA_MAX_LOADED_MODELS`, `OLLAMA_NUM_PARALLEL`, and `OLLAMA_MAX_QUEUE` to
bound residency and queueing; concurrency also increases context memory demand.
It can queue a request and evict idle models when another cannot fit.
[Ollama concurrency documentation](https://docs.ollama.com/faq#how-does-ollama-handle-concurrent-requests).

## Alternative: two independent endpoints

For a CUDA Linux host, start two processes with separate ports and one visible GPU
each. This example assumes the chosen model fits on each GPU; replace paths and
GPU identifiers with your own. Bind to localhost when the harness is on that host,
or to its private interface when accessed from another machine.

```sh
# Terminal/service 1
CUDA_VISIBLE_DEVICES=0 llama-server -m /models/reviewer.gguf \
  --host 127.0.0.1 --port 8081 --parallel 1 --ctx-size 32768 --jinja

# Terminal/service 2: a second copy, or a different model that fits on GPU 1
CUDA_VISIBLE_DEVICES=1 llama-server -m /models/reviewer.gguf \
  --host 127.0.0.1 --port 8082 --parallel 1 --ctx-size 32768 --jinja
```

Ollama supports selecting NVIDIA GPUs via `CUDA_VISIBLE_DEVICES`, preferably using
stable GPU UUIDs. [Ollama hardware documentation](https://docs.ollama.com/gpu#gpu-selection).
Separate Ollama processes can use separate `OLLAMA_HOST` ports and GPU visibility.
Manage those processes as services and avoid competing unmanaged servers on the
same GPU. Apple/Metal deployments use their serving backend's device/memory
controls; these CUDA examples do not apply to an MLX server.

Image generation uses a separate serving process and can have large transient
memory requirements. Account for its peak alongside resident chat weights and
context caches. If they cannot coexist, reserve GPU 1 for the image job and queue
review/vision work. Ollama's model scheduler does not coordinate allocations made
by unrelated llama.cpp or diffusion processes; a shared scheduler needs to own
those admission decisions.

Register both actual advertised IDs:

```sh
nurelcode agent add reviewer-one --url http://GPU_HOST:8081/v1 \
  --model ACTUAL_MODEL_ID --context-source llama.cpp --description 'Review correctness and edge cases'
nurelcode agent add reviewer-two --url http://GPU_HOST:8082/v1 \
  --model ACTUAL_MODEL_ID --context-source llama.cpp --description 'Review tests and regressions'
nurelcode doctor --probe
```

Ask `nurel` to divide independent review tasks and combine findings. Separate
endpoints make overlap possible; they do not force the runtime or the model to issue
concurrent calls, and they do not automatically balance replicas. Do not estimate
speedup before observing both services doing useful work simultaneously.

For three models, my initial placement would reserve GPU 0 for the busiest coding
specialist and use GPU 1 for review/vision, sharing a capable vision-and-tools model
where useful. If three distinct models are required, keep the frequent pair
resident and load the third on demand. Do not let a model agent guess available
VRAM; enforce placement and admission in the serving layer.

## What the harness does today

- Provider URLs can point to any compatible local/LAN/cloud inference destination.
- The coordinator chooses among enabled roles using their descriptions and Task/MCP tools.
- Native specialists execute in the coordinator process and share its checkout;
  their inference may be remote. They remain read-only and cannot delegate further.
- Agent selection chooses a role; main model selection chooses coordinator inference.
- The TUI reports configured agents, observed calls, child session activity, and errors.
- The workflow MCP sidecar processes tool requests sequentially. Background
  native tools start separate sessions without awaiting their inference. They
  admit one background job per destination/slot in this harness process and
  surface failures, timeout, result collection and cancellation. They reuse
  the native read/search tool loop; there is no second agent engine.
- Team work is queued durably and placed by load. Each server (or slot) is a lane
  whose record in the team store (`.nurel/team/lanes/`, src/team-transport.js)
  queues the coders', reviewers' and council members' model requests up to its
  concurrency, outlives restarts, and is shared by every NurelCode process on the
  workspace, another machine's too (its entries lapse once their beat is five
  minutes old). Dispatched work goes to the free agent whose server has the most
  free openings (src/team-placement.js), and a Nurel Connect gateway places and
  fails over each request across its own fleet. NurelCode itself has no balancer
  across replicas of one model, GPU allocator, dynamic capability bidding or
  remote checkout executor.

The existing fixed-slot server can safely retain its configured main context
while a reviewer uses the second slot. Changing slot counts can change effective
per-request context and memory consumption. Use
`nurelcode context lan --save` to inspect the actual `/slots` allocation rather
than inferring capacity from GPU count. Changing serving parallelism does not
add model replicas. Never silently shrink a main session's usable context to
make room for an opportunistic specialist.

## Recommended implementation sequence

1. **Measure the fixed layout.** Start one job per GPU. Record task wall time,
   queue wait, prompt/generation rate, loaded memory, context, and correctness.
   Benchmark one job, two independent jobs, and three queued jobs. Compare two
   replicas with one server using two slots; avoid full source/model migrations
   until one arrangement clearly wins for the real workload.
2. **Extend the implemented background delegation.** Native start/result/cancel
   with bounded admission is now available. Measure main/reviewer overlap on
   the real two-slot server. Next, add bounded MCP concurrency and a batch
   interface for text/vision jobs. Persist job state if work must survive a
   process restart; current handles are process-local, while child transcripts
   are retained in the runtime. Keep the native session loop.
3. **Add endpoint pools behind the existing API.** A small OpenAI-compatible
   gateway can select among equivalent replicas without changing the runtime's
   provider integration. Filter by tools/vision/context capability, reserve a
   concurrency permit, prefer warm models and low queue depth, and preserve
   conversation affinity. Keep different models as explicit roles first. Only
   route semantically equivalent replicas automatically; record the chosen
   backend/model in results and UI. No silent local-to-paid fallback.
4. **Add remote worker tools for execution.** Expose `submit/status/cancel/result`
   through an authenticated remote MCP server. Send a job ID, base commit, branch
   or patch, workspace identifier, tool permissions, and a bounded task. Each
   worker uses its own process and Git worktree/container, runs its selected
   inference endpoint, and returns a patch, test evidence, and concise findings.
   The coordinator reviews and integrates patches; workers do not edit its
   shared checkout concurrently. The runtime already accepts remote MCP services.
5. **Add dynamic routing after measurements.** Capabilities, health, available
   slots, latency, warm-model residency, and cost become scheduler inputs. Let
   the coordinator decide the task/role; let the scheduler decide a compatible
   destination. Pin the long-context coordinator service. Keep jobs idempotent,
   persisted, and independently cancellable; do not automatically retry a job
   after it may have changed files or incurred a paid request.

The implemented native delegation makes parallel throughput possible with small
harness changes; the actual gain still requires workload measurement.
The worker adapter is a separate feature, using existing MCP integration. It
should start with remote read-only review jobs before distributed edits/tests.
Review permissions are useful constraints, but actual remote isolation belongs
in the worker process/container/worktree design.

Splitting one model across machines with llama.cpp RPC is also possible, but is a
different project from distributing agent jobs. The project describes its RPC
backend as experimental and insecure; it is a poor default for this workflow.
Cross-host inference also introduces transport overhead. Prefer independent
inference endpoints and task distribution first.
[llama.cpp RPC documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/rpc/README.md).
