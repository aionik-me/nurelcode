// Connect owns the checkpoint files, per-stage weights and sampler recipe. The
// harness selects a logical adapter within one engine's advertised capabilities.
const id = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)
const listed = (engine) => Array.isArray(engine.loras) ? engine.loras.filter((item) =>
  id(item?.name) && item.available !== false && item.authorized !== false && (!item.explicit_only || item.authorized === true)
  && (item.min_weight === undefined || Number.isFinite(item.min_weight)) && (item.max_weight === undefined || Number.isFinite(item.max_weight))) : []

export const LORA_TRIGGERS = { cinemagraph: "CINEMAGRAPH_MOTION," }

export function adapterNotes(engine) {
  const notes = listed(engine).slice(0, 16).map((item) => {
    if (item.explicit_only) return item.name + " (explicit user request only)"
    if (item.name === "cinemagraph" && !item.intent) return 'cinemagraph (a still camera where one thing moves: give a first frame and shot.camera "static", and name what stays frozen and what moves)'
    const purpose = id(item.intent) && item.intent
    const details = [purpose && "intent " + purpose, item.requires_first_frame && "first frame", item.exclusive && "use alone"].filter(Boolean)
    return details.length ? item.name + " (" + details.join(", ") + ")" : item.name
  })
  return notes.length ? "LoRAs: " + notes.join(", ") : ""
}

export function adapterRequest(args) {
  return args.lora_intent !== undefined || Boolean(args.loras?.length)
}

export function usesAdapterCatalog(args) {
  return adapterRequest(args) || args.loras === undefined && args.shot?.camera?.trim().toLowerCase() === "static"
}

export function chooseLoras(args, engine, fromImage) {
  const offers = listed(engine)
  let asked = args.loras
  if (args.lora_intent !== undefined) {
    if (asked !== undefined) throw new Error("Give lora_intent or loras, not both")
    const intent = args.lora_intent
    if (!id(intent)) throw new Error("Give a listed adapter intent")
    const matches = offers.filter((item) => !item.explicit_only && item.intent === intent)
    if (matches.length !== 1) throw new Error("No unique LoRA for the requested intent. Choose one by name.")
    asked = [{ name: matches[0].name }]
  }
  if (asked === undefined && fromImage && args.shot?.camera?.trim().toLowerCase() === "static") {
    const still = offers.find((item) => item.name === "cinemagraph" && !item.explicit_only)
    if (still) asked = [{ name: still.name }]
  }
  if (asked === undefined) return []
  if (!Array.isArray(asked) || asked.length > 4) throw new Error("Choose at most four LoRAs")
  const seen = new Set()
  return asked.map((lora) => {
    if (!id(lora?.name)) throw new Error("Choose a listed LoRA identifier")
    const found = offers.filter((item) => item.name === lora?.name)
    if (!found.length) throw new Error(`Not asked: @video has no LoRA ${lora?.name}; it lists ${offers.slice(0, 16).map((item) => item.name).join(", ") || "none"}`)
    const [item] = found
    if (found.length !== 1 || seen.has(item.name)) throw new Error("Duplicate video LoRA " + item.name)
    seen.add(item.name)
    if (item.exclusive && asked.length > 1) throw new Error("Use " + item.name + " alone")
    if (item.requires_first_frame && !fromImage) throw new Error(item.name + " needs a first frame")
    const weight = lora.weight ?? item.default_weight ?? 1
    if (!Number.isFinite(weight) || weight < 0 || weight > 4 || Number.isFinite(item.min_weight) && weight < item.min_weight)
      throw new Error("Invalid weight for " + item.name)
    if (Number.isFinite(item.max_weight) && weight > item.max_weight) throw new Error(`Not asked: the LoRA ${item.name} takes a weight up to ${item.max_weight}`)
    return { name: item.name, weight }
  })
}

export function supportsAdapters(args, engine, fromImage) {
  if (fromImage && engine.inputs?.first_frame === false) return false
  if (!adapterRequest(args)) return true
  try {
    adapterPlan(args, engine, fromImage)
    return true
  } catch {
    return false
  }
}

export function adapterPlan(args, engine, fromImage) {
  const offers = listed(engine)
  return chooseLoras(args, engine, fromImage).map(({ name, weight }) => {
    const item = offers.find((entry) => entry.name === name)
    const trigger = item.trigger ?? (Object.hasOwn(LORA_TRIGGERS, name) ? LORA_TRIGGERS[name] : "")
    if (typeof trigger !== "string" || trigger.length > 128 || /[^\p{L}\p{N} _.,:+<>-]/u.test(trigger)) throw new Error("Invalid trigger for " + name)
    if (item.revision !== undefined && !id(item.revision)) throw new Error("Invalid adapter revision for " + name)
    return { name, weight, trigger: trigger.trim(), revision: item.revision }
  })
}

export function adapterPrompt(brief, plan) {
  const triggers = [...new Set(plan.filter((item) => item.weight > 0 && item.trigger).map((item) => item.trigger))]
  if (!triggers.length) return brief
  let rest = brief.trim()
  const words = triggers.map((value) => value.replace(/,$/, "")).filter(Boolean).sort((a, b) => b.length - a.length)
  while (rest) {
    const prefix = words.find((word) => rest.slice(0, word.length).toLowerCase() === word.toLowerCase()
      && (!rest[word.length] || /[\s,]/.test(rest[word.length])))
    if (!prefix) break
    rest = rest.slice(prefix.length).replace(/^,?\s*/, "")
  }
  return [...triggers, rest].join(" ").trim()
}

// Keep old gateways usable while distinguishing a request from an execution record.
export function adapterReport(requested, resolved, warnings, { model, engine } = {}) {
  const pinned = model && model !== "@video"
  const report = { ...(pinned ? { requested_engine: model } : {}), ...(typeof engine === "string" ? { engine } : {}) }
  if (pinned && engine !== undefined && model !== engine) {
    report.adapter_mismatch = true
    warnings.push("The video job reported a different engine from the one requested. Check the take before continuing.")
  }
  if (resolved === undefined) {
    if (!requested.length) return report
    warnings.push("The video engine did not report which adapters ran. The requested LoRAs remain unconfirmed.")
    return { ...report, loras: requested, loras_confirmed: false }
  }
  if (!Array.isArray(resolved) || resolved.length > 4 || resolved.some((item) =>
    !id(item?.name) || !Number.isFinite(item.weight) || item.weight < 0 || item.weight > 4)
    || new Set(resolved.map((item) => item.name)).size !== resolved.length) {
    warnings.push("Invalid adapter confirmation from the video engine.")
    return { ...report, ...(requested.length ? { loras: requested } : {}), loras_confirmed: false, loras_invalid: true, adapter_mismatch: true }
  }
  const actual = resolved.map(({ name, weight }) => ({ name, weight }))
  const changed = actual.length !== requested.length || actual.some((item, index) =>
    item.name !== requested[index]?.name || item.weight !== requested[index]?.weight)
  if (changed) warnings.push("The engine changed the requested adapters or weights. Review the take before accepting it.")
  // An empty list is affirmative evidence that no adapter ran. A missing list is not.
  return { ...report, loras: actual, loras_confirmed: true, ...(changed ? { requested_loras: requested, adapter_mismatch: true } : {}) }
}

// A gateway can put an image-only worker first. A text shot must still use
// the text engine's own limits, controls and prompt format.
export function acceptsShot(args, engine, fromImage, project = false, images = {}) {
  const inputs = engine.inputs
  if (fromImage ? inputs?.first_frame === false : inputs?.first_frame_required) return false
  if (Array.isArray(engine.tasks) && engine.tasks.length && !args.last_frame && !args.references && !args.variation_of
    && !engine.tasks.includes(fromImage ? "i2v" : "t2v")) return false
  if (args.last_frame && !inputs?.last_frame || args.references && !inputs?.references) return false
  if (args.references && Number.isFinite(inputs.references.images) && args.references.length > inputs.references.images) return false
  const limit = engine.limits?.image_max_bytes ?? images.limit
  const refs = inputs?.references?.image_max_bytes ?? limit
  if (Number.isFinite(limit) && images.frame > limit || Number.isFinite(refs) && images.reference > refs) return false
  if (engine.size?.fixed && args.size && engine.size.default !== args.size) return false
  const preset = args.quality ?? args.preset
  if (preset && (engine.presets || preset === "high") && !engine.presets?.[preset]) return false
  // Older workers omit these capabilities. Respect explicit restrictions while
  // keeping the existing optional inputs on gateways with sparse metadata.
  if (args.motion_mask && (engine.motion_mask === false || inputs?.first_frame_required && !engine.motion_mask)) return false
  if (args.first_frame_mode && (inputs?.first_frame_modes || inputs?.first_frame_required)
    && !inputs.first_frame_modes?.includes(args.first_frame_mode)) return false
  if (args.audio || args.sound && !/^silence[.]?$/i.test(args.sound.trim())) {
    if (engine.audio === false || /^(silent|none|disabled|unsupported)\b/i.test(engine.audio)) return false
  }
  for (const [name, value] of Object.entries(args.controls ?? {})) {
    const control = engine.controls?.[name]
    if (control?.fixed || !Array.isArray(control?.values) || !control.values.includes(value)) return false
  }
  const { min, max } = engine.seconds ?? {}
  if (args.seconds && min && min === max && (project ? args.seconds % min !== 0 : args.seconds !== min)) return false
  return true
}

export function adapterList(provider, caps) {
  const rows = [`Video adapters on ${provider}`]
  for (const engine of caps?.engines ?? (caps ? [caps] : [])) {
    if (typeof engine?.model !== "string" || !/^[\x21-\x7E]{1,128}$/.test(engine.model)) continue
    const manual = caps.order && !caps.order.includes(engine.model)
    rows.push(`  ${engine.model}${manual ? " (outside @video order)" : ""}`)
    const entries = listed(engine)
    if (!entries.length) rows.push("    No adapters advertised")
    for (const item of entries) {
      const details = [
        item.explicit_only ? "explicit name only" : id(item.intent) && "intent " + item.intent,
        item.requires_first_frame && "first frame", item.exclusive && "use alone",
        Number.isFinite(item.default_weight) && "default " + item.default_weight,
        Number.isFinite(item.min_weight) && "min " + item.min_weight,
        Number.isFinite(item.max_weight) && "max " + item.max_weight,
        id(item.revision) && "revision " + item.revision.slice(0, 12),
      ].filter(Boolean)
      rows.push(["    " + item.name, ...details].join(" · "))
    }
  }
  return rows.length === 1 ? "No video engines advertised on " + provider : rows.join("\n")
}
