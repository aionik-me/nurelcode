import { filterCatalog } from "../catalog.js"

// The OpenRouter catalogue as the add-a-server dialog browses it (src/ui/endpoint-dialog.jsx): the
// CLI's filters (src/catalog.js filterCatalog) as toggles above the models, each model with its price
// and context, and the models added so far marked. Typing in the dialog searches what is listed.

// The context floors the context toggle steps through, then back to none.
const CONTEXTS = [0, 32768, 131072, 262144, 1048576]
const SORTS = ["name", "price", "context"]

/** The filters a browse starts with: every model with tools (what agents need), by name. */
export const BROWSE = Object.freeze({ free: false, vision: false, reasoning: false, context: 0, sort: "name" })

/**
 * The dialog's rows for models (readCatalog's, with tools) under filters: { title, filters, rows }.
 * filters: a row per toggle, value "filter:KEY"; rows: a row per matching model, value its id, with
 * its price per million tokens and context, and "added" once added (added: the ids added so far).
 */
export function catalogRows(models, filters = BROWSE, added = []) {
  const shown = filterCatalog(models, { ...filters, tools: true, context: filters.context || undefined, limit: 1000 })
  const on = (value) => value ? "on" : "off"
  const context = (tokens) => tokens >= 1048576 ? `${Math.round(tokens / 1048576 * 10) / 10}M` : `${Math.round(tokens / 1024)}K`
  return {
    title: `${shown.total} of ${models.length} OpenRouter models${added.length ? ` · ${added.length} added` : ""}`,
    filters: [
      { title: `Free only: ${on(filters.free)}`, value: "filter:free", description: "Zero prompt and completion price" },
      { title: `Image input: ${on(filters.vision)}`, value: "filter:vision", description: "Models that read images" },
      { title: `Reasoning: ${on(filters.reasoning)}`, value: "filter:reasoning", description: "Advertised reasoning control (/effort)" },
      { title: `Context: ${filters.context ? `${context(filters.context)}+` : "any"}`, value: "filter:context", description: "Minimum context window; Enter steps up" },
      { title: `Sort: ${filters.sort}`, value: "filter:sort", description: "By name, lowest input price or largest context" },
    ],
    rows: shown.models.map((model) => ({ title: model.id, value: model.id,
      description: [added.includes(model.id) ? "✓ added" : "", price(model), model.context_length ? `${context(model.context_length)} context` : "",
        model.vision ? "images" : "", model.reasoning ? "reasoning" : ""].filter(Boolean).join(" · ") })),
  }
}

/** The filters after the toggle a filter row's value names (catalogRows) is chosen. */
export function toggled(filters, value) {
  const key = value.slice("filter:".length)
  if (key === "context") return { ...filters, context: CONTEXTS[(CONTEXTS.indexOf(filters.context) + 1) % CONTEXTS.length] }
  if (key === "sort") return { ...filters, sort: SORTS[(SORTS.indexOf(filters.sort) + 1) % SORTS.length] }
  return { ...filters, [key]: !filters[key] }
}

// A model's price per million tokens as the dialog shows it: free, unknown or "$IN in · $OUT out /M".
function price(model) {
  if (model.free) return "free"
  if (model.pricePerMillion.input === null || model.pricePerMillion.output === null) return "price unknown"
  const dollars = (value) => `$${value < 0.1 ? Number(value.toPrecision(2)) : value.toFixed(2)}`
  return `${dollars(model.pricePerMillion.input)} in · ${dollars(model.pricePerMillion.output)} out /M`
}
