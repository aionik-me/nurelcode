import http from "node:http"
import { glb } from "./glb.js"
import { createHash } from "node:crypto"

// A small Nurel Connect gateway for the media plugins' tests, on 127.0.0.1 at a port the system picks.
// It answers hello and this key's connect document (roles as given), and implements exactly the media
// contract:
//   POST /v1/videos { model, prompt, seconds, size, input_reference? } -> { id, status }
//   GET /v1/videos/{id} -> { id, status, progress }; GET /v1/videos/{id}/content -> MP4 bytes
//   POST /v1/meshes { model, image, prompt?, texture: true, format: "glb" } -> { id, status }
//   GET /v1/meshes/{id} -> { id, status, progress }; GET /v1/meshes/{id}/content -> glb bytes
//   POST /v1/images/generations { model, prompt, n, response_format: "b64_json", references?, image? } -> { data: [{ b64_json }] }
//   GET /v1/images/capabilities -> { object: "list", data: [images] } when images (the @image entry) is given, else 404;
//   with images, each image drawn is PNG followed by its number (#1, #2, …), so a test can tell them apart
//   POST /v1/files multipart { purpose, file } -> { id, bytes, purpose } (the Nurel video contract's upload)
//   POST /v1/videos/edits { model, prompt, video: { file_id }, mode, references, … } -> { id, status }, a
//   job polled and fetched under /v1/videos like any other, refused when its file_id was never uploaded
//   GET /v1/videos/capabilities -> { object: "list", data: capabilities } when capabilities are given (an ETag, a 304 to If-None-Match), else 404
//   DELETE /v1/videos/{id} -> 202, the job cancelled
//   GET /v1/videos/{id}/content?variant=frame&at=… -> a PNG frame (each asked recorded in job.frames)
// Each status read moves a job on: queued, in_progress 50%, completed; a job's status carries what
// the gateway resolved (size, seconds, fps, seed, preset). A prompt containing "fail" fails at the
// second read; one containing "stall" never completes. The first full POSTs to /v1/videos answer 429
// with Retry-After retryAfter. warnings, when given, go with every status (the gateway's notes on a job). Every request is recorded with its agent and Idempotency-Key headers; a
// request without the key is refused.
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(12), Buffer.from("fake video frames")])
const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 1]).buffer)
export const GLB = glb({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    bufferViews: [{ buffer: 0, byteLength: positions.length }], buffers: [{ byteLength: positions.length }] }, positions)
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")

export async function connectGateway({ roles = {}, key = "media-key", capabilities, mesh, images, pending = 0, full = 0, retryAfter = "0", warnings } = {}) {
  const queue = { full }
  const requests = []
  const jobs = new Map()
  // Uploads by id: { purpose, name, type, bytes }.
  const files = new Map()
  const doc = {
    schema: "nurel.connect/v1", rev: 1, gateway: { id: "media-gateway", name: "media fixture" }, user: { name: "tester" },
    models: Object.values(roles).flat().filter((alias, index, list) => list.indexOf(alias) === index)
      .map((alias) => ({ alias, display: alias, state: "ready", caps: { tools: false, vision: false, embeddings: false }, concurrency: { streams: 2 } })),
    roles, refresh: { max_age_s: 60 },
  }
  const send = (response, status, body, type = "application/json") => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    response.writeHead(status, { "content-type": type, "content-length": data.length }).end(data)
  }
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const multipart = /^multipart\/form-data/.test(request.headers["content-type"] ?? "")
    const body = multipart ? await new Response(raw, { headers: { "content-type": request.headers["content-type"] } }).formData() : chunks.length ? JSON.parse(raw.toString("utf8")) : undefined
    const url = new URL(request.url, "http://fixture")
    requests.push({ method: request.method, path: url.pathname, agent: request.headers["x-nurel-agent"], idempotency: request.headers["idempotency-key"], conditional: request.headers["if-none-match"], body: multipart ? Object.fromEntries([...body.keys()].map((name) => [name, typeof body.get(name) === "string" ? body.get(name) : { name: body.get(name).name, type: body.get(name).type, size: body.get(name).size }])) : body })
    if (url.pathname === "/nurel/v1/hello") return send(response, 200, { schema: "nurel.connect/v1", gateway: { id: "media-gateway", name: "media fixture" } })
    if (request.headers.authorization !== `Bearer ${key}`) return send(response, 401, { error: { code: "unauthorized", message: "bad key" } })
    if (url.pathname === "/nurel/v1/connect") return send(response, 200, doc)
    if (served.chat && url.pathname === "/v1/chat/completions") return send(response, 200, { choices: [{ message: { role: "assistant", content: served.chat(body) } }] })
    if (served.analysis && /^\/v1\/videos\/[^/]+\/analysis$/.test(url.pathname)) return send(response, 200, served.analysis)
    if (request.method === "GET" && url.pathname === "/v1/meshes/capabilities") {
      if (served.meshStatus) return send(response, served.meshStatus, { error: { code: "forbidden", message: "mesh is not permitted for this key" } })
      if (!served.mesh) return send(response, 404, { error: { code: "not_found", message: url.pathname } })
      const body = JSON.stringify({ object: "list", data: served.mesh, order: served.mesh.map((entry) => entry.model) })
      const etag = `"mesh-${createHash("sha256").update(body).digest("hex")}"`
      if (request.headers["if-none-match"] === etag) return response.writeHead(304, { etag, "cache-control": "private, max-age=60" }).end()
      return response.writeHead(200, { "content-type": "application/json", etag, "cache-control": "private, max-age=60" }).end(body)
    }
    // pending: the first image requests answer 504 image_pending, as a render past the gateway's wait does.
    if (request.method === "POST" && url.pathname === "/v1/images/generations" && served.pending > 0) {
      served.pending--
      // The job goes on: polled under /v1/images/{id}, completed at its second read.
      const id = `img_${served.imageJobs.size + 1}`
      served.imageJobs.set(id, { id, status: "in_progress", phase: "rendering", reads: 0 })
      const data = Buffer.from(JSON.stringify({ error: { code: "image_pending", message: "still rendering" }, nurel: served.imageJobs.get(id) }))
      return response.writeHead(504, { "content-type": "application/json", "content-length": data.length, "retry-after": "0", "x-nurel-image-id": id, location: `/v1/images/${id}` }).end(data)
    }
    const imageJob = /^\/v1\/images\/(img_\d+)(\/content)?$/.exec(url.pathname)
    if (request.method === "GET" && imageJob && served.imageJobs.has(imageJob[1])) {
      const job = served.imageJobs.get(imageJob[1])
      if (imageJob[2]) return send(response, 200, PNG, "image/png")
      job.reads++
      if (job.reads >= 2) Object.assign(job, { status: "completed", phase: undefined, result: { asset_id: `ast_${"9".repeat(32)}` } })
      return send(response, 200, job)
    }
    if (request.method === "POST" && url.pathname === "/v1/images/generations") {
      const drawn = requests.filter((item) => item.path === "/v1/images/generations").length
      // With images: each image is kept as an asset (served.assets: id -> live), which a request may name
      // anywhere it takes a picture; one named that is not live answers 410 asset_expired.
      const named = JSON.stringify(body).match(/ast_[0-9a-f]+/g) ?? []
      if (images && named.some((id) => !served.assets.get(id))) return send(response, 410, { error: { code: "asset_expired", message: "that asset is no longer kept" } })
      const bytes = images ? Buffer.concat([PNG, Buffer.from(`#${drawn}`)]) : PNG
      const asset = `ast_${String(drawn).padStart(32, "0")}`
      if (images) served.assets.set(asset, true)
      return send(response, 200, { created: 1, data: [{ b64_json: bytes.toString("base64") }], ...(images ? { nurel: { result: { asset_id: asset } } } : {}) })
    }
    if (request.method === "GET" && url.pathname === "/v1/images/capabilities")
      return images ? send(response, 200, { object: "list", data: [images] }) : send(response, 404, { error: { code: "not_found", message: url.pathname } })
    if (request.method === "POST" && url.pathname === "/v1/files") {
      const file = body?.get("file")
      if (!multipart || typeof file === "string" || !file) return send(response, 400, { error: { code: "invalid_request", message: "a multipart upload with a file part" } })
      const id = `file_${files.size + 1}`
      files.set(id, { purpose: body.get("purpose"), name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()) })
      return send(response, 200, { id, object: "file", bytes: file.size, purpose: body.get("purpose") })
    }
    if (request.method === "POST" && url.pathname === "/v1/videos/edits") {
      if (!files.has(body?.video?.file_id)) return send(response, 400, { error: { code: "invalid_request", message: `no upload ${body?.video?.file_id}` } })
      const id = `video_${jobs.size + 1}`
      jobs.set(id, { id, kind: "videos", reads: 0, prompt: body.prompt ?? "", resolved: served.route?.(body)?.resolved })
      return send(response, 200, { id, object: "video", status: "queued", progress: 0 })
    }
    if (request.method === "GET" && url.pathname === "/v1/videos/capabilities") {
      if (!capabilities) return send(response, 404, { error: { code: "not_found", message: url.pathname } })
      // As the gateway: an ETag of what it lists, a 304 to a request that names it, and a max-age.
      const data = Buffer.from(JSON.stringify({ object: "list", data: capabilities, motion_mask: served.motionMask, ...(served.defaultModel ? { default_model: served.defaultModel } : {}),
        ...(served.order ? { order: served.order, order_source: served.orderSource ?? "user", default_model: served.order[0] } : {}) }))
      const tag = `"caps-${createHash("sha256").update(data).digest("hex")}"`
      if (request.headers["if-none-match"] === tag) return response.writeHead(304, { etag: tag, "cache-control": "max-age=60" }).end()
      return response.writeHead(200, { "content-type": "application/json", "content-length": data.length, etag: tag, "cache-control": "max-age=60" }).end(data)
    }
    const route = /^\/v1\/(videos|meshes)(?:\/([\w.-]+))?(\/content)?$/.exec(url.pathname)
    if (!route) return send(response, 404, { error: { code: "not_found", message: url.pathname } })
    if (request.method === "POST" && !route[2]) {
      if (route[1] === "videos" && queue.full > 0) {
        queue.full--
        const data = Buffer.from(JSON.stringify({ error: { code: "queue_capacity", message: "4 jobs are active for this key" } }))
        return response.writeHead(429, { "content-type": "application/json", "content-length": data.length, "retry-after": retryAfter }).end(data)
      }
      const id = `${route[1] === "videos" ? "video" : "mesh"}_${jobs.size + 1}`
      const resolved = route[1] === "videos" ? { size: body.size ?? "960x544", seconds: body.seconds === "auto" ? 5 : Math.min(Number(body.seconds), 6.7), fps: 24, seed: body.seed ?? 7, preset: body.preset ?? "standard" } : undefined
      const routed = route[1] === "videos" && served.route ? served.route(body) : {}
      jobs.set(id, { id, kind: route[1], reads: 0, prompt: body.prompt ?? "", ...(routed.model ? { model: routed.model } : {}), ...(resolved ? { resolved: { ...resolved, ...routed.resolved } } : {}) })
      return send(response, 200, { id, object: route[1] === "videos" ? "video" : "mesh", status: "queued", progress: 0 })
    }
    const job = jobs.get(route[2])
    if (!job || job.kind !== route[1]) return send(response, 404, { error: { code: "not_found", message: `no job ${route[2]}` } })
    if (request.method === "DELETE") {
      job.status = "cancelled"
      return send(response, 202, { id: job.id, status: "cancelled" })
    }
    // The gateway's frames of a finished video: one PNG at a time (variant=frame&at=first|last|seconds&format=png).
    if (route[3] && job.kind === "videos" && url.searchParams.get("variant") === "frame" && job.status === "completed") {
      job.frames = [...job.frames ?? [], url.searchParams.get("at")]
      return send(response, 200, PNG, "image/png")
    }
    if (route[3]) return job.status === "completed" ? send(response, 200, job.kind === "videos" ? served.content ?? MP4 : served.glb ?? GLB, job.kind === "videos" ? "video/mp4" : "model/gltf-binary")
      : send(response, 409, { error: { code: "not_ready", message: "the job has not completed" } })
    if (job.status === "cancelled") return send(response, 200, { id: job.id, status: "cancelled" })
    job.reads++
    job.status = /stall/.test(job.prompt) ? "in_progress" : /fail/.test(job.prompt) && job.reads >= 2 ? "failed" : job.reads >= 2 ? "completed" : "in_progress"
    return send(response, 200, { id: job.id, status: job.status, progress: job.status === "completed" ? 100 : 50, ...(job.model ? { model: job.model } : {}), ...(job.resolved ? { resolved: job.resolved } : {}), ...(warnings ? { warnings } : {}),
      ...(job.status === "failed" ? { error: { code: "generation", message: "the model could not make it" } } : {}) })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  // served.content, when a test sets it, is what a finished video job returns instead of MP4.
  // served.defaultModel: the key's first video engine, as the capabilities' default_model (their ETag follows it).
  // served.order (and served.orderSource, else "user"): the key's whole engine order, as order, order_source and default_model.
  // served.route(body) -> { model, resolved }: the engine a video job ran on and what its resolved adds (routed_by, role_source, fallback_from).
  const served = { doc, pending, mesh, assets: new Map(), imageJobs: new Map(), url: `http://127.0.0.1:${server.address().port}/v1`, requests, jobs, files, key, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }) }
  return served
}
