// The id to send: unchanged while any alias of the provider still names it; otherwise the
// current id of the alias the session was started with under that id, which a gateway alias
// renamed since keeps among the names it had (formerly).
export function currentID(registry, providerID, launched, id) {
  const models = registry?.providers?.[providerID]?.models ?? {}
  if (Object.values(models).some((model) => model.id === id)) return id
  const current = Object.keys(launched).filter((name) => launched[name] === id)
    .map((name) => models[name] ?? Object.values(models).find((model) => model.formerly?.includes(name))).find((model) => typeof model?.id === "string")
  return current ? current.id : id
}
